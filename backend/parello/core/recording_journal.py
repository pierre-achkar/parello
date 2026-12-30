"""Crash-safe, per-source PCM journal for long-running meeting capture.

Chunks are immutable once committed.  A chunk acknowledgement is safe to send
only after its bytes and the manifest entry have both reached disk.  WAV files
are derived artifacts and never the recovery source of truth.
"""

from __future__ import annotations

import hashlib
import heapq
import json
import logging
import math
import os
import re
import shutil
import stat
import threading
import uuid
import wave
from bisect import bisect_left
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path
from typing import Any

import numpy as np

SCHEMA = "recording-journal/v1"
DEFAULT_MAX_SESSION_BYTES = 2 * 1024 * 1024 * 1024
MAX_CHUNK_SECONDS = 5
MAX_SESSION_SECONDS = 12 * 60 * 60
MAX_SEQUENCE_COUNT = 10_000_000
TIMESTAMP_GAP_TOLERANCE_SECONDS = 0.05
_SESSION_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SOURCE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_TOO_LONG = "The recording reached its longest possible length."

log = logging.getLogger(__name__)


class JournalError(RuntimeError):
    """Base class for invalid or unavailable journal operations."""


class JournalNotice(JournalError):
    """Its message is a sentence for the person who records."""


class JournalQuotaExceeded(JournalNotice):
    """The recording reached its longest possible length."""


class InvalidChunk(JournalError):
    """A source frame is malformed or outside the supported bounds."""


class SequenceConflict(JournalError):
    """A retransmitted sequence number contains different audio."""


class RecoveryConflict(JournalError):
    """A recording is already recovering or has left the recoverable state."""


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _fsync_directory(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _fsync_file(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _atomic_json(path: Path, value: dict[str, Any]) -> None:
    temp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temp.open("x", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
        _fsync_directory(path.parent)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def _validate_session_id(value: str) -> str:
    if not isinstance(value, str) or not _SESSION_ID.fullmatch(value):
        raise JournalError("Invalid recording session ID.")
    return value


class RecordingJournal:
    """Owns durable local sessions under a private directory in the input root."""

    def __init__(self, root: Path, *, max_session_bytes: int = DEFAULT_MAX_SESSION_BYTES):
        if max_session_bytes <= 0:
            raise ValueError("max_session_bytes must be positive")
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.max_session_bytes = int(max_session_bytes)
        self._lock = threading.RLock()
        self._records: dict[str, dict[str, dict[int, dict[str, Any]]]] = {}
        self._record_lists: dict[str, dict[str, list[dict[str, Any]]]] = {}
        self._committed_bytes: dict[str, int] = {}

    def create_session(
        self,
        sources: list[dict[str, Any]],
        *,
        session_id: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> "JournalSession":
        if not sources:
            raise JournalError("At least one audio source is required.")
        identifier = _validate_session_id(session_id or uuid.uuid4().hex)
        source_map: dict[str, dict[str, Any]] = {}
        for raw in sources:
            source_id = raw.get("id")
            label = raw.get("label")
            sample_rate = raw.get("sample_rate")
            if not isinstance(source_id, str) or not _SOURCE_ID.fullmatch(source_id):
                raise JournalError("Invalid audio source ID.")
            if source_id in source_map:
                raise JournalError("Audio source IDs must be unique.")
            if not isinstance(label, str) or not label.strip() or len(label) > 128:
                raise JournalError("Invalid audio source label.")
            if not isinstance(sample_rate, int) or not 8_000 <= sample_rate <= 192_000:
                raise JournalError("Audio source sample rate is outside supported bounds.")
            source_map[source_id] = {
                "id": source_id,
                "label": label.strip(),
                "sample_rate": sample_rate,
                "failed": None,
            }

        path = self.root / identifier
        with self._lock:
            try:
                path.mkdir(mode=0o700)
            except FileExistsError as exc:
                raise JournalError("Recording session already exists.") from exc
            (path / "chunks").mkdir(mode=0o700)
            (path / "pending").mkdir(mode=0o700)
            _fsync_directory(self.root)
            manifest = {
                "schema": SCHEMA,
                "id": identifier,
                "status": "recording",
                "created_at": _utc_now(),
                "updated_at": _utc_now(),
                "metadata": metadata or {},
                "sources": source_map,
                "max_session_bytes": self.max_session_bytes,
            }
            _atomic_json(path / "manifest.json", manifest)
        return JournalSession(self, identifier)

    def open_session(self, session_id: str) -> "JournalSession":
        identifier = _validate_session_id(session_id)
        path = self.root / identifier
        if not (path / "manifest.json").is_file():
            raise JournalError("Recording session was not found.")
        return JournalSession(self, identifier)

    def recover_interrupted(self) -> list[dict[str, Any]]:
        """Mark abandoned writes interrupted and return integrity-checked sessions."""
        recovered: list[dict[str, Any]] = []
        if not self.root.is_dir():
            return recovered
        for path in sorted(self.root.iterdir()):
            manifest_path = path / "manifest.json"
            if not path.is_dir() or (not manifest_path.is_file() and not manifest_path.is_symlink()):
                continue
            try:
                identifier = _validate_session_id(path.name)
                with self._lock:
                    manifest = self._read_manifest(identifier)
                    # A full disk refuses these writes; the recording is still good.
                    try:
                        self._cleanup_uncommitted_files(identifier, manifest)
                    except OSError:
                        log.warning("Could not clean up recording %s", identifier, exc_info=True)
                    if manifest["status"] in ("recording", "recovering"):
                        manifest["status"] = "interrupted"
                        manifest["interrupted_at"] = _utc_now()
                        manifest["updated_at"] = _utc_now()
                        try:
                            self._write_manifest(identifier, manifest)
                        except OSError:
                            log.warning("Could not mark recording %s interrupted", identifier, exc_info=True)
                    if manifest["status"] == "interrupted":
                        recovered.append(self._summarize(identifier, manifest, verify=True))
            except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, JournalError) as exc:
                recovered.append({
                    "id": path.name,
                    "status": "unreadable",
                    "error": f"Recording journal could not be checked ({type(exc).__name__}).",
                    "sources": [],
                    "gaps": [],
                    "bytes_committed": 0,
                })
        return recovered

    def list_sessions(self, *, statuses: tuple[str, ...] | None = None) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        if not self.root.is_dir():
            return rows
        for path in sorted(self.root.iterdir()):
            if not path.is_dir() or not (path / "manifest.json").is_file():
                continue
            try:
                identifier = _validate_session_id(path.name)
                manifest = self._read_manifest(identifier)
                if statuses is not None and manifest["status"] not in statuses:
                    continue
                rows.append(self._summarize(identifier, manifest, verify=True))
            except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, JournalError):
                continue
        return rows

    def get_session(self, session_id: str) -> dict[str, Any]:
        identifier = _validate_session_id(session_id)
        manifest = self._read_manifest(identifier)
        return self._summarize(identifier, manifest, verify=True)

    def discard_session(self, session_id: str) -> bool:
        """Delete one interrupted or unreadable journal and its locally saved audio."""
        identifier = _validate_session_id(session_id)
        path = self.root / identifier
        manifest_path = path / "manifest.json"
        with self._lock:
            if (path.is_symlink() or not path.is_dir()
                    or (not manifest_path.exists() and not manifest_path.is_symlink())):
                return False
            if manifest_path.is_symlink():
                try:
                    with manifest_path.open("r", encoding="utf-8") as stream:
                        manifest = json.load(stream)
                    if manifest.get("schema") != SCHEMA or manifest.get("id") != identifier:
                        raise JournalError("Recording journal schema or identity is invalid.")
                except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, JournalError):
                    # Explicit discard may remove an unreadable local journal;
                    # rmtree unlinks the manifest symlink without its target.
                    manifest = None
            else:
                try:
                    manifest = self._read_manifest(identifier, include_records=False)
                except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, JournalError):
                    # The recovery list exposes unreadable journals separately;
                    # an explicit discard is their only supported cleanup path.
                    manifest = None
            if manifest is not None and manifest.get("status") != "interrupted":
                raise RecoveryConflict("This recording is still active or is no longer available.")
            shutil.rmtree(path)
            _fsync_directory(self.root)
            return True

    def discard_stopped(self, session_id: str) -> bool:
        """Delete a finished (`stopped`) session's raw chunks. False if absent or
        in any other state; never raises for those."""
        try:
            identifier = _validate_session_id(session_id)
            path = self.root / identifier
            with self._lock:
                if path.is_symlink() or not path.is_dir():
                    return False
                if self._read_manifest(identifier, include_records=False).get("status") != "stopped":
                    return False
                shutil.rmtree(path)
                _fsync_directory(self.root)
                return True
        except (OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError, JournalError):
            return False

    def iter_audio(
        self,
        session_id: str,
        *,
        after_sequences: dict[str, int] | None = None,
        source_ids: set[str] | None = None,
        limit: int | None = None,
    ):
        """Yield verified committed chunks one at a time for bounded ASR replay."""
        identifier = _validate_session_id(session_id)
        manifest = self._read_manifest(identifier, include_records=False)
        after = after_sequences or {}
        source_entries = []

        def iter_source(source_id: str, records: list[dict[str, Any]], start: int):
            for chunk in islice(records, start, None):
                yield source_id, chunk

        for source_id in manifest["sources"]:
            if source_ids is not None and source_id not in source_ids:
                continue
            records = self._record_list(identifier, source_id)
            start = bisect_left(records, int(after.get(source_id, 0)), key=lambda item: int(item["sequence"]))
            source_entries.append(iter_source(source_id, records, start))
        entries = heapq.merge(
            *source_entries,
            key=lambda pair: (float(pair[1]["timestamp_s"]), pair[0], int(pair[1]["sequence"])),
        )
        for index, (source_id, chunk) in enumerate(entries):
            if limit is not None and index >= limit:
                break
            if not self._valid_chunk(identifier, source_id, chunk):
                continue
            raw = self._chunk_path(identifier, source_id, int(chunk["sequence"])).read_bytes()
            samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32767.0
            yield {
                "source_id": source_id,
                "sequence": int(chunk["sequence"]),
                "timestamp_s": float(chunk["timestamp_s"]),
                "samples": samples,
            }

    def materialize(
        self,
        session_id: str,
        destination: Path,
        *,
        replace_empty_destination: bool = False,
    ) -> dict[str, Any]:
        """Write the recording: a bounded-memory, synchronized mono mix of its sources."""
        identifier = _validate_session_id(session_id)
        destination = Path(destination).expanduser().resolve()
        manifest = self._read_manifest(identifier)
        summary = self._summarize(identifier, manifest, verify=True)
        if summary["status"] == "unreadable" or not any(s["committed_chunks"] for s in summary["sources"]):
            raise JournalNotice("No audio could be recovered.")

        if os.path.lexists(destination):
            info = destination.lstat()
            if not replace_empty_destination or not stat.S_ISREG(info.st_mode) or info.st_size != 0:
                raise JournalError("A recovery output already exists; choose a new destination.")
        first_timestamps = [
            float(chunk["timestamp_s"])
            for source in manifest["sources"].values()
            for chunk in source["chunks"]
            if self._valid_chunk(identifier, source["id"], chunk)
        ]
        timeline_start = min(first_timestamps, default=0.0)
        source_ends: list[int] = []
        for source in manifest["sources"].values():
            rate = int(source["sample_rate"])
            end = 0
            for chunk in source["chunks"]:
                if self._valid_chunk(identifier, source["id"], chunk):
                    target = max(0, round((float(chunk["timestamp_s"]) - timeline_start) * rate))
                    end = max(end, target + int(chunk["samples"]))
            source_ends.append(end)
        estimated_output_bytes = 2 * (sum(source_ends) + max(source_ends, default=0))
        safety_margin = 8 * 1024 * 1024
        if shutil.disk_usage(destination.parent).free < estimated_output_bytes + safety_margin:
            raise JournalNotice("There is not enough free disk space to finish this recording. Free some space, then try again.")

        # Both are gone again on return; `JobStore` removes what a killed process leaves of them.
        temp_tracks = destination.with_name(f".{destination.stem}.{uuid.uuid4().hex}.tmp")
        temp_mix = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.tmp")
        temp_tracks.mkdir(mode=0o700)
        published_destination = False
        track_paths: list[Path] = []
        try:
            for source_id, source in manifest["sources"].items():
                target = temp_tracks / f"{source_id}.wav"
                self._write_source_wav(identifier, source, target, timeline_start)
                if target.is_file():
                    track_paths.append(target)
            if not track_paths:
                raise JournalNotice("No audio could be recovered.")
            self._mix_wavs(track_paths, temp_mix)
            os.replace(temp_mix, destination)
            published_destination = True
            _fsync_directory(destination.parent)
        except BaseException:
            if published_destination:
                destination.unlink(missing_ok=True)
            raise
        finally:
            shutil.rmtree(temp_tracks, ignore_errors=True)
            temp_mix.unlink(missing_ok=True)
        return {
            "path": str(destination),
            "duration": self._wav_duration(destination),
            "gaps": [
                {"source_id": source["id"], **gap}
                for source in summary["sources"]
                for gap in source["gaps"]
            ],
        }

    def mark_status(self, session_id: str, status: str) -> None:
        if status not in ("recording", "recovering", "stopped", "interrupted", "failed"):
            raise JournalError("Invalid recording session status.")
        identifier = _validate_session_id(session_id)
        with self._lock:
            manifest = self._read_manifest(identifier)
            manifest["status"] = status
            manifest["updated_at"] = _utc_now()
            if status == "interrupted":
                manifest["interrupted_at"] = _utc_now()
            self._write_manifest(identifier, manifest)

    def begin_recovery(self, session_id: str) -> dict[str, Any]:
        """Atomically claim an interrupted or abandoned recording for recovery."""
        identifier = _validate_session_id(session_id)
        with self._lock:
            manifest = self._read_manifest(identifier)
            if manifest["status"] not in ("interrupted", "recording"):
                raise RecoveryConflict("This recording is already being recovered or is no longer available.")
            manifest["status"] = "recovering"
            manifest["updated_at"] = _utc_now()
            self._write_manifest(identifier, manifest)
            return self._summarize(identifier, manifest, verify=True)

    def mark_final_sequences(self, session_id: str, counts: dict[str, int]) -> None:
        """Record each client's next sequence number so an unacknowledged tail is visible."""
        identifier = _validate_session_id(session_id)
        if not isinstance(counts, dict):
            raise JournalError("Invalid final audio sequence table.")
        with self._lock:
            manifest = self._read_manifest(identifier)
            for source_id, count in counts.items():
                source = manifest["sources"].get(source_id)
                if source is None or isinstance(count, bool) or not isinstance(count, int) or not 0 <= count <= MAX_SEQUENCE_COUNT:
                    raise JournalError("Invalid final audio sequence count.")
                source["final_sequence_count"] = count
            manifest["updated_at"] = _utc_now()
            self._write_manifest(identifier, manifest)

    def mark_source_failed(self, session_id: str, source_id: str, *, timestamp_s: float, message: str) -> None:
        """Record a terminal device/permission failure with its session time."""
        identifier = _validate_session_id(session_id)
        try:
            stamp = float(timestamp_s)
        except (TypeError, ValueError) as exc:
            raise JournalError("Invalid source failure timestamp.") from exc
        if not math.isfinite(stamp) or not 0 <= stamp <= MAX_SESSION_SECONDS:
            raise JournalError("Source failure timestamp exceeds the meeting bounds.")
        if not isinstance(message, str) or not message.strip() or len(message) > 512:
            raise JournalError("Invalid source failure message.")
        with self._lock:
            manifest = self._read_manifest(identifier)
            if manifest["status"] != "recording":
                raise JournalError("Recording session is no longer accepting source status.")
            source = manifest["sources"].get(source_id)
            if source is None:
                raise JournalError("Audio source was not declared for this session.")
            source["failed"] = {
                "reason": "source_failure",
                "timestamp_s": stamp,
                "message": message.strip(),
            }
            manifest["updated_at"] = _utc_now()
            self._write_manifest(identifier, manifest)

    def _read_manifest(self, identifier: str, *, include_records: bool = True) -> dict[str, Any]:
        path = self.root / identifier / "manifest.json"
        with path.open("r", encoding="utf-8") as stream:
            manifest = json.load(stream)
        if manifest.get("schema") != SCHEMA or manifest.get("id") != identifier:
            raise JournalError("Recording journal schema or identity is invalid.")
        if not isinstance(manifest.get("sources"), dict):
            raise JournalError("Recording journal source table is invalid.")
        migrated = False
        for source_id, source in manifest["sources"].items():
            if not isinstance(source_id, str) or not _SOURCE_ID.fullmatch(source_id):
                raise JournalError("Recording journal source ID is invalid.")
            if not isinstance(source, dict):
                raise JournalError("Recording journal source record is invalid.")
            if source.get("id", source_id) != source_id:
                raise JournalError("Recording journal source identity is invalid.")
            label = source.get("label")
            sample_rate = source.get("sample_rate")
            if not isinstance(label, str) or not label.strip() or len(label) > 128:
                raise JournalError("Recording journal source label is invalid.")
            if (isinstance(sample_rate, bool) or not isinstance(sample_rate, int)
                    or not 8_000 <= sample_rate <= 192_000):
                raise JournalError("Recording journal source sample rate is invalid.")
            legacy_chunks = source.get("chunks", [])
            legacy_pending = source.get("pending", [])
            if not isinstance(legacy_chunks, list) or not isinstance(legacy_pending, list):
                raise JournalError("Recording journal source index is invalid.")
            records = self._records_for(identifier, source_id, legacy_chunks)
            index_path = self._index_path(identifier, source_id)
            if legacy_chunks and not index_path.exists():
                with self._lock:
                    if not index_path.exists():
                        index_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                        try:
                            with index_path.open("xb") as stream:
                                for entry in sorted(records.values(), key=lambda item: int(item["sequence"])):
                                    stream.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":"),
                                                            sort_keys=True).encode() + b"\n")
                                stream.flush()
                                os.fsync(stream.fileno())
                            _fsync_directory(index_path.parent)
                            migrated = True
                        except FileExistsError:
                            pass
            if legacy_pending:
                with self._lock:
                    for entry in legacy_pending:
                        sequence = int(entry["sequence"])
                        pending_path = self._pending_path(identifier, source_id, sequence)
                        if not pending_path.exists():
                            pending_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                            _atomic_json(pending_path, entry)
                            migrated = True
            if include_records:
                source["chunks"] = list(records.values())
                source["pending"] = self._pending_for(identifier, source_id, legacy_pending)
            else:
                source.pop("chunks", None)
                source.pop("pending", None)
        if migrated:
            with self._lock:
                self._write_manifest(identifier, manifest)
        return manifest

    def _write_manifest(self, identifier: str, manifest: dict[str, Any]) -> None:
        """Persist only session metadata; chunk history lives in an append-only index."""
        base = dict(manifest)
        base["sources"] = {
            source_id: {key: value for key, value in source.items() if key not in ("chunks", "pending")}
            for source_id, source in manifest["sources"].items()
        }
        _atomic_json(self.root / identifier / "manifest.json", base)

    def _records_for(
        self, identifier: str, source_id: str, legacy: list[dict[str, Any]] | None = None
    ) -> dict[int, dict[str, Any]]:
        with self._lock:
            return self._records_for_unlocked(identifier, source_id, legacy)

    def _records_for_unlocked(
        self, identifier: str, source_id: str, legacy: list[dict[str, Any]] | None = None
    ) -> dict[int, dict[str, Any]]:
        by_source = self._records.setdefault(identifier, {})
        if source_id in by_source:
            return by_source[source_id]
        records: dict[int, dict[str, Any]] = {}
        index_path = self._index_path(identifier, source_id)
        if index_path.is_file():
            try:
                raw = index_path.read_bytes()
                if raw and not raw.endswith(b"\n"):
                    committed_end = raw.rfind(b"\n") + 1
                    with index_path.open("r+b") as stream:
                        stream.truncate(committed_end)
                        stream.flush()
                        os.fsync(stream.fileno())
                    raw = raw[:committed_end]
                lines = raw.splitlines(keepends=True)
                for index, line in enumerate(lines):
                    if not line.endswith(b"\n"):
                        raise JournalError("Recording chunk index contains a truncated record.")
                    entry = json.loads(line)
                    sequence = self._validate_chunk_record(entry)
                    if sequence in records:
                        raise JournalError("Recording chunk index contains duplicate or invalid sequences.")
                    records[sequence] = entry
            except (OSError, ValueError, KeyError, TypeError) as exc:
                raise JournalError("Recording chunk index could not be read.") from exc
        for entry in legacy or []:
            sequence = self._validate_chunk_record(entry)
            records.setdefault(sequence, entry)
        by_source[source_id] = records
        self._committed_bytes[identifier] = sum(
            int(entry["bytes"])
            for source_records in by_source.values()
            for entry in source_records.values()
        )
        return records

    @staticmethod
    def _validate_chunk_record(entry: Any) -> int:
        """Reject malformed index values before timeline math or WAV sizing."""
        if not isinstance(entry, dict):
            raise JournalError("Recording chunk index contains an invalid record.")
        sequence = entry.get("sequence")
        timestamp = entry.get("timestamp_s")
        sample_rate = entry.get("sample_rate")
        samples = entry.get("samples")
        byte_count = entry.get("bytes")
        digest = entry.get("sha256")
        if isinstance(sequence, bool) or not isinstance(sequence, int) or not 0 <= sequence < MAX_SEQUENCE_COUNT:
            raise JournalError("Recording chunk index contains an invalid sequence number.")
        if isinstance(sample_rate, bool) or not isinstance(sample_rate, int) or not 8_000 <= sample_rate <= 192_000:
            raise JournalError("Recording chunk index contains an invalid sample rate.")
        if isinstance(samples, bool) or not isinstance(samples, int) or not 1 <= samples <= sample_rate * MAX_CHUNK_SECONDS:
            raise JournalError("Recording chunk index contains an invalid sample count.")
        if isinstance(byte_count, bool) or not isinstance(byte_count, int) or byte_count != samples * 2:
            raise JournalError("Recording chunk index contains an invalid byte count.")
        if isinstance(timestamp, bool) or not isinstance(timestamp, (int, float)):
            raise JournalError("Recording chunk index contains an invalid timestamp.")
        try:
            stamp = float(timestamp)
        except (TypeError, ValueError, OverflowError) as exc:
            raise JournalError("Recording chunk index contains an invalid timestamp.") from exc
        if (not math.isfinite(stamp) or stamp < 0
                or stamp + samples / sample_rate > MAX_SESSION_SECONDS):
            raise JournalError("Recording chunk index timestamp exceeds the meeting bounds.")
        if not isinstance(digest, str) or not _SHA256.fullmatch(digest):
            raise JournalError("Recording chunk index contains an invalid checksum.")
        return sequence

    def _record_list(self, identifier: str, source_id: str) -> list[dict[str, Any]]:
        by_source = self._record_lists.setdefault(identifier, {})
        if source_id not in by_source:
            by_source[source_id] = sorted(
                self._records_for(identifier, source_id).values(),
                key=lambda entry: int(entry["sequence"]),
            )
        return by_source[source_id]

    def _index_path(self, identifier: str, source_id: str) -> Path:
        return self.root / identifier / "chunks" / source_id / "index.jsonl"

    def _pending_dir(self, identifier: str, source_id: str) -> Path:
        return self.root / identifier / "pending" / source_id

    def _pending_path(self, identifier: str, source_id: str, sequence: int) -> Path:
        return self._pending_dir(identifier, source_id) / f"{sequence:012d}.json"

    def _pending_for(
        self, identifier: str, source_id: str, legacy: list[dict[str, Any]] | None = None
    ) -> list[dict[str, Any]]:
        pending = {int(item["sequence"]): item for item in (legacy or [])}
        directory = self._pending_dir(identifier, source_id)
        if directory.is_dir():
            for path in directory.glob("*.json"):
                try:
                    item = json.loads(path.read_text(encoding="utf-8"))
                    pending[int(item["sequence"])] = item
                except (OSError, ValueError, KeyError, TypeError):
                    continue
        committed = self._records_for(identifier, source_id)
        return [item for sequence, item in sorted(pending.items()) if sequence not in committed]

    def _append_index_record(self, identifier: str, source_id: str, entry: dict[str, Any]) -> None:
        path = self._index_path(identifier, source_id)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        new_index = not path.exists()
        with path.open("ab") as stream:
            stream.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode() + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        if new_index:
            _fsync_directory(path.parent)

    def _cleanup_uncommitted_files(self, identifier: str, manifest: dict[str, Any]) -> None:
        """Remove only temporary or unindexed payloads, which were never acknowledged."""
        for source_id in manifest["sources"]:
            committed = self._records_for(identifier, source_id)
            directory = self.root / identifier / "chunks" / source_id
            if directory.is_dir():
                for path in directory.iterdir():
                    if path.name == "index.jsonl" or not path.is_file():
                        continue
                    match = re.fullmatch(r"(?:\.)?(\d{12})\..+", path.name)
                    if match and int(match.group(1)) not in committed:
                        path.unlink(missing_ok=True)
            for pending_path in self._pending_dir(identifier, source_id).glob("*.json"):
                try:
                    sequence = int(json.loads(pending_path.read_text(encoding="utf-8"))["sequence"])
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                if sequence in committed:
                    pending_path.unlink(missing_ok=True)

    def _chunk_path(self, identifier: str, source_id: str, sequence: int) -> Path:
        return self.root / identifier / "chunks" / source_id / f"{sequence:012d}.pcm"

    def _valid_chunk(self, identifier: str, source_id: str, chunk: dict[str, Any]) -> bool:
        path = self._chunk_path(identifier, source_id, int(chunk["sequence"]))
        try:
            raw = path.read_bytes()
            samples = int(chunk["samples"])
            byte_count = int(chunk["bytes"])
            timestamp = float(chunk["timestamp_s"])
            rate = int(chunk["sample_rate"])
            if samples <= 0 or byte_count != samples * 2 or len(raw) != byte_count:
                return False
            if not 8_000 <= rate <= 192_000:
                return False
            if not math.isfinite(timestamp) or timestamp < 0 or timestamp + samples / rate > MAX_SESSION_SECONDS:
                return False
            digest = hashlib.sha256(raw).hexdigest()
        except (OSError, KeyError, TypeError, ValueError, OverflowError, ZeroDivisionError):
            return False
        return digest == chunk.get("sha256")

    def _summarize(self, identifier: str, manifest: dict[str, Any], *, verify: bool) -> dict[str, Any]:
        source_rows = []
        total_bytes = 0
        session_gaps = []
        for source_id, source in manifest["sources"].items():
            chunks = sorted(source.get("chunks", []), key=lambda item: int(item["sequence"]))
            committed = []
            gaps: list[dict[str, Any]] = []
            previous = -1
            previous_chunk: dict[str, Any] | None = None
            for chunk in chunks:
                sequence = int(chunk["sequence"])
                if sequence > previous + 1:
                    gaps.append({
                        "from_sequence": previous + 1, "to_sequence": sequence - 1,
                        "timestamp_s": float(chunk["timestamp_s"]),
                    })
                timestamp = float(chunk["timestamp_s"])
                if previous_chunk is not None:
                    previous_end = float(previous_chunk["timestamp_s"]) + (
                        int(previous_chunk["samples"]) / int(previous_chunk["sample_rate"])
                    )
                    delta = timestamp - previous_end
                    if delta > TIMESTAMP_GAP_TOLERANCE_SECONDS:
                        gaps.append({
                            "reason": "timestamp_gap",
                            "after_sequence": int(previous_chunk["sequence"]),
                            "before_sequence": sequence,
                            "from_timestamp_s": previous_end,
                            "to_timestamp_s": timestamp,
                            "duration_seconds": delta,
                        })
                    elif delta < -TIMESTAMP_GAP_TOLERANCE_SECONDS:
                        gaps.append({
                            "reason": "timestamp_overlap",
                            "after_sequence": int(previous_chunk["sequence"]),
                            "before_sequence": sequence,
                            "from_timestamp_s": timestamp,
                            "to_timestamp_s": previous_end,
                            "duration_seconds": -delta,
                        })
                valid = not verify or self._valid_chunk(identifier, source_id, chunk)
                if valid:
                    committed.append(chunk)
                    total_bytes += int(chunk["bytes"])
                else:
                    gaps.append({
                        "from_sequence": sequence,
                        "to_sequence": sequence,
                        "reason": "checksum_mismatch",
                        "timestamp_s": chunk.get("timestamp_s"),
                    })
                previous = sequence
                previous_chunk = chunk
            for pending in source.get("pending", []):
                sequence = int(pending["sequence"])
                gaps.append({
                    "from_sequence": sequence,
                    "to_sequence": sequence,
                    "reason": "unacknowledged",
                    "timestamp_s": pending.get("timestamp_s"),
                })
            final_count = source.get("final_sequence_count")
            if isinstance(final_count, int) and final_count > 0:
                known = sorted({int(chunk["sequence"]) for chunk in source.get("chunks", [])}
                               | {int(pending["sequence"]) for pending in source.get("pending", [])})
                cursor = 0
                for sequence in known:
                    if sequence > cursor:
                        gaps.append({"from_sequence": cursor, "to_sequence": sequence - 1})
                    cursor = max(cursor, sequence + 1)
                if final_count > cursor:
                    gaps.append({"from_sequence": cursor, "to_sequence": final_count - 1,
                                 "reason": "unacknowledged"})
            failed = source.get("failed")
            if isinstance(failed, dict):
                gaps.append({
                    "reason": failed.get("reason", "source_failure"),
                    "timestamp_s": failed.get("timestamp_s"),
                    "message": failed.get("message", "Audio source stopped unexpectedly."),
                })

            def gap_order(gap: dict[str, Any]) -> tuple[float, int]:
                timestamp = gap.get("timestamp_s", gap.get("from_timestamp_s"))
                ordered_time = float(timestamp) if isinstance(timestamp, (int, float)) else float("inf")
                return ordered_time, int(gap.get("from_sequence", gap.get("before_sequence", -1)))

            gaps.sort(key=gap_order)
            session_gaps.extend({"source_id": source_id, **gap} for gap in gaps)
            source_rows.append({
                "id": source_id,
                "label": source["label"],
                "sample_rate": int(source["sample_rate"]),
                "committed_chunks": len(committed),
                "committed_sequences": [int(chunk["sequence"]) for chunk in committed],
                "committed_samples": sum(int(chunk["samples"]) for chunk in committed),
                "committed_audio_end_s": max((
                    float(chunk["timestamp_s"])
                    + int(chunk["samples"]) / int(chunk["sample_rate"])
                    for chunk in committed
                ), default=0.0),
                "gaps": gaps,
                "failed": source.get("failed"),
            })
        return {
            "id": identifier,
            "status": manifest["status"],
            "created_at": manifest["created_at"],
            "updated_at": manifest["updated_at"],
            "metadata": manifest.get("metadata", {}),
            "sources": source_rows,
            "gaps": session_gaps,
            "bytes_committed": total_bytes,
            "max_session_bytes": int(manifest.get("max_session_bytes", self.max_session_bytes)),
        }

    @staticmethod
    def _write_zeros(writer: wave.Wave_write, count: int) -> None:
        zero_block = b"\0" * (16_000 * 2)
        while count > 0:
            frames = min(count, 16_000)
            writer.writeframesraw(zero_block[:frames * 2])
            count -= frames

    def _write_source_wav(
        self, identifier: str, source: dict[str, Any], destination: Path, timeline_start: float
    ) -> None:
        rate = int(source["sample_rate"])
        temp = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.tmp")
        try:
            with wave.open(str(temp), "wb") as writer:
                writer.setnchannels(1)
                writer.setsampwidth(2)
                writer.setframerate(rate)
                cursor = 0
                for chunk in sorted(source.get("chunks", []), key=lambda item: int(item["sequence"])):
                    if not self._valid_chunk(identifier, source["id"], chunk):
                        continue
                    target = max(0, round((float(chunk["timestamp_s"]) - timeline_start) * rate))
                    if target > cursor:
                        self._write_zeros(writer, target - cursor)
                        cursor = target
                    raw = self._chunk_path(identifier, source["id"], int(chunk["sequence"])).read_bytes()
                    overlap = max(0, cursor - target)
                    raw = raw[min(len(raw), overlap * 2):]
                    writer.writeframesraw(raw)
                    cursor += len(raw) // 2
            _fsync_file(temp)
            os.replace(temp, destination)
            _fsync_directory(destination.parent)
        finally:
            temp.unlink(missing_ok=True)

    @staticmethod
    def _mix_wavs(paths: list[Path], destination: Path) -> None:
        readers = [wave.open(str(path), "rb") for path in paths]
        try:
            rates = {reader.getframerate() for reader in readers}
            if len(rates) != 1 or any(reader.getnchannels() != 1 or reader.getsampwidth() != 2 for reader in readers):
                raise JournalError("Source tracks do not share the supported PCM format.")
            rate = rates.pop()
            with wave.open(str(destination), "wb") as writer:
                writer.setnchannels(1)
                writer.setsampwidth(2)
                writer.setframerate(rate)
                while True:
                    blocks = [reader.readframes(16_000) for reader in readers]
                    if not any(blocks):
                        break
                    frame_counts = [len(block) // 2 for block in blocks]
                    count = max(frame_counts)
                    mixed = np.zeros(count, dtype=np.int32)
                    active = np.zeros(count, dtype=np.int16)
                    for block, frames in zip(blocks, frame_counts):
                        if not frames:
                            continue
                        values = np.frombuffer(block, dtype="<i2").astype(np.int32)
                        mixed[:frames] += values
                        active[:frames] += 1
                    active[active == 0] = 1
                    output = np.clip(mixed[:count] // active[:count], -32768, 32767).astype("<i2")
                    writer.writeframesraw(output.tobytes())
            _fsync_file(destination)
        finally:
            for reader in readers:
                reader.close()

    @staticmethod
    def _wav_duration(path: Path) -> float:
        with wave.open(str(path), "rb") as reader:
            return reader.getnframes() / reader.getframerate()


class JournalSession:
    def __init__(self, journal: RecordingJournal, session_id: str):
        self.journal = journal
        self.id = _validate_session_id(session_id)
        self.path = journal.root / self.id

    def declare_pending(self, *, source_id: str, sequence: int, timestamp_s: float) -> None:
        """Durably record a frame header before its payload is written."""
        if not isinstance(source_id, str) or not _SOURCE_ID.fullmatch(source_id):
            raise InvalidChunk("Invalid audio source ID.")
        if isinstance(sequence, bool) or not isinstance(sequence, int) or not 0 <= sequence < MAX_SEQUENCE_COUNT:
            raise InvalidChunk("Invalid audio sequence number.")
        try:
            stamp = float(timestamp_s)
        except (TypeError, ValueError) as exc:
            raise InvalidChunk("Invalid audio timestamp.") from exc
        if not math.isfinite(stamp) or stamp < 0:
            raise InvalidChunk("Invalid audio timestamp.")
        if stamp > MAX_SESSION_SECONDS:
            raise JournalQuotaExceeded(_TOO_LONG)
        with self.journal._lock:
            manifest = self.journal._read_manifest(self.id, include_records=False)
            if manifest["status"] != "recording":
                raise JournalError("Recording session is no longer accepting audio.")
            source = manifest["sources"].get(source_id)
            if source is None:
                raise InvalidChunk("Audio source was not declared for this session.")
            if source.get("failed"):
                raise JournalError("The audio source already reported a terminal failure.")
            if sequence in self.journal._records_for(self.id, source_id):
                return
            pending_dir = self.journal._pending_dir(self.id, source_id)
            if not pending_dir.exists():
                pending_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                _fsync_directory(pending_dir.parent)
            _atomic_json(self.journal._pending_path(self.id, source_id, sequence), {
                "sequence": sequence, "timestamp_s": stamp,
            })

    def append(
        self,
        *,
        source_id: str,
        sequence: int,
        timestamp_s: float,
        samples: np.ndarray,
    ) -> dict[str, Any]:
        if not isinstance(source_id, str) or not _SOURCE_ID.fullmatch(source_id):
            raise InvalidChunk("Invalid audio source ID.")
        if isinstance(sequence, bool) or not isinstance(sequence, int) or not 0 <= sequence < MAX_SEQUENCE_COUNT:
            raise InvalidChunk("Invalid audio sequence number.")
        try:
            stamp = float(timestamp_s)
        except (TypeError, ValueError) as exc:
            raise InvalidChunk("Invalid audio timestamp.") from exc
        if not math.isfinite(stamp) or stamp < 0:
            raise InvalidChunk("Invalid audio timestamp.")
        if stamp > MAX_SESSION_SECONDS:
            raise JournalQuotaExceeded(_TOO_LONG)
        values = np.asarray(samples)
        if values.ndim != 1 or values.size == 0:
            raise InvalidChunk("Audio frame is empty or exceeds the bounded chunk size.")
        if not np.issubdtype(values.dtype, np.number):
            raise InvalidChunk("Audio frame contains invalid samples.")

        with self.journal._lock:
            manifest = self.journal._read_manifest(self.id, include_records=False)
            if manifest["status"] != "recording":
                raise JournalError("Recording session is no longer accepting audio.")
            source = manifest["sources"].get(source_id)
            if source is None:
                raise InvalidChunk("Audio source was not declared for this session.")
            if source.get("failed"):
                raise JournalError("The audio source already reported a terminal failure.")
            if values.size > int(source["sample_rate"]) * MAX_CHUNK_SECONDS:
                raise InvalidChunk("Audio frame exceeds the five-second chunk limit.")
            if not np.all(np.isfinite(values)):
                raise InvalidChunk("Audio frame contains invalid samples.")
            payload = (np.clip(values.astype(np.float32), -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            digest = hashlib.sha256(payload).hexdigest()
            if stamp + values.size / int(source["sample_rate"]) > MAX_SESSION_SECONDS:
                raise JournalQuotaExceeded(_TOO_LONG)
            records = self.journal._records_for(self.id, source_id)
            existing = records.get(sequence)
            if existing is not None:
                if (
                    existing.get("sha256") != digest
                    or float(existing.get("timestamp_s", -1)) != stamp
                    or int(existing.get("sample_rate", -1)) != int(source["sample_rate"])
                    or int(existing.get("samples", -1)) != int(values.size)
                ):
                    raise SequenceConflict("This audio sequence was already committed with different data.")
                return {"durable": True, "duplicate": True, "source_id": source_id, "sequence": sequence}
            ordered = self.journal._record_list(self.id, source_id)
            if ordered and sequence <= int(ordered[-1]["sequence"]):
                raise InvalidChunk("Audio sequence numbers must increase within a source.")
            if ordered and stamp < float(ordered[-1]["timestamp_s"]):
                raise InvalidChunk("Audio timestamps must not move backwards within a source.")
            current_bytes = self.journal._committed_bytes.get(self.id, 0)
            max_bytes = int(manifest["max_session_bytes"])
            if current_bytes + len(payload) > max_bytes:
                source["failed"] = {
                    "reason": "storage_limit",
                    "timestamp_s": stamp,
                    "message": "The recording reached its longest possible length; everything until then is saved.",
                }
                manifest["updated_at"] = _utc_now()
                self.journal._write_manifest(self.id, manifest)
                raise JournalQuotaExceeded(_TOO_LONG)

            pending = {
                "sequence": sequence,
                "timestamp_s": stamp,
                "sample_rate": int(source["sample_rate"]),
                "sha256": digest,
                "bytes": len(payload),
            }
            pending_dir = self.journal._pending_dir(self.id, source_id)
            pending_path = self.journal._pending_path(self.id, source_id, sequence)
            if not pending_dir.exists():
                pending_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                _fsync_directory(pending_dir.parent)
            if not pending_path.exists():
                _atomic_json(pending_path, {
                    "sequence": sequence, "timestamp_s": stamp,
                })

            chunk_path = self.journal._chunk_path(self.id, source_id, sequence)
            if not chunk_path.parent.exists():
                chunk_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                _fsync_directory(chunk_path.parent.parent)
            temp = chunk_path.with_name(f".{chunk_path.name}.{uuid.uuid4().hex}.tmp")
            try:
                with temp.open("xb") as stream:
                    stream.write(payload)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temp, chunk_path)
                _fsync_directory(chunk_path.parent)
                record = {
                    "sequence": sequence,
                    "timestamp_s": stamp,
                    "sample_rate": int(source["sample_rate"]),
                    "samples": int(values.size),
                    "bytes": len(payload),
                    "sha256": digest,
                }
                self.journal._append_index_record(self.id, source_id, record)
                records[sequence] = record
                ordered.append(record)
                self.journal._committed_bytes[self.id] = current_bytes + len(payload)
                pending_path.unlink(missing_ok=True)
            except BaseException:
                temp.unlink(missing_ok=True)
                raise
        return {"durable": True, "duplicate": False, "source_id": source_id, "sequence": sequence}
