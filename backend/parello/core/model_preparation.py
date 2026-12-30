"""Explicit preparation metadata and integrity checks for supported ASR models."""

from __future__ import annotations

import atexit
import errno
import hashlib
import json
import multiprocessing
import os
import re
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Literal, Mapping, Protocol

from ..dictation.stt import MODEL_IDS, _required_files
from . import catalog, models


Role = Literal["dictation", "live", "final"]
MANIFEST_VERSION = 1
_CHUNK_SIZE = 64 * 1024
_REVISION = re.compile(r"^[0-9a-fA-F]{40,64}$")
_SHA256 = re.compile(r"^[0-9a-fA-F]{64}$")
_GIT_BLOB_SHA1 = re.compile(r"^[0-9a-fA-F]{40}$")
_MAX_EVENT_BYTES = 16 * 1024
_METADATA_TIMEOUT_SECONDS = 10
_MAX_DOWNLOAD_WORKERS = 1
DOWNLOAD_STOPPED = "The download stopped. Check your internet connection, then try again."
DISK_FULL = "There is not enough free disk space. Free some space, then try again."


def is_disk_full(exc: object) -> bool:
    return isinstance(exc, OSError) and exc.errno in (errno.ENOSPC, errno.EDQUOT)


def plain_download_error(reason: object) -> str:
    """What a person reads when a model download fails. The reason itself belongs in the log."""
    return DISK_FULL if "no space left" in str(reason).lower() else DOWNLOAD_STOPPED


@dataclass(frozen=True)
class SetupModel:
    backend: str
    repo_id: str
    required: tuple[str, ...]


@dataclass(frozen=True)
class PreparationSpec:
    request_id: str
    model: SetupModel
    cache_dir: str
    manifest_dir: str


class PreparationWorker(Protocol):
    spec: PreparationSpec

    def start(self) -> None: ...
    def read_event(self) -> dict | None: ...
    def is_alive(self) -> bool: ...
    def terminate(self) -> None: ...
    def kill(self) -> None: ...
    def join(self, timeout: float) -> None: ...


class ProcessPreparationWorker:
    """Own one spawned Hub operation and a single overwrite-only status slot."""

    def __init__(self, spec: PreparationSpec):
        self.spec = spec
        self._context = multiprocessing.get_context("spawn")
        self._snapshot = self._context.Array("c", _MAX_EVENT_BYTES, lock=True)
        self._last_sequence = 0
        self._last_event: dict | None = None
        self._last_progress: tuple[int, int] | None = None
        self._process = self._context.Process(
            target=_preparation_child,
            args=(spec, self._snapshot),
            name=f"parello-model-setup-{spec.request_id[:24]}",
            daemon=True,
        )
        self._cleanup_registered = False

    def start(self) -> None:
        self._process.start()
        atexit.register(self._terminate_at_exit)
        self._cleanup_registered = True

    def read_event(self) -> dict | None:
        with self._snapshot.get_lock():
            raw = self._snapshot.get_obj().value
        if raw:
            try:
                candidate = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                candidate = None
            if isinstance(candidate, dict) and candidate.get("request_id") == self.spec.request_id:
                sequence = candidate.get("sequence")
                if isinstance(sequence, int) and sequence > self._last_sequence:
                    self._last_sequence = sequence
                    self._last_event = candidate
                    self._last_progress = None
                    return self._event_with_progress(candidate)

        if self._last_event and self._last_event.get("phase") == "downloading":
            event = self._event_with_progress(self._last_event)
            progress = (event.get("bytes_downloaded"), event.get("bytes_total"))
            if progress != self._last_progress:
                self._last_progress = progress
                return event
        return None

    def is_alive(self) -> bool:
        return self._process.is_alive()

    def terminate(self) -> None:
        if self._process.is_alive():
            self._process.terminate()

    def kill(self) -> None:
        if self._process.is_alive():
            self._process.kill()

    def join(self, timeout: float) -> None:
        self._process.join(max(0, timeout))
        if not self._process.is_alive():
            self._unregister_cleanup()

    def _event_with_progress(self, event: dict) -> dict:
        output = dict(event)
        if event.get("phase") != "downloading":
            return output
        try:
            manifest = load_manifest(_manifest_path(self.spec), self.spec.model)
            downloaded, total = _known_transfer_bytes(self.spec, manifest["artifacts"])
        except (OSError, ValueError):
            output["bytes_downloaded"] = None
            output["bytes_total"] = None
        else:
            output["bytes_downloaded"] = downloaded
            output["bytes_total"] = total
        return output

    def _unregister_cleanup(self) -> None:
        if self._cleanup_registered:
            atexit.unregister(self._terminate_at_exit)
            self._cleanup_registered = False

    def _terminate_at_exit(self) -> None:
        if not self._process.is_alive():
            return
        self._process.terminate()
        self._process.join(0.25)
        if self._process.is_alive():
            self._process.kill()
            self._process.join(0.25)


def _preparation_child(spec: PreparationSpec, snapshot) -> None:
    sequence = 0

    def publish(phase: str, **details) -> None:
        nonlocal sequence
        sequence += 1
        event = {"sequence": sequence, "request_id": spec.request_id, "phase": phase, **details}
        encoded = json.dumps(event, separators=(",", ":")).encode("utf-8")
        if len(encoded) >= _MAX_EVENT_BYTES:
            raise ValueError("Model preparation status exceeded its bounded message size.")
        with snapshot.get_lock():
            snapshot.get_obj().value = encoded

    try:
        publish("starting", stage="startup")
        manifest_file = _manifest_path(spec)
        manifest_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)

        if manifest_file.exists():
            try:
                cached_manifest = load_manifest(manifest_file, spec.model)
                cached_snapshot = _snapshot_for_revision(
                    spec.cache_dir, spec.model.repo_id, cached_manifest["revision"],
                    local_files_only=True,
                )
                verify_artifacts(cached_snapshot, cached_manifest["artifacts"])
            except Exception:
                # The receipt belongs to this feature; keep shared Hub bytes untouched.
                manifest_file.unlink(missing_ok=True)
            else:
                publish("checking")
                models.record_prepared_revision(spec.cache_dir, spec.model.repo_id, cached_manifest["revision"])
                publish("ready", revision=cached_manifest["revision"], source="verified-cache")
                return

        publish("metadata", stage="model-info")
        from huggingface_hub import HfApi, constants, snapshot_download
        from huggingface_hub.utils import disable_progress_bars

        disable_progress_bars()
        # The library writes 10 MB at a time: on a slow line nothing would seem to arrive for a minute.
        constants.DOWNLOAD_CHUNK_SIZE = 256 * 1024

        model_info = HfApi().model_info(
            spec.model.repo_id,
            timeout=_METADATA_TIMEOUT_SECONDS,
            files_metadata=True,
        )
        manifest = build_manifest(spec.model, model_info)
        save_manifest(manifest_file, manifest)
        publish("metadata", stage="snapshot-info", revision=manifest["revision"])

        from tqdm.auto import tqdm

        class _DownloadStageTqdm(tqdm):
            def __init__(self, *args, **kwargs):
                publish(
                    "downloading",
                    revision=manifest["revision"],
                    bytes_downloaded=0,
                    bytes_total=sum(item["size"] for item in manifest["artifacts"]),
                )
                kwargs["disable"] = True
                super().__init__(*args, **kwargs)

        snapshot_path = snapshot_download(
            repo_id=spec.model.repo_id,
            revision=manifest["revision"],
            cache_dir=spec.cache_dir,
            local_files_only=False,
            allow_patterns=[item["path"] for item in manifest["artifacts"]],
            max_workers=_MAX_DOWNLOAD_WORKERS,
            etag_timeout=_METADATA_TIMEOUT_SECONDS,
            tqdm_class=_DownloadStageTqdm,
        )
        publish("checking", revision=manifest["revision"])
        try:
            verify_artifacts(Path(snapshot_path), manifest["artifacts"])
        except ValueError:
            _remove_damaged(Path(snapshot_path), manifest["artifacts"])
            raise
        save_manifest(manifest_file, manifest)
        models.record_prepared_revision(spec.cache_dir, spec.model.repo_id, manifest["revision"])
        publish("ready", revision=manifest["revision"], source="download")
    except Exception as exc:
        message = f"{type(exc).__name__}: {exc}".replace("\x00", "")[:1000]
        try:
            publish("failed", error=message)
        except Exception:
            pass


def _remove_damaged(snapshot: Path, artifacts: list[dict]) -> None:
    """The library keeps every file that has the right size, so a damaged one would fail each new attempt."""
    for artifact in artifacts:
        try:
            verify_artifacts(snapshot, [artifact])
        except ValueError:
            link = snapshot / artifact["path"]
            link.resolve().unlink(missing_ok=True)
            link.unlink(missing_ok=True)


def manifest_path(manifest_dir: str | Path, model: SetupModel) -> Path:
    name = model.backend
    if not re.fullmatch(r"[a-z0-9_-]+", name) or (
            model.backend in MODEL_IDS and model.repo_id != MODEL_IDS[model.backend]):
        name = hashlib.sha256(model.repo_id.encode("utf-8")).hexdigest()
    return Path(manifest_dir) / f"{name}.json"


def _manifest_path(spec: PreparationSpec) -> Path:
    return manifest_path(spec.manifest_dir, spec.model)


def _snapshot_for_revision(
    cache_dir: str, repo_id: str, revision: str, *, local_files_only: bool,
) -> Path:
    from huggingface_hub import snapshot_download

    return Path(snapshot_download(
        repo_id=repo_id,
        revision=revision,
        cache_dir=cache_dir,
        local_files_only=local_files_only,
    ))


def _known_transfer_bytes(spec: PreparationSpec, artifacts: list[dict]) -> tuple[int, int]:
    repo_folder = Path(spec.cache_dir) / f"models--{spec.model.repo_id.replace('/', '--')}"
    blobs = repo_folder / "blobs"
    downloaded = 0
    total = 0
    for artifact in artifacts:
        size = artifact["size"]
        total += size
        identifiers = [artifact.get("sha256"), artifact.get("git_blob_sha1")]
        observed = 0
        for identifier in identifiers:
            if not identifier:
                continue
            for suffix in ("", ".incomplete"):
                candidate = blobs / f"{identifier}{suffix}"
                try:
                    if candidate.is_file():
                        observed = min(size, candidate.stat().st_size)
                        break
                except OSError:
                    continue
            if observed:
                break
        downloaded += observed
    return downloaded, total


def setup_model(backend: str, repo_id: str | None = None) -> SetupModel:
    if backend not in MODEL_IDS:
        raise ValueError("Choose a supported speech model before downloading.")
    if repo_id is not None and repo_id != MODEL_IDS[backend]:
        # A catalog or custom Hugging Face id (admission is checked by the caller).
        if not catalog.valid_repo_id(repo_id):
            raise ValueError("Choose a supported speech model before downloading.")
    return SetupModel(
        backend=backend,
        repo_id=repo_id or MODEL_IDS[backend],
        required=_required_files(backend, repo_id or MODEL_IDS[backend]),
        
    )


def build_manifest(model: SetupModel, model_info: object) -> dict:
    revision = _get(model_info, "sha")
    if not isinstance(revision, str) or not _REVISION.fullmatch(revision):
        raise ValueError("Model metadata did not provide an immutable revision.")

    siblings = _get(model_info, "siblings")
    if not isinstance(siblings, (list, tuple)):
        raise ValueError("Model metadata is missing file metadata.")

    by_path: dict[str, object] = {}
    for sibling in siblings:
        path = _get(sibling, "rfilename")
        if not isinstance(path, str):
            raise ValueError("Model metadata contains an invalid artifact path.")
        _safe_relative_path(path)
        if path in by_path:
            raise ValueError("Model metadata contains duplicate artifact paths.")
        by_path[path] = sibling

    artifacts = [_artifact_metadata(path, by_path.get(path)) for path in model.required]
    manifest = {
        "version": MANIFEST_VERSION,
        "repo_id": model.repo_id,
        "revision": revision,
        "artifacts": artifacts,
    }
    _validate_manifest(manifest, model)
    return manifest


def verify_artifacts(snapshot: Path, expected: list[dict]) -> None:
    if not isinstance(expected, list) or not expected:
        raise ValueError("Model artifact verification requires expected metadata.")

    seen: set[str] = set()
    for entry in expected:
        if not isinstance(entry, Mapping):
            raise ValueError("Model artifact verification metadata is invalid.")
        relative = entry.get("path")
        if not isinstance(relative, str):
            raise ValueError("Model artifact path is invalid.")
        _safe_relative_path(relative)
        if relative in seen:
            raise ValueError(f"Duplicate model artifact path: {relative}")
        seen.add(relative)

        size = entry.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise ValueError(f"Model artifact size is invalid: {relative}")
        sha256 = entry.get("sha256")
        git_blob_sha1 = entry.get("git_blob_sha1")
        if sha256 is not None and (not isinstance(sha256, str) or not _SHA256.fullmatch(sha256)):
            raise ValueError(f"Model artifact SHA256 is invalid: {relative}")
        if git_blob_sha1 is not None and (
            not isinstance(git_blob_sha1, str) or not _GIT_BLOB_SHA1.fullmatch(git_blob_sha1)
        ):
            raise ValueError(f"Model artifact Git blob hash is invalid: {relative}")
        if sha256 is None and git_blob_sha1 is None:
            raise ValueError(f"Model artifact has no verification digest: {relative}")

        artifact = Path(snapshot).joinpath(*PurePosixPath(relative).parts)
        try:
            if not artifact.is_file():
                raise ValueError(f"Model artifact is missing: {relative}")
            actual_size = artifact.stat().st_size
        except OSError as exc:
            raise ValueError(f"Model artifact is missing: {relative}") from exc
        if actual_size <= 0:
            raise ValueError(f"Model artifact must be non-empty: {relative}")
        if actual_size != size:
            raise ValueError(f"Model artifact verification failed: {relative}")

        sha256_hash = hashlib.sha256() if sha256 is not None else None
        git_hash = hashlib.sha1() if git_blob_sha1 is not None else None
        if git_hash is not None:
            git_hash.update(b"blob " + str(size).encode("ascii") + b"\0")
        try:
            with artifact.open("rb") as stream:
                while chunk := stream.read(_CHUNK_SIZE):
                    if sha256_hash is not None:
                        sha256_hash.update(chunk)
                    if git_hash is not None:
                        git_hash.update(chunk)
        except OSError as exc:
            raise ValueError(f"Model artifact verification failed: {relative}") from exc
        if sha256_hash is not None and sha256_hash.hexdigest().lower() != sha256.lower():
            raise ValueError(f"Model artifact verification failed: {relative}")
        if git_hash is not None and git_hash.hexdigest().lower() != git_blob_sha1.lower():
            raise ValueError(f"Model artifact verification failed: {relative}")


def save_manifest(path: Path, manifest: Mapping[str, object]) -> None:
    _validate_manifest(manifest)
    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=destination.parent,
            prefix=f".{destination.name}.", suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            os.fchmod(stream.fileno(), 0o600)
            json.dump(manifest, stream, sort_keys=True, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, destination)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def load_manifest(path: Path, model: SetupModel) -> dict:
    try:
        manifest = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("Model preparation manifest is unreadable.") from exc
    _validate_manifest(manifest, model)
    return manifest


def _artifact_metadata(path: str, sibling: object | None) -> dict:
    if sibling is None:
        raise ValueError(f"Model metadata is missing required artifact: {path}")
    size = _get(sibling, "size")
    lfs = _get(sibling, "lfs")
    lfs_size = _get(lfs, "size") if lfs is not None else None
    if size is None:
        size = lfs_size
    if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
        raise ValueError(f"Model metadata has invalid artifact size: {path}")
    if lfs_size is not None and lfs_size != size:
        raise ValueError(f"Model metadata has conflicting artifact sizes: {path}")

    raw_sha256 = _get(lfs, "sha256") if lfs is not None else None
    raw_blob = _get(sibling, "blob_id")
    sha256 = raw_sha256 if isinstance(raw_sha256, str) and _SHA256.fullmatch(raw_sha256) else None
    # For LFS files the Hub's blob id hashes the small pointer file, not the weights; sha256 is the check.
    git_blob_sha1 = raw_blob if sha256 is None and isinstance(raw_blob, str) and _GIT_BLOB_SHA1.fullmatch(raw_blob) else None
    if sha256 is None and git_blob_sha1 is None:
        raise ValueError(f"Model metadata has no supported artifact digest: {path}")
    return {
        "path": path,
        "size": size,
        "sha256": sha256.lower() if sha256 else None,
        "git_blob_sha1": git_blob_sha1.lower() if git_blob_sha1 else None,
    }


def _validate_manifest(manifest: object, model: SetupModel | None = None) -> None:
    if not isinstance(manifest, Mapping) or manifest.get("version") != MANIFEST_VERSION:
        raise ValueError("Model preparation manifest version is invalid.")
    repo_id = manifest.get("repo_id")
    revision = manifest.get("revision")
    artifacts = manifest.get("artifacts")
    if not isinstance(repo_id, str) or not repo_id or not isinstance(revision, str) \
            or not _REVISION.fullmatch(revision):
        raise ValueError("Model preparation manifest identity is invalid.")
    if model is not None and repo_id != model.repo_id:
        raise ValueError("Model preparation manifest does not match the requested model.")
    if not isinstance(artifacts, list) or not artifacts:
        raise ValueError("Model preparation manifest has no artifacts.")
    try:
        verify_artifacts_shape(artifacts)
    except ValueError as exc:
        raise ValueError(f"Model preparation manifest is invalid: {exc}") from exc
    if model is not None:
        paths = [entry["path"] for entry in artifacts]
        if paths != list(model.required):
            raise ValueError("Model preparation manifest artifacts do not match the requested model.")


def verify_artifacts_shape(expected: list[object]) -> None:
    """Validate artifact entries without touching model bytes."""
    if not expected:
        raise ValueError("artifact list is empty")
    seen: set[str] = set()
    for entry in expected:
        if not isinstance(entry, Mapping):
            raise ValueError("artifact entry is invalid")
        path = entry.get("path")
        if not isinstance(path, str):
            raise ValueError("artifact path is invalid")
        _safe_relative_path(path)
        if path in seen:
            raise ValueError("duplicate artifact path")
        seen.add(path)
        size = entry.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size <= 0:
            raise ValueError("artifact size is invalid")
        sha256 = entry.get("sha256")
        git_blob_sha1 = entry.get("git_blob_sha1")
        if sha256 is not None and (not isinstance(sha256, str) or not _SHA256.fullmatch(sha256)):
            raise ValueError("artifact SHA256 is invalid")
        if git_blob_sha1 is not None and (
            not isinstance(git_blob_sha1, str) or not _GIT_BLOB_SHA1.fullmatch(git_blob_sha1)
        ):
            raise ValueError("artifact Git blob hash is invalid")
        if sha256 is None and git_blob_sha1 is None:
            raise ValueError("artifact digest is missing")


def _safe_relative_path(value: str) -> PurePosixPath:
    if not value or "\\" in value or "\x00" in value:
        raise ValueError(f"Model artifact path is unsafe: {value!r}")
    parts = value.split("/")
    path = PurePosixPath(value)
    if path.is_absolute() or any(part in {"", ".", ".."} for part in parts) \
            or (len(value) >= 2 and value[1] == ":"):
        raise ValueError(f"Model artifact path is unsafe: {value!r}")
    return path


def _get(value: object, name: str) -> object | None:
    if isinstance(value, Mapping):
        return value.get(name)
    return getattr(value, name, None)
