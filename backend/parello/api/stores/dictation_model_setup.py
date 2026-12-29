"""Persisted, single-flight preparation for supported local speech models."""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Callable

from ...core import catalog, models
from ...core.model_preparation import (
    DOWNLOAD_STOPPED,
    PreparationSpec,
    PreparationWorker,
    ProcessPreparationWorker,
    _snapshot_for_revision,
    load_manifest,
    manifest_path,
    plain_download_error,
    setup_model,
)
from ...dictation.stt import MODEL_IDS, _has_complete_weights, profile_capabilities

log = logging.getLogger(__name__)

_ROLES = {"dictation", "live", "final"}
_ACTIVE_PHASES = {"connecting", "downloading", "checking", "cancelling"}
_VALID_PHASES = _ACTIVE_PHASES | {"idle", "cancelled", "ready", "failed"}
_NO_PROGRESS_SECONDS = 60.0
# Also covers the first import of the download library, which is slow right after Parello was installed.
_METADATA_TIMEOUT_SECONDS = 30.0
# 2.5 GB take hours on a slow line; a download that stands still is caught by _NO_PROGRESS_SECONDS.
_OPERATION_TIMEOUT_SECONDS = 12 * 3600.0
_MONITOR_INTERVAL_SECONDS = 0.25
_STOP_BUDGET_SECONDS = 3.0
_SHORT_JOIN_SECONDS = 0.25
_REVISION = re.compile(r"^[0-9a-fA-F]{40,64}$")
_NOT_USABLE = "The speech model was downloaded, but Parello can’t use it. Quit Parello, open it again, then try again."
_INTERRUPTED = "The download was interrupted because Parello was closed. Try again: it continues where it stopped."
_STILL_STOPPING = "The last download is still stopping. Try again in a moment."


class DifferentSpeechModelDownloadInProgress(RuntimeError):
    """A different selected model is already being prepared."""


class StaleModelPreparationRequest(RuntimeError):
    """The request ID does not identify the current preparation operation."""


class PreparationWorkerStopFailed(RuntimeError):
    """The owned preparation process could not be stopped and reaped."""


class DictationModelSetup:
    """Own, persist and monitor one explicit speech-model preparation operation."""

    def __init__(
        self,
        *,
        state_file: Path | None = None,
        worker_factory: Callable[[PreparationSpec], PreparationWorker] | None = None,
        clock: Callable[[], float] = time.monotonic,
        model_ready: Callable[[str], bool] | None = None,
    ) -> None:
        self._state_file = Path(state_file) if state_file is not None else None
        self._manifest_dir = (
            self._state_file.parent / "model-preparation-manifests"
            if self._state_file is not None
            else Path(tempfile.gettempdir()) / f"parello-model-preparation-{os.getpid()}-{id(self)}"
        )
        self._worker_factory = worker_factory or ProcessPreparationWorker
        self._clock = clock
        self._model_ready = model_ready or self._is_model_ready
        self._lock = threading.Lock()
        self._read_lock = threading.Lock()
        self._monitor_stop = threading.Event()
        self._worker: PreparationWorker | None = None
        self._monitor: threading.Thread | None = None
        self._closed = False
        self._started_at: float | None = None
        self._phase_started_at: float | None = None
        self._last_progress_at: float | None = None
        self._last_progress_bytes: int | None = None
        self._last_progress_sample_at: float | None = None
        self._worker_stage: str | None = None
        self._ready_model: str | None = None  # model whose files _is_model_ready checks
        self._state = self._load_state()
        self._persisted_payload = self._serialize_persistent_state(self._state)
        if self._state["phase"] in _ACTIVE_PHASES:
            self._state.update(
                status="failed",
                phase="failed",
                error=_INTERRUPTED,
                downloaded_bytes=None,
                total_bytes=None,
                bytes_per_sec=None,
            )
            self._persist_locked()

    def get(self) -> dict[str, object]:
        self._advance()
        with self._lock:
            return dict(self._state)

    def start(self, backend: str, *, role: str = "dictation", model: str | None = None) -> dict[str, object]:
        if not isinstance(backend, str) or backend not in MODEL_IDS:
            raise ValueError("Choose a supported speech model before downloading.")
        if not isinstance(role, str) or role not in _ROLES:
            raise ValueError("Choose a supported model preparation role.")
        model = setup_model(backend, model)
        with self._lock:
            if self._closed:
                raise PreparationWorkerStopFailed("The model preparation store is shutting down.")
            if self._worker is not None and self._worker.is_alive():
                phase = self._state["phase"]
                if phase == "cancelling":
                    raise PreparationWorkerStopFailed(_STILL_STOPPING)
                if phase in _ACTIVE_PHASES:
                    if self._state["model"] != model.repo_id:
                        raise DifferentSpeechModelDownloadInProgress(
                            "A different speech model is already downloading. Wait for it to finish before requesting another model."
                        )
                    return dict(self._state)
                raise PreparationWorkerStopFailed(_STILL_STOPPING)
            if self._worker is not None:
                self._worker.join(0)
            self._worker = None
            request_id = str(uuid.uuid4())
            spec = PreparationSpec(
                request_id=request_id,
                model=model,
                cache_dir=str(models.hub_cache_dir()),
                manifest_dir=str(self._manifest_dir),
            )
            self._state = self._new_state(
                status="downloading",
                backend=backend,
                model=model.repo_id,
                error=None,
                request_id=request_id,
                role=role,
                revision=None,
                phase="connecting",
            )
            now = self._clock()
            self._started_at = now
            self._phase_started_at = now
            self._last_progress_at = now
            self._last_progress_bytes = None
            self._last_progress_sample_at = None
            self._worker_stage = None
            self._persist_locked()
            try:
                self._worker = self._worker_factory(spec)
                self._worker.start()
            except Exception as exc:
                self._worker = None
                log.warning("Could not start model preparation: %s", self._safe_error(str(exc)))
                self._set_failed_locked("The download could not start. Try again.")
                self._persist_locked()
                return dict(self._state)
            self._start_monitor_locked(request_id)
            return dict(self._state)

    def cancel(self, request_id: str) -> dict[str, object]:
        self._advance()
        try:
            normalized_id = str(uuid.UUID(request_id))
        except (ValueError, TypeError, AttributeError) as exc:
            raise StaleModelPreparationRequest("That model preparation request is no longer active.") from exc

        with self._lock:
            if (
                normalized_id != self._state.get("request_id")
                or self._state["phase"] not in _ACTIVE_PHASES
                or self._worker is None
            ):
                raise StaleModelPreparationRequest("That model preparation request is no longer active.")
            worker = self._worker
            self._state.update(status="downloading", phase="cancelling", error=None)
            self._phase_started_at = self._clock()
            self._persist_locked()

        stopped = self._stop_worker(worker)
        with self._lock:
            if self._state.get("request_id") != normalized_id:
                raise StaleModelPreparationRequest("That model preparation request is no longer active.")
            if stopped:
                self._worker = None
                self._remove_unfinished(worker.spec)
                self._state.update(
                    status="idle",
                    phase="cancelled",
                    error=None,
                    bytes_per_sec=None,
                )
            else:
                self._set_failed_locked("The download could not be stopped. Quit Parello and open it again.")
            self._persist_locked()
            result = dict(self._state)
        if not stopped:
            raise PreparationWorkerStopFailed(result["error"] or "Model preparation worker is still running.")
        return result

    def close(self) -> None:
        with self._lock:
            worker = self._worker
            monitor = self._monitor
            active = self._state["phase"] in _ACTIVE_PHASES
            request_id = self._state.get("request_id")
            self._closed = True
            self._monitor_stop.set()
            if active:
                self._state.update(status="downloading", phase="cancelling", error=None)
                self._phase_started_at = self._clock()
                self._persist_locked()

        deadline = time.monotonic() + _STOP_BUDGET_SECONDS
        stopped = True if worker is None else self._stop_worker(worker, deadline=deadline)
        remaining = max(0.0, deadline - time.monotonic())
        if monitor is not None and monitor is not threading.current_thread():
            monitor.join(remaining)

        with self._lock:
            if active and self._state.get("request_id") == request_id:
                if stopped:
                    self._worker = None
                self._set_failed_locked(_INTERRUPTED)
                self._persist_locked()
            elif stopped:
                self._worker = None

    def _monitor_loop(self) -> None:
        while not self._monitor_stop.wait(_MONITOR_INTERVAL_SECONDS):
            with self._lock:
                if self._closed:
                    return
                active = self._state["phase"] in _ACTIVE_PHASES
            if active:
                self._advance()

    def _start_monitor_locked(self, request_id: str) -> None:
        if self._monitor is not None and self._monitor.is_alive():
            return
        self._monitor_stop.clear()
        self._monitor = threading.Thread(
            target=self._monitor_loop,
            daemon=True,
            name=f"parello-model-preparation-{request_id[:8]}",
        )
        self._monitor.start()

    def _advance(self) -> None:
        with self._lock:
            worker = self._worker
            request_id = self._state.get("request_id")
            if worker is None or self._state["phase"] not in _ACTIVE_PHASES or self._closed:
                return

        try:
            with self._read_lock:
                event = worker.read_event()
            alive = worker.is_alive()
            if not alive:
                worker.join(0)
        except Exception as exc:
            event = {
                "request_id": request_id,
                "phase": "failed",
                "error": f"Preparation worker failed: {exc}",
            }
            alive = False

        now = self._clock()
        if (
            event is not None
            and event.get("request_id") == request_id
            and event.get("phase") == "ready"
        ):
            with self._lock:
                backend = self._state.get("backend")
                self._ready_model = self._state.get("model")
            if isinstance(backend, str):
                try:
                    if not self._model_ready(backend):
                        event = {
                            **event,
                            "phase": "failed",
                            "error": _NOT_USABLE,
                        }
                except Exception:
                    event = {
                        **event,
                        "phase": "failed",
                        "error": _NOT_USABLE,
                    }

        timeout_error: str | None = None
        with self._lock:
            if self._worker is not worker or self._state.get("request_id") != request_id:
                return
            if self._state["phase"] == "cancelling":
                return
            if event is not None and event.get("request_id") == request_id:
                self._apply_event_locked(event, now)
            if self._state["phase"] not in _ACTIVE_PHASES:
                if not alive:
                    self._worker = None
                return
            if not alive:
                self._worker = None
                self._set_failed_locked("The download stopped unexpectedly. Try again.")
                self._persist_locked()
                return
            timeout_error = self._timeout_error_locked(now)
            if timeout_error is not None:
                self._state.update(status="downloading", phase="cancelling", error=None)
                self._phase_started_at = now
                self._persist_locked()

        if timeout_error is not None:
            stopped = self._stop_worker(worker)
            with self._lock:
                if self._worker is not worker or self._state.get("request_id") != request_id:
                    return
                if stopped:
                    self._worker = None
                log.warning("The speech model download failed: %s", timeout_error)
                self._set_failed_locked(DOWNLOAD_STOPPED)
                self._persist_locked()

    def _apply_event_locked(self, event: dict, now: float) -> None:
        incoming = event.get("phase")
        if incoming in {"starting", "metadata"}:
            phase = "connecting"
        elif incoming in {"downloading", "checking", "ready", "failed"}:
            phase = incoming
        else:
            return

        stage = event.get("stage") if phase == "connecting" else None
        if phase != self._state["phase"] or (
            phase == "connecting" and stage != self._worker_stage
        ):
            self._phase_started_at = now
            if phase == "downloading":
                self._last_progress_at = now
                self._last_progress_bytes = None
                self._last_progress_sample_at = None
        self._worker_stage = stage

        revision = event.get("revision")
        if isinstance(revision, str) and _REVISION.fullmatch(revision):
            self._state["revision"] = revision.lower()

        if phase == "downloading":
            downloaded = event.get("bytes_downloaded")
            total = event.get("bytes_total")
            if isinstance(downloaded, bool) or not isinstance(downloaded, int) or downloaded < 0:
                downloaded = None
            if isinstance(total, bool) or not isinstance(total, int) or total <= 0:
                total = None
            if downloaded is None or total is None:
                self._state.update(downloaded_bytes=None, total_bytes=None, bytes_per_sec=None)
                self._last_progress_bytes = None
                self._last_progress_sample_at = None
            else:
                previous = self._last_progress_bytes
                previous_at = self._last_progress_sample_at
                rate = None
                if previous is not None and previous_at is not None and downloaded > previous:
                    elapsed = now - previous_at
                    if elapsed > 0:
                        rate = (downloaded - previous) / elapsed
                    self._last_progress_at = now
                elif previous is None:
                    self._last_progress_at = now
                self._last_progress_bytes = downloaded
                self._last_progress_sample_at = now
                self._state.update(
                    downloaded_bytes=downloaded,
                    total_bytes=total,
                    bytes_per_sec=rate,
                )
            self._state.update(status="downloading", phase=phase, error=None)
        elif phase in {"connecting", "checking"}:
            self._state.update(status="downloading", phase=phase, error=None)
        elif phase == "ready":
            self._state.update(
                status="ready", phase="ready", error=None,
                downloaded_bytes=None, total_bytes=None, bytes_per_sec=None,
            )
        else:
            reason = event.get("error")
            if reason != _NOT_USABLE:
                log.warning("The speech model download failed: %s", self._safe_error(reason))
                reason = plain_download_error(reason)
            self._set_failed_locked(reason)
        self._persist_locked()

    def _timeout_error_locked(self, now: float) -> str | None:
        started = self._started_at
        phase_started = self._phase_started_at
        if started is None or phase_started is None:
            return None
        if now - started >= _OPERATION_TIMEOUT_SECONDS:
            return "Model preparation exceeded its 12-hour limit."
        phase = self._state["phase"]
        if phase == "connecting" and now - phase_started >= _METADATA_TIMEOUT_SECONDS:
            return "Model metadata did not respond within 30 seconds."
        if (
            phase == "downloading"
            and self._state["downloaded_bytes"] is not None
            and self._last_progress_at is not None
            and now - self._last_progress_at >= _NO_PROGRESS_SECONDS
        ):
            return "Model preparation made no byte progress for 60 seconds. Check your connection and retry."
        return None

    def _set_failed_locked(self, message: str) -> None:
        self._state.update(
            status="failed",
            phase="failed",
            error=message,
            bytes_per_sec=None,
        )

    def _load_state(self) -> dict[str, object]:
        if self._state_file is None or not self._state_file.is_file():
            return self._new_state()
        try:
            raw = json.loads(self._state_file.read_text(encoding="utf-8"))
            if not isinstance(raw, dict) or raw.get("version") != 1:
                raise ValueError("unsupported model preparation state")
            backend = raw.get("backend")
            model = raw.get("model")
            request_id = raw.get("request_id")
            role = raw.get("role")
            phase = raw.get("phase")
            if (
                backend not in MODEL_IDS
                or not (model == MODEL_IDS[backend] or catalog.valid_repo_id(model))
                or not isinstance(request_id, str)
                or str(uuid.UUID(request_id)) != request_id
                or role not in _ROLES
                or phase not in _VALID_PHASES
            ):
                raise ValueError("invalid model preparation state")
            revision = raw.get("revision")
            if not isinstance(revision, str) or not _REVISION.fullmatch(revision):
                revision = None
            error = raw.get("error")
            error = self._safe_error(error) if isinstance(error, str) else None
            status = "ready" if phase == "ready" else "failed" if phase == "failed" else "idle"
            return self._new_state(
                status=status,
                backend=backend,
                model=model,
                error=error,
                request_id=request_id,
                role=role,
                revision=revision,
                phase=phase,
            )
        except (OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError) as exc:
            log.warning("Ignoring invalid model preparation state: %s", self._safe_error(str(exc)))
            return self._new_state()

    def _persist_locked(self) -> None:
        if self._state_file is None:
            return
        payload = self._serialize_persistent_state(self._state)
        if payload == self._persisted_payload:
            return
        destination = self._state_file
        temporary: Path | None = None
        try:
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=destination.parent,
                prefix=f".{destination.name}.", suffix=".tmp", delete=False,
            ) as stream:
                temporary = Path(stream.name)
                os.fchmod(stream.fileno(), 0o600)
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, destination)
            self._persisted_payload = payload
        except OSError as exc:
            log.warning("Could not persist model preparation state: %s", self._safe_error(str(exc)))
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    @staticmethod
    def _serialize_persistent_state(state: dict[str, object]) -> str:
        payload = {
            "version": 1,
            "request_id": state.get("request_id"),
            "role": state.get("role"),
            "backend": state.get("backend"),
            "model": state.get("model"),
            "revision": state.get("revision"),
            "phase": state.get("phase"),
            "error": state.get("error"),
        }
        return json.dumps(payload, sort_keys=True, separators=(",", ":"))

    @staticmethod
    def _new_state(
        *,
        status: str = "idle",
        backend: str | None = None,
        model: str | None = None,
        error: str | None = None,
        request_id: str | None = None,
        role: str = "dictation",
        revision: str | None = None,
        phase: str = "idle",
    ) -> dict[str, object]:
        return {
            "status": status,
            "backend": backend,
            "model": model,
            "error": error,
            "request_id": request_id,
            "role": role,
            "revision": revision,
            "phase": phase,
            "downloaded_bytes": None,
            "total_bytes": None,
            "bytes_per_sec": None,
        }

    @staticmethod
    def _safe_error(value: object) -> str:
        message = str(value or "Parello could not prepare this local speech model. Retry.")
        message = message.replace("\x00", "")
        message = re.sub(r"https?://\S+", "the model service", message)
        message = re.sub(
            r"(?<!\w)(?:[A-Za-z]:\\|/(?:Users|private|tmp|var|home|root)/)\S+",
            "<local path>",
            message,
        )
        home = str(Path.home())
        if home:
            message = message.replace(home, "~")
        return message[:500]

    def _is_model_ready(self, backend: str) -> bool:
        if backend not in MODEL_IDS:
            return False
        profile = next(
            (item for item in profile_capabilities() if item["backend"] == backend),
            None,
        )
        if not profile or not profile["available"]:
            return False
        try:
            model = setup_model(backend, self._ready_model)
            manifest = load_manifest(manifest_path(self._manifest_dir, model), model)
            snapshot = _snapshot_for_revision(
                str(models.hub_cache_dir()), model.repo_id, manifest["revision"],
                local_files_only=True,
            )
        except Exception:
            return False
        return _has_complete_weights(snapshot, backend, model.repo_id)

    @staticmethod
    def _stop_worker(
        worker: PreparationWorker,
        *,
        deadline: float | None = None,
    ) -> bool:
        stop_deadline = deadline or (time.monotonic() + _STOP_BUDGET_SECONDS)
        try:
            worker.terminate()
            worker.join(min(_SHORT_JOIN_SECONDS, max(0.0, stop_deadline - time.monotonic())))
            if worker.is_alive():
                worker.kill()
                worker.join(max(0.0, stop_deadline - time.monotonic()))
            return not worker.is_alive()
        except Exception:
            log.exception("Could not stop the owned model preparation worker")
            return False

    @staticmethod
    def _remove_unfinished(spec: PreparationSpec) -> None:
        """After Cancel: delete what is unfinished of this model, so that the next download starts fresh.

        The cache is shared with other apps: complete files and other models stay.
        """
        repo = Path(spec.cache_dir) / f"models--{spec.model.repo_id.replace('/', '--')}"
        required = spec.model.required
        try:
            # A link to config.json alone would look like a complete model (models.is_cached).
            links = [link for name in required for link in (repo / "snapshots").glob(f"*/{name}")
                     if not all((link.parent / other).is_file() for other in required)]
            for path in [*(repo / "blobs").glob("*.incomplete"), *links]:
                path.unlink(missing_ok=True)
        except OSError:
            log.warning("The cancelled download could not be removed.", exc_info=True)
