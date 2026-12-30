"""The serial job queue.

One job at a time, because both pipelines saturate the GPU: two concurrent
runs make both slower and risk memory pressure. A queue is also what makes the
UI honest -- drop in five files and watch them work through in order.

`JobStore` owns the registry, the persistence of job history across restarts,
and the lifecycle of the worker subprocess defined in `worker.py`.
"""

from __future__ import annotations

import contextlib
import json
import logging
import multiprocessing as mp
import os
import queue
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

from ..core.inference import BusyError, InferenceCoordinator, Lease, close_duplicate_handle
from ..core.model_preparation import DISK_FULL, is_disk_full
from .model import Job, recording_title, start_time
from .worker import SPEAKER_SUFFIXES, SPEECH_CHECKPOINT, _child_main, collect_outputs

log = logging.getLogger(__name__)

CHILD_POLL = 0.25
TERMINATE_GRACE = 5.0
SWEEP_EVERY = 3600.0
RETENTION_SECONDS = 30 * 86400


def _output_folder_name(title: str) -> str:
    """The title as it is, without what a folder name cannot hold."""
    name = re.sub(r"(?<=\d):(?=\d)", ".", title)   # a time: Finder allows no colon
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]+', " ", name)
    stem = " ".join(name.split()).strip(". ")
    # Keep room for filesystem suffixes even for multi-byte titles.
    return stem.encode("utf-8")[:180].decode("utf-8", errors="ignore").strip() or "Transcription"


def _reserve_output_folder(root: Path, title: str) -> Path:
    stem = _output_folder_name(title)
    root.mkdir(parents=True, exist_ok=True)
    for number in range(1, 10001):
        candidate = root / (stem if number == 1 else f"{stem} ({number})")
        try:
            candidate.mkdir()
            return candidate
        except FileExistsError:
            continue
    raise OSError("Too many transcription folders have the same name.")
# ---------------------------------------------------------------------------
# the store
# ---------------------------------------------------------------------------

class JobStore:
    """Thread-safe job registry with a single serial worker."""

    def __init__(
        self,
        output_root: Path,
        input_root: Path,
        state_file: Optional[Path] = None,
        inference_coordinator: Optional[InferenceCoordinator] = None,
        audio_retention: Optional[Callable[[], str]] = None,
        discard_journal: Optional[Callable[[str], bool]] = None,
        speaker_pack_dir: Optional[Path] = None,
        output_parent: Optional[Callable[[], Path]] = None,
    ):
        self.output_root = output_root.resolve()
        self.output_parent = output_parent or (lambda: self.output_root)
        self.input_root = input_root.resolve()
        self.state_file = state_file
        self.discard_journal = discard_journal
        self.speaker_pack_dir = speaker_pack_dir
        self.audio_retention = audio_retention or (lambda: "keep")
        self.inference_coordinator = inference_coordinator or InferenceCoordinator()
        self._jobs: dict[str, Job] = {}
        self._order: list[str] = []
        self._lock = threading.RLock()
        self._save_lock = threading.Lock()
        self.output_changes = threading.RLock()
        self._queue: "queue.Queue[str]" = queue.Queue()
        self._history_read = False
        self._load()
        self._worker = threading.Thread(target=self._run_forever, daemon=True, name="parello-worker")
        self._worker.start()

    # --- registry ---

    def submit(self, job: Job) -> Job:
        with self._lock:
            if job.status == "queued":
                job.output_parent = str(self.output_parent().resolve())
            self._jobs[job.id] = job
            self._order.insert(0, job.id)
        self._queue.put(job.id)
        self.save()
        return job

    def submit_retry(self, job: Job) -> bool:
        """Atomically admit at most one active retry for the same recording."""
        if not job.retry_of:
            raise ValueError("retry jobs must identify their source job")
        with self._lock:
            original = self._jobs.get(job.retry_of)
            if original is not None:
                job.title = original.title
            if any(existing.retry_of == job.retry_of
                   and existing.status in ("queued", "running")
                   for existing in self._jobs.values()):
                return False
            job.output_parent = str(self.output_parent().resolve())
            self._jobs[job.id] = job
            self._order.insert(0, job.id)
            self._queue.put(job.id)
        self.save()
        return True

    def rename_recording_title(self, job_id: str, title: str) -> bool:
        """Update a recording and its transcript versions as one saved change."""
        with self.output_changes, self._save_lock:
            with self._lock:
                selected = self._jobs.get(job_id)
                if selected is None:
                    return False

                source = selected.source
                journal_id = (selected.capture or {}).get("journal_id")

                def belongs_to_recording(job: Job) -> bool:
                    return (
                        job.id == selected.id
                        or (source and job.source == source)
                        or (journal_id and job.origin == "live"
                            and (job.capture or {}).get("journal_id") == journal_id)
                    )

                moves: dict[str, tuple[Path, Path]] = {}
                moved: list[tuple[Path, Path]] = []
                original_payload = []
                stem = _output_folder_name(title)
                try:
                    payload = []
                    for job_id in self._order:
                        job = self._jobs.get(job_id)
                        if job is None:
                            continue
                        previous = job.persistable()
                        original_payload.append(previous)
                        entry = dict(previous)
                        if belongs_to_recording(job):
                            entry["title"] = title
                            if job.status == "done" and job.out_dir:
                                source_folder = Path(job.out_dir)
                                # A Mac disk ignores capital letters: for it, a new spelling is the same folder.
                                same_name = stem.casefold() in (source_folder.name.casefold(),
                                                                (job.output_name_base or "").casefold())
                                if not same_name:
                                    if not self.output_folder(job):
                                        raise OSError("The transcription folder is unavailable.")
                                    if job.out_dir not in moves:
                                        target = _reserve_output_folder(source_folder.parent, title)
                                        moves[job.out_dir] = (source_folder, target)
                                    entry["out_dir"] = str(moves[job.out_dir][1])
                                    entry["output_name_base"] = stem
                                    identity = source_folder.stat()
                                    previous["pending_folder_move"] = [str(moves[job.out_dir][1]),
                                                                       identity.st_dev, identity.st_ino]
                        payload.append(entry)
                except Exception as exc:
                    for _, target in moves.values():
                        with contextlib.suppress(OSError):
                            target.rmdir()
                    log.debug("Could not snapshot live recording title: %s", exc)
                    return False

            try:
                # If the process stops mid-move, history still knows where the
                # original directory may have gone and can verify its identity.
                if moves:
                    self._write_state(original_payload)
                for source_folder, target in moves.values():
                    source_folder.rename(target)
                    moved.append((source_folder, target))
                self._write_state(payload)
            except Exception as exc:
                stranded = {}
                for source_folder, target in reversed(moved):
                    try:
                        if os.path.lexists(source_folder):
                            raise FileExistsError(source_folder)
                        target.rename(source_folder)
                    except OSError:
                        stranded[str(source_folder)] = str(target)
                for source_folder, target in moves.values():
                    if (source_folder, target) not in moved:
                        with contextlib.suppress(OSError):
                            target.rmdir()
                with self._lock:
                    for job in self._jobs.values():
                        if job.out_dir in stranded:
                            job.out_dir = stranded[job.out_dir]
                log.debug("Could not persist live recording title: %s", exc)
                return False

            # Keep the new title invisible until its snapshot is safely on disk.
            # A retry may join while the write is in progress; update it here too.
            with self._lock:
                for job in self._jobs.values():
                    if belongs_to_recording(job):
                        if job.out_dir in moves:
                            job.out_dir = str(moves[job.out_dir][1])
                            job.output_name_base = stem
                        job.title = title
        return True

    def get(self, job_id: str) -> Optional[Job]:
        with self._lock:
            return self._jobs.get(job_id)

    def list(self) -> list[Job]:
        with self._lock:
            return [self._jobs[i] for i in self._order if i in self._jobs]

    def cancel(self, job_id: str) -> bool:
        """Queued jobs drop out; a running job's subprocess is terminated."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.status not in ("queued", "running"):
                return False
            job.cancel_requested = True
            if job.status == "queued":
                job.status = "cancelled"
                job.stage = "cancelled"
                job.finished_at = time.time()
        self.save()
        return True

    def delete(self, job_id: str, remove_files: bool = False) -> bool:
        with self.output_changes:
            with self._lock:
                job = self._jobs.get(job_id)
                if job is None or job.status == "running":
                    return False
                self._jobs.pop(job_id, None)
                if job_id in self._order:
                    self._order.remove(job_id)
            if remove_files:
                self._remove_files(job)
            self.save()
        return True

    def _remove_files(self, job: Job) -> None:
        """Delete a job's outputs and its uploaded audio -- never anything outside
        the directories this store owns."""
        if job.out_dir:
            out = Path(job.out_dir).resolve()
            if self._owns_output_folder(job) and out.is_dir():
                shutil.rmtree(out, ignore_errors=True)
                log.info("Removed %s", out)
        if job.source:
            src = Path(job.source).resolve()
            still_used = any(j.source == job.source for j in self.list() if j.id != job.id)
            if src.parent == self.input_root and not still_used:
                if src.is_file():
                    src.unlink(missing_ok=True)
                    log.info("Removed %s", src)
                self._drop_copies(src, [job])
        # A live job's draft stays in input_root so failed work can be retried.
        if job.live_transcript_path:
            draft = Path(job.live_transcript_path).resolve()
            if draft.parent == self.input_root and draft.is_file():
                draft.unlink(missing_ok=True)
                log.info("Removed %s", draft)

    def _drop_copies(self, src: Path, jobs: list[Job]) -> None:
        """Delete all audio of a recording except `src` itself: the crash-recovery copy, and the
        separate sides that versions up to 0.1.2 wrote into <stem>.sources/."""
        sides = src.with_name(f"{src.stem}.sources")
        if sides.is_dir() and not sides.is_symlink():
            shutil.rmtree(sides, ignore_errors=True)
        for jid in {(j.capture or {}).get("journal_id") for j in jobs} - {None}:
            try:
                if self.discard_journal:
                    self.discard_journal(jid)
            except Exception:
                log.exception("Could not discard journal %s", jid)

    def _remove_leftovers(self) -> None:
        """Once per start, before anything new is recorded: delete audio that no recording in the list uses.
        Versions up to 0.1.2 left it behind when a recording was removed, and a Parello that was stopped while
        it saved a recording leaves half-written files. Never touched: interrupted recordings (`discard_journal`
        refuses them), and a recording's own file, which may have been kept on purpose."""
        if not self._history_read:   # without the list, everything would look unused
            return
        try:
            jobs = self.list()
            stems = {j.stem for j in jobs}
            journals = {(j.capture or {}).get("journal_id") for j in jobs}
            unused = [*self.input_root.glob(".*.tmp"),
                      *(p for p in self.input_root.glob("*.sources") if p.stem not in stems)]
            for path in unused:
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path, ignore_errors=True)
                elif path.is_file():
                    path.unlink(missing_ok=True)
            for path in self.input_root.glob(".live-sessions/*"):
                if path.name not in journals and self.discard_journal:
                    self.discard_journal(path.name)
        except Exception:
            log.exception("Could not remove leftover audio")

    def _hide_program_files(self) -> None:
        """Once per start: in folders of versions up to 0.1.2, Finder still shows these files."""
        from ..core import formats
        for job in self.list():
            with contextlib.suppress(OSError):   # a disk that is not connected, or a folder without access
                folder = self.output_folder(job)
                for path in folder.iterdir() if folder else ():
                    if path.name.startswith(f"{job.stem}."):
                        formats.hide(path)

    def _owns_output_folder(self, job: Job) -> bool:
        if not job.out_dir:
            return False
        path = Path(job.out_dir)
        parent = Path(job.output_parent) if job.output_parent else self.output_root
        return path.resolve().parent == parent and not path.is_symlink()

    def output_folder(self, job: Job) -> Optional[Path]:
        if self._owns_output_folder(job):
            folder = Path(job.out_dir)
            if folder.is_dir():
                return folder
        return None

    # --- persistence ---

    def save(self) -> None:
        """Persist the job list. Best-effort: history is a convenience, and a
        failure to write it must never fail the run that produced it.

        Serialised on its own lock, because the worker thread and the request
        threads both save: cancelling a job while another finishes used to let
        two writers share one scratch file, and the interleaved result was a
        `state.json` that no longer parsed -- taking the whole history with it
        on the next start. The scratch name carries the pid for the same
        reason, so nothing outside this process can share it either.

        `_lock` is taken *inside* `_save_lock` only to snapshot, never the
        other way round, and no caller of save() already holds it -- so the
        two can never deadlock, and API reads are not stuck behind disk I/O.
        """
        if self.state_file is None:
            return
        try:
            with self._save_lock:
                with self._lock:
                    payload = [
                        self._jobs[i].persistable() for i in self._order if i in self._jobs
                    ]
                self._write_state(payload)
        except Exception as exc:
            log.debug("Could not persist job state: %s", exc)

    def _write_state(self, payload: list[dict[str, Any]]) -> None:
        if self.state_file is None:
            return
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_file.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        tmp.replace(self.state_file)

    def _load(self) -> None:
        if self.state_file is None or not self.state_file.is_file():
            return
        try:
            payload = json.loads(self.state_file.read_text(encoding="utf-8"))
        except Exception as exc:
            log.warning("Ignoring unreadable job history (%s)", exc)
            return

        with self._lock:
            for entry in payload:
                job = Job(id=entry["id"], filename=entry["filename"],
                          source=entry.get("source", ""), mode=entry["mode"],
                          language=entry.get("language", "auto"),
                          num_speakers=entry.get("num_speakers"),
                          timestamps=entry.get("timestamps", False))
                for attr in ("status", "stage", "error", "speaker_labels_failed", "no_speech", "speaker_labels_pending", "duration",
                             "detected_language", "transcript_language",
                             "speakers", "created_at", "started_at", "finished_at",
                             "out_dir", "output_parent", "output_name_base", "outputs", "origin", "asr_backend", "asr_model",
                             "diarization_model", "live_backend", "live_model",
                             "capture", "recorded_at", "title", "min_speakers", "max_speakers",
                             "speaker_names", "initial_prompt", "live_transcript_path",
                             "retry_of", "audio_deleted_at"):
                    if entry.get(attr) is not None:
                        setattr(job, attr, entry[attr])

                if job.origin == "live":
                    job.recorded_at = start_time(job.recorded_at)
                    job.title = job.title or recording_title(job.recorded_at or job.created_at)

                self._recover_output_move(job, entry.get("pending_folder_move"))
                self._rebase_moved_paths(job)
                # Speech may have finished before optional speaker processing stopped.
                if job.status in ("running", "queued") and not self._recover_speech(job):
                    job.status = "error"
                    job.stage = "interrupted"
                    job.error = "Parello was closed before this transcription was finished. Try again."
                    job.finished_at = job.finished_at or time.time()

                self._jobs[job.id] = job
                self._order.append(job.id)
                if job.status == "done" and job.transcript_language is None:
                    self._set_transcript_language(job)   # backfill; persisted by the next save()
        self._history_read = True

    @staticmethod
    def _recover_output_move(job: Job, pending: object) -> None:
        if not job.out_dir or not isinstance(pending, list) or len(pending) != 3:
            return
        path, device, inode = pending
        if not isinstance(path, str):
            return
        old, target = Path(job.out_dir), Path(path)
        if old.parent != target.parent or target.is_symlink():
            return
        try:
            identity = target.stat()
            if target.is_dir() and (identity.st_dev, identity.st_ino) == (device, inode):
                job.out_dir = str(target)
        except OSError:
            pass

    def _rebase_moved_paths(self, job: Job) -> None:
        """Point paths at this store's folders when the data folder was moved or
        renamed: a stored path that no longer exists is
        replaced by the same-named entry under the current root, if that exists."""
        def rebase(value: Optional[str], root: Path) -> Optional[str]:
            if not value or Path(value).exists():
                return value
            candidate = root / Path(value).name
            return str(candidate) if candidate.exists() else value
        if not job.output_parent:
            job.out_dir = rebase(job.out_dir, self.output_root)
        job.source = rebase(job.source, self.input_root) or job.source
        job.live_transcript_path = rebase(job.live_transcript_path, self.input_root)

    def _recover_speech(self, job: Job) -> bool:
        if not job.out_dir or job.mode != "both":
            return False
        out_dir = Path(job.out_dir).resolve()
        if not self._owns_output_folder(job):
            return False
        try:
            checkpoint = json.loads((out_dir / SPEECH_CHECKPOINT).read_text(encoding="utf-8"))
            outputs = checkpoint["outputs"]
            if not outputs or not all(
                Path(item["name"]).name == item["name"] and (out_dir / item["name"]).is_file()
                for item in outputs
            ):
                return False
        except (OSError, ValueError, KeyError, TypeError):
            return False

        for suffix in SPEAKER_SUFFIXES:
            try:
                (out_dir / f"{job.stem}{suffix}").unlink(missing_ok=True)
            except OSError:
                log.warning("Could not remove partial speaker output for %s", job.id)
        job.speakers = []
        job.speaker_labels_failed = True
        job.error = None
        job.outputs = outputs
        job.detected_language = checkpoint.get("detected_language")
        job.duration = checkpoint.get("duration") or job.duration
        job.finished_at = time.time()
        job.add_log("Speaker processing did not finish. Kept the completed transcript.")
        job.status, job.stage = "done", "done"
        return True

    @staticmethod
    def _set_transcript_language(job: Job) -> None:
        """Detect the language from the transcript text file; missing or unclear leaves None."""
        from ..core.language import transcript_language
        name = next((o["name"] for o in job.outputs if o["name"].endswith(".txt")), None)
        if not (job.out_dir and name):
            return
        try:
            job.transcript_language = transcript_language(
                (Path(job.out_dir) / name).read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError):
            pass

    # --- worker ---

    def _finished_recordings(self) -> list[tuple[Path, list[Job]]]:
        """Recordings with a final transcript, nothing running and their audio still there. Call with `_lock` held."""
        by_source: dict[str, list[Job]] = {}
        for job in self._jobs.values():
            if job.source:
                by_source.setdefault(job.source, []).append(job)
        found = [(Path(source).resolve(), group) for source, group in by_source.items()
                 if any(j.status == "done" for j in group)
                 and not any(j.status in ("queued", "running") for j in group)]
        return [(src, group) for src, group in found if src.parent == self.input_root and src.is_file()]

    def sweep_audio(self, now: Optional[float] = None) -> None:
        """Keep one audio file per finished recording, and apply the audio retention setting to it.
        Never raises: it runs beside the job pipeline. Only audio goes -- transcripts, outputs and drafts stay."""
        try:
            with self._lock:
                finished = self._finished_recordings()
            # Outside the lock: an hour of recording is thousands of small files.
            for src, group in finished:
                self._drop_copies(src, group)
            policy = self.audio_retention()
            if policy not in ("30d", "after_final"):
                return
            now = time.time() if now is None else now
            changed = False
            with self._lock:
                for src, group in self._finished_recordings():
                    finals = [j for j in group if j.status == "done"]
                    latest_speaker_attempt = max(
                        (j for j in finals if j.mode in ("both", "diarize")
                         or j.speaker_labels_failed or j.speaker_labels_pending),
                        key=lambda j: (j.finished_at or j.created_at, j.created_at), default=None,
                    )
                    if latest_speaker_attempt and (latest_speaker_attempt.speaker_labels_failed
                                                   or latest_speaker_attempt.speaker_labels_pending):
                        continue
                    latest = max(j.finished_at or j.created_at for j in finals)
                    if policy == "30d" and now - latest < RETENTION_SECONDS:
                        continue
                    src.unlink(missing_ok=True)
                    log.info("Removed audio %s (retention: %s)", src.name, policy)
                    for j in group:
                        j.audio_deleted_at = now
                    changed = True
            if changed:
                self.save()
        except Exception:
            log.exception("Audio retention sweep failed")

    def _run_forever(self) -> None:
        self._remove_leftovers()
        self._hide_program_files()
        self.sweep_audio()
        while True:
            try:
                job_id = self._queue.get(timeout=SWEEP_EVERY)
            except queue.Empty:
                self.sweep_audio()
                continue
            job = self.get(job_id)
            if job is None or job.status != "queued":
                continue
            lease: Optional[Lease] = None
            try:
                lease = self._wait_for_inference(job)
                if lease is None:
                    continue
                self._execute(job, lease)
            except Exception as exc:  # a bug here must never kill the worker
                log.exception("Job %s crashed", job.id)
                job.status, job.stage = "error", "failed"
                job.error = DISK_FULL if is_disk_full(exc) else str(exc)
                job.finished_at = time.time()
            finally:
                if lease is not None:
                    lease.release()
                self.save()
                self.sweep_audio()

    def _wait_for_inference(self, job: Job) -> Optional[Lease]:
        """Take the shared lease at execution time without reordering the queue."""
        while True:
            with self._lock:
                if job.status != "queued" or job.cancel_requested:
                    if job.cancel_requested and job.status == "queued":
                        job.status, job.stage = "cancelled", "cancelled"
                        job.finished_at = time.time()
                    return None
            try:
                return self.inference_coordinator.try_acquire("file")
            except BusyError:
                time.sleep(CHILD_POLL)

    def _spec(self, job: Job) -> dict:
        original = self._jobs.get(job.retry_of)
        return {
            "job_id": job.id, "filename": job.filename,
            "source": job.source, "out_dir": job.out_dir, "mode": job.mode,
            "language": job.language, "num_speakers": job.num_speakers,
            "min_speakers": job.min_speakers, "max_speakers": job.max_speakers,
            "speaker_names": job.speaker_names, "timestamps": job.timestamps,
            "initial_prompt": job.initial_prompt,
            "asr_backend": job.asr_backend, "asr_model": job.asr_model,
            "diarization_model": job.diarization_model,
            "speaker_pack_dir": str(self.speaker_pack_dir) if self.speaker_pack_dir else None,
            "origin": job.origin, "recorded_at": job.recorded_at,
            "capture": job.capture,
            "live_backend": job.live_backend, "live_model": job.live_model,
            "live_transcript": job.live_transcript_path,
            "retry_of": job.retry_of,
            "earlier_out_dir": original.out_dir if original else None,
        }

    def _start_child(self, job: Job, inference_lease: Optional[Lease] = None):
        """Spawn the worker for `job`; return its message queue and process.

        Spawn rather than fork: fork after torch has touched Metal is not safe,
        and a fresh interpreter is what keeps a crashed job from poisoning the
        parent. Kept separate from the message loop so each can be exercised
        on its own.
        """
        ctx = mp.get_context("spawn")
        q = ctx.Queue()
        lock_handle = inference_lease.duplicate_handle() if inference_lease else None
        try:
            proc = ctx.Process(target=_child_main, args=(self._spec(job), q, lock_handle), daemon=True)
            proc.start()
        except BaseException:
            close_duplicate_handle(lock_handle)
            raise
        return q, proc

    def _execute(self, job: Job, inference_lease: Optional[Lease] = None) -> None:
        if job.cancel_requested:
            job.status, job.stage = "cancelled", "cancelled"
            job.finished_at = time.time()
            return

        job.status, job.stage = "running", "preparing"
        job.started_at = time.time()
        parent = Path(job.output_parent) if job.output_parent else self.output_root
        folder_title = job.title or Path(job.filename).stem
        try:
            job.out_dir = str(_reserve_output_folder(parent, folder_title))
        except OSError as exc:
            if is_disk_full(exc):
                raise
            # The person answered "Don't Allow" to macOS, or the disk of a chosen folder is not connected.
            place = str(parent).replace(str(Path.home()), "~", 1)
            raise RuntimeError(
                f"Parello can’t save in {place}. Allow it in System Settings › Privacy & Security › Files & Folders, "
                "or choose another output folder in Settings. Then try again.") from exc
        job.output_name_base = _output_folder_name(folder_title)
        self.save()

        q, proc = self._start_child(job, inference_lease)
        log.info("Starting %s (%s, pid %s)", job.filename, job.mode, proc.pid)

        outcome: Optional[tuple[str, Any]] = None
        terminated = False

        def stop() -> None:
            """Terminate the child, escalating to SIGKILL if it ignores the first ask."""
            log.info("Cancelling job %s (pid %s)", job.id, proc.pid)
            proc.terminate()
            proc.join(TERMINATE_GRACE)
            if proc.is_alive():
                log.warning("Job %s did not exit on terminate; killing pid %s", job.id, proc.pid)
                proc.kill()
                proc.join(TERMINATE_GRACE)

        while True:
            # Checked every iteration, not only when the queue goes idle: a
            # chatty backend can keep messages arriving faster than the poll
            # timeout, and a cancel must not wait behind them.
            if job.cancel_requested and not terminated:
                stop()
                terminated = True

            try:
                kind, payload = q.get(timeout=CHILD_POLL)
            except queue.Empty:
                if not proc.is_alive():
                    outcome = outcome or self._drain(q)
                    break
                continue

            if kind == "log":
                job.add_log(payload)
                # The browser no longer shows a live log -- this is now the
                # only place progress is visible while a job runs.
                log.info("[%s] %s", job.filename, payload)
            elif kind == "stage":
                job.stage = payload
            elif kind == "duration":
                job.duration = payload
            elif kind == "models":
                job.asr_backend = payload.get("asr_backend") or job.asr_backend
                job.asr_model = payload.get("asr_model") or job.asr_model
                job.diarization_model = payload.get("diarization_model") or job.diarization_model
            else:
                outcome = (kind, payload)
                break

        proc.join(TERMINATE_GRACE)
        if proc.is_alive():  # nothing left to wait for; do not leak the process
            proc.kill()
            proc.join(TERMINATE_GRACE)

        if terminated:
            job.status, job.stage = "cancelled", "cancelled"
            job.add_log("Cancelled.")
        elif outcome and outcome[0] == "done":
            result = outcome[1]
            job.speakers = result.get("speakers", [])
            job.speaker_labels_failed = result.get("speaker_labels_failed", False)
            job.no_speech = result.get("no_speech", False)
            job.detected_language = result.get("detected_language")
            job.duration = result.get("duration") or job.duration
            job.outputs = result.get("outputs", [])
            job.asr_backend = result.get("asr_backend") or job.asr_backend
            job.asr_model = result.get("asr_model") or job.asr_model
            job.diarization_model = result.get("diarization_model") or job.diarization_model
            job.status, job.stage = "done", "done"
        elif self._recover_speech(job):
            log.warning("Speaker processing stopped for %s; kept the completed transcript.", job.filename)
        elif outcome and outcome[0] == "error":
            job.status, job.stage = "error", "failed"
            job.error = outcome[1]
            job.add_log(f"ERROR  {outcome[1]}")
        else:
            # No result and the process is gone: a crash inside a native library.
            code = proc.exitcode
            job.status, job.stage = "error", "failed"
            job.error = ("The transcription stopped unexpectedly. Try again. "
                         "If it keeps happening, close other apps to free memory.")
            job.add_log(f"{job.error} (code {code})")
            log.warning("The worker exited unexpectedly (code %s).", code)

        job.finished_at = time.time()
        with self.output_changes:
            if job.status == "done" and job.title and job.title != folder_title:
                if not self.rename_recording_title(job.id, job.title):
                    log.warning("Kept the original output folder for renamed transcription %s.", job.id)
        # A cancelled or crashed run leaves half-written files behind; listing
        # them as results would offer a truncated transcript as a finished one.
        if job.status == "done" and job.out_dir and not job.outputs:
            job.outputs = collect_outputs(Path(job.out_dir))
        if job.status == "done":
            self._set_transcript_language(job)

        if job.status == "done":
            from ..core import formats
            log.info("Finished %s in %s", job.filename, formats.clock(job.elapsed))
        elif job.status == "error":
            log.warning("Failed %s: %s", job.filename, job.error)
        elif job.status == "cancelled":
            log.info("Cancelled %s", job.filename)

    @staticmethod
    def _drain(q) -> Optional[tuple[str, Any]]:
        """Last read after the child exits: messages can still be in flight."""
        final = None
        while True:
            try:
                kind, payload = q.get_nowait()
            except (queue.Empty, OSError, ValueError):
                return final
            if kind in ("done", "error"):
                final = (kind, payload)
