"""Own one bounded local dictation session from preparation through result."""

from __future__ import annotations

import json
import logging
import queue
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from ..core import catalog
from ..core.inference import BusyError, InferenceCoordinator, Lease
from . import cleanup as cleanup_module
from . import protocol
from .expansions import expand_exact_utterance
from .stt import ResidentSTT

log = logging.getLogger(__name__)
SPEECH_NOT_LOADED = "The speech model could not be loaded. Try again. If it keeps happening, quit Parello and open it again."

_STOP = object()
_INTERRUPTED_WARNING = "Cleanup was interrupted. Your original text is safe."


class _BackgroundCleanup:
    """At most one history-only cleanup runs; a newer one or a new dictation cancels it.

    Process-wide because each WebSocket connection owns its own service, yet a
    new dictation on any connection must stop the previous cleanup.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cancel: Optional[threading.Event] = None
        self._thread: Optional[threading.Thread] = None

    def cancel(self) -> None:
        with self._lock:
            if self._cancel is not None:
                self._cancel.set()

    def start(self, work: Callable[[threading.Event], None]) -> None:
        with self._lock:
            if self._cancel is not None:
                self._cancel.set()
            previous, cancel = self._thread, threading.Event()

            def run() -> None:
                if previous is not None:
                    previous.join()  # one cleanup at a time
                try:
                    work(cancel)
                except Exception:
                    log.warning("Background dictation cleanup failed", exc_info=True)

            self._cancel = cancel
            self._thread = threading.Thread(target=run, daemon=True, name="dictation-cleanup")
            self._thread.start()


_BACKGROUND = _BackgroundCleanup()
_ALLOWED_PROFILE_FIELDS = frozenset({
    "language", "preference", "cleanup", "transform", "preserve_numbers", "local_model", "practice",
    "polished",
})
_MAX_PROFILE_BYTES = 8 * 1024
_MAX_LANGUAGE_CHARS = 64
_PARTIAL_INTERVAL_S = 0.25


@dataclass
class _Session:
    session_id: str
    profile: dict[str, Any]
    generation: int
    started_at: float
    state: str = "idle"
    event_sequence: int = 0
    audio_sequences: protocol.SequenceTracker = field(default_factory=protocol.SequenceTracker)
    audio_budget: protocol.AudioBudget = field(default_factory=protocol.AudioBudget)
    audio_queue: queue.Queue = field(
        default_factory=lambda: queue.Queue(maxsize=protocol.MAX_QUEUED_SAMPLES + 1)
    )
    worker_ready: threading.Event = field(default_factory=threading.Event)
    preparation_result: Optional[dict[str, Any]] = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    worker: Optional[threading.Thread] = None
    lease: Optional[Lease] = None
    preparing: bool = True
    stt_started: bool = False
    finalizing: bool = False
    cancelled: bool = False
    failed: bool = False
    result_emitted: bool = False
    last_partial_at: float = float("-inf")
    transcribing_started_at: Optional[float] = None


class DictationService:
    """A per-connection session coordinator with injected local dependencies."""

    def __init__(
        self,
        *,
        stt: Optional[Any] = None,
        cleanup: Optional[Callable[..., Any]] = None,
        coordinator: Optional[Any] = None,
        dictionary: Optional[Any] = None,
        snippets: Optional[Any] = None,
        history_sink: Optional[Callable[[dict[str, Any]], Optional[str]]] = None,
        history_update: Optional[Callable[..., Any]] = None,
        clock: Callable[[], float] = time.monotonic,
        emit: Optional[Callable[[dict[str, Any]], Any]] = None,
        warm_cleanup: Optional[Callable[[str], Any]] = None,
    ) -> None:
        self.stt = stt or ResidentSTT()
        self.cleanup = cleanup or cleanup_module.cleanup_text
        # Without an injected cleanup there is a real model to warm; tests inject neither.
        self.warm_cleanup = warm_cleanup or (None if cleanup else cleanup_module.warm_model)
        self.coordinator = coordinator or InferenceCoordinator()
        self.dictionary = dictionary
        self.snippets = snippets
        self.history_sink = history_sink
        self.history_update = history_update
        self.clock = clock
        self.emit = emit
        self._lock = threading.RLock()
        self._active: Optional[_Session] = None
        self._generation = 0

    def start(self, session_id: str, profile: dict) -> dict:
        """Prepare a cached local profile; capture is allowed only after ready."""
        self.reserve_start(session_id, profile)
        return self.prepare(session_id)

    def reserve_start(self, session_id: str, profile: dict, speech_model: dict | None = None) -> dict:
        """Synchronously claim the connection before model loading goes async.

        `speech_model` ({backend, model}) comes from the saved Settings choice, never
        from the client profile, which may not select engines."""
        normalized_id = self._session_id(session_id)
        normalized_profile = {**self.validate_profile(profile), **(speech_model or {})}
        _BACKGROUND.cancel()
        with self._lock:
            if self._active is not None:
                raise protocol.DictationProtocolError(
                    "session_active", "This connection already owns an active dictation session"
                )
            self._generation += 1
            session = _Session(
                session_id=normalized_id,
                profile=normalized_profile,
                generation=self._generation,
                started_at=self.clock(),
            )
            self._active = session
            self._transition(session, "loading", "loading", {"model_status": "loading"})
        if normalized_profile.get("polished") and self.warm_cleanup is not None:
            # Load the cleanup model while the user speaks, not after.
            threading.Thread(target=self.warm_cleanup, args=(normalized_profile.get("local_model"),),
                             daemon=True, name="cleanup-warm").start()
        return {"status": "loading"}

    def prepare(self, session_id: str) -> dict:
        """Load and begin STT on the session's dedicated model thread."""
        session = self._find(session_id)
        if session is None:
            return {"status": "cancelled"}
        with self._lock:
            if session.cancelled or session.failed or self._active is not session:
                session.preparing = False
                self._release(session)
                return {"status": "cancelled"}

        try:
            lease = self.coordinator.try_acquire("dictation")
        except BusyError as exc:
            return self._preparation_failed(session, "inference_busy", str(exc))
        except Exception:
            log.warning("Could not reserve local inference", exc_info=True)
            return self._preparation_failed(
                session, "inference_unavailable", "Dictation could not start. Try again in a moment."
            )

        with self._lock:
            if self._active is not session or session.cancelled or session.failed:
                session.preparing = False
                session.preparation_result = {"status": "cancelled"}
                cancelled = True
            else:
                session.lease = lease
                session.worker = threading.Thread(
                    target=self._run_session,
                    args=(session,),
                    daemon=True,
                    name=f"dictation-{session.session_id[:8]}",
                )
                try:
                    session.worker.start()
                except Exception:
                    log.warning("Could not start the dictation worker", exc_info=True)
                    session.worker = None
                    session.preparing = False
                    cancelled = False
                    start_failed = True
                else:
                    cancelled = False
                    start_failed = False

        if cancelled:
            lease.release()
            self._release(session)
            return {"status": "cancelled"}
        if start_failed:
            return self._preparation_failed(
                session, "start_failed", "Dictation could not start. Try again."
            )
        session.worker_ready.wait()
        return session.preparation_result or {"status": "failed"}

    def _preparation_failed(
        self, session: _Session, code: str, message: str, *, status: str = "failed"
    ) -> dict:
        with self._lock:
            if session.cancelled or self._active is not session:
                session.preparing = False
                cancelled = True
                already_failed = False
            elif session.failed:
                session.preparing = False
                cancelled = False
                already_failed = True
            else:
                session.preparing = False
                cancelled = False
                already_failed = False
        if cancelled:
            result = {"status": "cancelled"}
            self._release(session)
        elif already_failed:
            # A transport error may already have emitted the terminal event
            # while model loading was in progress. Once loading returns, no
            # worker will own the lease, so release it here without emitting
            # a duplicate error.
            result = {"status": "failed"}
            self._release(session)
        else:
            self._fail(session, code, message)
            result = {"status": status}
        with self._lock:
            session.preparation_result = result
            session.worker_ready.set()
        return result

    def feed(self, frame: bytes) -> None:
        """Validate and enqueue one binary protocol frame without dropping PCM."""
        try:
            audio = protocol.AudioFrame.decode(frame)
        except protocol.DictationProtocolError as exc:
            session = self._current()
            if session is not None:
                self._fail(session, exc.code, str(exc))
            raise

        session = self._current()
        if session is None:
            raise protocol.DictationProtocolError("no_active_session", "No dictation session is active")
        if str(audio.session_id) != session.session_id:
            error = protocol.DictationProtocolError(
                "session_mismatch", "Audio frame does not belong to this connection's session"
            )
            self._fail(session, error.code, str(error))
            raise error

        stop_at_limit = False
        failure: Optional[protocol.DictationProtocolError] = None
        with self._lock:
            if self._active is not session or session.cancelled or session.failed:
                raise protocol.DictationProtocolError("session_ended", "Dictation session has ended")
            if session.state not in {"ready", "capturing"}:
                failure = protocol.DictationProtocolError(
                    "audio_not_ready", "Audio is accepted only after the model is ready"
                )
            else:
                try:
                    session.audio_sequences.accept(audio.session_id, audio.sequence)
                    session.audio_budget.accept(len(audio.samples))
                except protocol.DictationProtocolError as exc:
                    if exc.code == "session_audio_limit":
                        stop_at_limit = True
                    else:
                        failure = exc
                else:
                    if session.state == "ready":
                        session.state = protocol.next_state(session.state, "audio")
                    session.audio_queue.put_nowait(audio.samples)
                    if session.audio_budget.accepted_samples >= protocol.MAX_SESSION_SAMPLES:
                        stop_at_limit = True

        if failure is not None:
            self._fail(session, failure.code, str(failure))
            raise failure
        if stop_at_limit:
            # Finalize the accepted prefix explicitly; the over-limit frame is
            # never queued or silently included in the transcript.
            self.stop(session.session_id)

    def stop(self, session_id: str) -> None:
        """Drain all accepted PCM, transcribe once and optionally clean locally."""
        session = self._find(session_id)
        if session is None:
            return
        cancel_before_capture = False
        worker = None
        with self._lock:
            if (session.cancelled or session.failed or session.result_emitted
                    or session.finalizing or self._active is not session):
                return
            if session.state == "ready" and session.audio_budget.accepted_samples == 0:
                session.cancelled = True
                session.cancel_event.set()
                session.state = protocol.next_state(session.state, "cancel")
                try:
                    self._emit(session, "cancelled", {})
                except Exception:
                    log.warning("Could not deliver empty dictation cancellation")
                self._discard_audio(session)
                worker = session.worker
                cancel_before_capture = True
            elif session.state != "capturing":
                error = protocol.DictationProtocolError(
                    "invalid_transition", "A dictation session can stop only after capture begins"
                )
            else:
                error = None
                session.finalizing = True
                session.transcribing_started_at = self.clock()
                session.state = protocol.next_state(session.state, "stop")
                self._emit(session, "transcribing", {
                    "accepted_samples": session.audio_budget.accepted_samples,
                })

        if cancel_before_capture:
            if worker is not None and worker is not threading.current_thread():
                worker.join()
            elif worker is threading.current_thread() and session.stt_started:
                self._safe_stt_cancel(session)
            self._release(session)
            return

        if error is not None:
            self._fail(session, error.code, str(error))
            return

        session.audio_queue.put(_STOP)
        worker = session.worker
        if worker is not None and worker is not threading.current_thread():
            worker.join()

    def _finish_session(self, session: _Session) -> None:
        """Finish and publish the result on the STT stream's owning thread."""
        background: Optional[Callable[[threading.Event], None]] = None
        try:
            if session.cancel_event.is_set():
                if session.stt_started:
                    self._safe_stt_cancel(session)
                return

            recognition = self.stt.finish(session.session_id)
            if session.cancel_event.is_set():
                return
            raw_text = recognition.get("raw_text", "") if isinstance(recognition, dict) else ""
            if not isinstance(raw_text, str):
                raw_text = ""
            raw_text = raw_text.strip()
            if not raw_text:
                self._fail(
                    session,
                    "no_speech",
                    "No speech was recognized. Check the selected microphone and try again.",
                )
                return
            language = recognition.get("language") if isinstance(recognition, dict) else None
            language = language if isinstance(language, str) and language.strip() else None
            backend = recognition.get("backend") if isinstance(recognition, dict) else None
            model_id = recognition.get("model") if isinstance(recognition, dict) else None
            duration_s = recognition.get("duration_s") if isinstance(recognition, dict) else None
            if not isinstance(duration_s, (int, float)) or duration_s < 0:
                duration_s = session.audio_budget.accepted_samples / protocol.SAMPLE_RATE

            transcribing_started = session.transcribing_started_at
            transcription_ms = self._elapsed_ms(
                self.clock() if transcribing_started is None else transcribing_started
            )
            cleanup_ms: Optional[int] = None
            cleanup_status = "skipped"
            cleanup_warning: Optional[str] = None
            cleanup_model: Optional[str] = None
            snippet_text = (
                expand_exact_utterance(raw_text, self.snippets.list())
                if raw_text and self.snippets is not None else None
            )
            snippet_matched = snippet_text is not None
            final_text = snippet_text if snippet_matched else raw_text
            transform = session.profile["transform"]
            # Setup practice promises "nothing is pasted or saved": no polishing, no history.
            practice = bool(session.profile.get("practice"))
            should_clean = bool(session.profile["cleanup"] or transform) and not practice
            # The built-in Minimal cleanup (no Transform, or the Minimal prompt, which the
            # route flags with preserve_numbers) runs after insertion; any other chosen
            # Transform still cleans before insertion.
            polished = bool(session.profile.get("polished")) and not transform
            defer_cleanup = (
                should_clean and not snippet_matched and not polished
                and (transform is None or session.profile["preserve_numbers"])
                and self.history_sink is not None and self.history_update is not None
            )
            if defer_cleanup:
                cleanup_status = "pending"

            if (raw_text and should_clean and not defer_cleanup and not snippet_matched
                    and not session.cancel_event.is_set()):
                with self._lock:
                    if self._active is session and not session.cancelled:
                        self._transition(session, "cleaning", "cleaning", {})
                cleanup_started = self.clock()
                try:
                    cleaned = self.cleanup(
                        raw_text,
                        language or session.profile["language"],
                        transform,
                        model=session.profile["local_model"],
                        cancelled=session.cancel_event,
                        **({"preserve_numbers": True} if session.profile["preserve_numbers"] else {}),
                        **({"mode": "polished"} if polished else {}),
                    )
                except Exception:
                    cleaned = None
                    cleanup_status = "failed"
                    cleanup_warning = "Local cleanup failed; original text kept."
                cleanup_ms = self._elapsed_ms(cleanup_started)
                if session.cancel_event.is_set() or getattr(cleaned, "cancelled", False):
                    return
                if cleaned is not None:
                    cleanup_model = getattr(cleaned, "model", None)
                    cleanup_warning = getattr(cleaned, "warning", None)
                    cleanup_status = "completed" if getattr(cleaned, "applied", False) else (
                        "failed" if cleanup_warning else "skipped"
                    )
                    if cleanup_status == "completed" and isinstance(getattr(cleaned, "text", None), str):
                        final_text = cleaned.text

            if (final_text and not snippet_matched and self.dictionary is not None
                    and not session.cancel_event.is_set()):
                final_text = self.dictionary.expand_text(final_text)

            if session.cancel_event.is_set():
                return
            total_ms = self._elapsed_ms(session.started_at)
            language_status = (
                "unknown" if not language else
                "detected" if session.profile["language"].casefold() in {"auto", "", "detect"} else
                "explicit"
            )
            payload = {
                "raw_text": raw_text,
                "final_text": final_text,
                "model_id": model_id or "",
                "language": {"status": language_status, "code": language},
                "timing_ms": {
                    "transcription": transcription_ms,
                    "cleanup": cleanup_ms,
                    "total": total_ms,
                },
                "cleanup_status": cleanup_status,
            }
            if snippet_matched:
                payload["snippet_matched"] = True
            if cleanup_warning:
                payload["cleanup_warning"] = cleanup_warning

            record = {
                "session_id": session.session_id,
                "raw_text": raw_text,
                "final_text": final_text,
                "model_id": model_id,
                "backend": backend,
                "language": language,
                "duration_s": round(float(duration_s), 3),
                "timing_ms": payload["timing_ms"],
                "cleanup_status": cleanup_status,
                "cleanup_model": cleanup_model,
                "cleanup_warning": cleanup_warning,
                "cleanup_mode": "polished" if polished and should_clean and not snippet_matched else "minimal" if defer_cleanup else None,
            }

            with self._lock:
                if self._active is not session or session.cancelled:
                    return
                if practice:
                    payload["history_status"] = "disabled"
                elif self.history_sink is None:
                    payload["history_status"] = "unavailable"
                    payload["history_warning"] = "Dictation history is unavailable; this result was not saved."
                else:
                    try:
                        history_id = self.history_sink(record)
                        if isinstance(history_id, str) and history_id:
                            payload["history_status"] = "saved"
                            payload["history_id"] = history_id
                        else:
                            payload["history_status"] = "disabled"
                    except Exception:
                        log.warning("Could not save local dictation history")
                        payload["history_status"] = "failed"
                        payload["history_warning"] = "Dictation completed, but local history could not be saved."
                job = None
                if defer_cleanup:
                    if payload.get("history_status") == "saved":
                        job = self._background_cleanup_job(
                            session, payload["history_id"], raw_text, language, final_text,
                        )
                    else:
                        payload["cleanup_status"] = "skipped"
                event = self._event(session, "result", payload)
                try:
                    protocol.encode_event(event)
                except protocol.DictationProtocolError:
                    self._fail_locked(session, "result_too_large", "This dictation is too long. Try a shorter one.")
                    return
                self._send(event)
                session.state = "inserting"
                session.result_emitted = True
                background = job
        except Exception:
            log.warning("Dictation could not be completed", exc_info=True)
            self._fail(session, "dictation_failed", "That dictation did not work. Try again.")
        finally:
            self._release(session)
        if background is not None:
            _BACKGROUND.start(background)  # after the lease is released

    def _background_cleanup_job(
        self, session: _Session, history_id: str, raw_text: str,
        language: Optional[str], inserted_text: str,
    ) -> Callable[[threading.Event], None]:
        profile = session.profile

        def work(cancel: threading.Event) -> None:
            started = self.clock()
            try:
                result = self.cleanup(
                    raw_text, language or profile["language"], profile["transform"],
                    model=profile["local_model"], cancelled=cancel,
                    **({"preserve_numbers": True} if profile["preserve_numbers"] else {}),
                )
            except Exception:
                result = None
            if cancel.is_set() or getattr(result, "cancelled", False):
                fields = {
                    "final_text": inserted_text, "cleanup_status": "skipped",
                    "cleanup_model": None, "cleanup_warning": _INTERRUPTED_WARNING,
                }
            else:
                fields = cleanup_module.outcome(result, raw_text, profile["local_model"])
                if self.dictionary is not None:
                    fields["final_text"] = self.dictionary.expand_text(fields["final_text"])
            fields["cleanup_ms"] = self._elapsed_ms(started)
            self.history_update(history_id, **fields)

        return work

    def cancel(self, session_id: str) -> None:
        """Invalidate the generation and discard audio without creating a result."""
        session = self._find(session_id)
        if session is None:
            return
        with self._lock:
            if session.cancelled or session.failed or session.result_emitted:
                return
            session.cancelled = True
            session.cancel_event.set()
            if session.state not in protocol.TERMINAL_STATES:
                session.state = protocol.next_state(session.state, "cancel")
                try:
                    self._emit(session, "cancelled", {})
                except Exception:
                    log.warning("Could not deliver local dictation cancellation")
            self._discard_audio(session)
            preparing = session.preparing
            finalizing = session.finalizing
            worker = session.worker

        if preparing or finalizing:
            return
        if worker is not None and worker is not threading.current_thread():
            worker.join()
        elif worker is threading.current_thread() and session.stt_started:
            self._safe_stt_cancel(session)
        self._release(session)

    def fail(self, session_id: str, code: str, message: str) -> None:
        """Terminate the active session after a rejected transport control."""
        session = self._find(session_id)
        if session is not None:
            self._fail(session, code, message)

    def _run_session(self, session: _Session) -> None:
        try:
            stt_profile = dict(session.profile)
            if self.dictionary is not None:
                hint = self.dictionary.prompt_hint()
                if hint:
                    stt_profile["initial_prompt"] = hint
            prepared = self.stt.prepare(stt_profile)
        except Exception:
            log.warning("Could not load the speech model", exc_info=True)
            self._preparation_failed(
                session, "model_failed", SPEECH_NOT_LOADED
            )
            return

        status = prepared.get("status") if isinstance(prepared, dict) else "failed"
        if status != "ready":
            status = status if status in {"missing", "unsupported", "failed"} else "failed"
            messages = {
                "missing": catalog.SPEECH_MODEL_NEEDED,
                "unsupported": f"{catalog.LANGUAGE_UNSUPPORTED} Choose another one on the Dictation page.",
                "failed": SPEECH_NOT_LOADED,
            }
            log.warning("Speech model is %s: %s", status, prepared.get("error") if isinstance(prepared, dict) else None)
            self._preparation_failed(session, f"model_{status}", messages[status], status=status)
            return

        with self._lock:
            cancelled = self._active is not session or session.cancelled or session.failed
        if cancelled:
            self._preparation_failed(
                session, "cancelled", "Dictation was cancelled before capture started.", status="cancelled"
            )
            return

        try:
            self.stt.begin(session.session_id)
        except Exception:
            log.warning("Could not load the speech model", exc_info=True)
            self._preparation_failed(
                session, "model_failed", SPEECH_NOT_LOADED
            )
            return

        with self._lock:
            session.stt_started = True
            if self._active is not session or session.cancelled or session.failed:
                session.preparing = False
                session.preparation_result = {"status": "cancelled"}
                cancelled = True
                preparation_failed = False
            else:
                ready = {
                    "model_status": "ready",
                    "backend": prepared.get("backend"),
                    "model_id": prepared.get("model"),
                    "language": prepared.get("language"),
                    "partials": bool(prepared.get("partials")),
                    "sample_rate": protocol.SAMPLE_RATE,
                }
                try:
                    self._transition(session, "ready", "ready", ready)
                except Exception:
                    session.preparing = False
                    cancelled = False
                    preparation_failed = True
                else:
                    session.preparing = False
                    session.preparation_result = {"status": "ready", **ready}
                    cancelled = False
                    preparation_failed = False
                    session.worker_ready.set()
            if cancelled:
                session.worker_ready.set()

        if cancelled:
            self._safe_stt_cancel(session)
            self._release(session)
            return
        if preparation_failed:
            self._preparation_failed(
                session, "start_failed", "Dictation could not start. Try again."
            )
            return

        self._consume_audio(session)

    def _consume_audio(self, session: _Session) -> None:
        while True:
            item = session.audio_queue.get()
            if item is _STOP:
                if session.cancel_event.is_set():
                    if session.stt_started:
                        self._safe_stt_cancel(session)
                    self._release(session)
                    return
                self._finish_session(session)
                return
            samples = item
            try:
                if not session.cancel_event.is_set():
                    partial = self.stt.feed(session.session_id, samples)
                    if isinstance(partial, dict) and not session.cancel_event.is_set():
                        self._partial(session, partial)
            except Exception:
                log.warning("Speech recognition failed", exc_info=True)
                self._fail(session, "stt_failed", "Parello could not turn this into text. Try again.")
                return
            finally:
                with self._lock:
                    try:
                        session.audio_budget.release(len(samples))
                    except protocol.DictationProtocolError:
                        pass

    def _partial(self, session: _Session, value: dict[str, Any]) -> None:
        now = self.clock()
        with self._lock:
            if (self._active is not session or session.cancelled or session.failed
                    or session.state != "capturing" or now - session.last_partial_at < _PARTIAL_INTERVAL_S):
                return
            session.last_partial_at = now
            payload = {
                "finalized": str(value.get("finalized") or ""),
                "draft": str(value.get("draft") or ""),
                "elapsed": max(0.0, float(value.get("elapsed") or 0.0)),
            }
            self._transition(session, "partial", "partial", payload)

    def _fail(self, session: _Session, code: str, message: str) -> None:
        with self._lock:
            if self._active is not session or session.cancelled or session.failed or session.result_emitted:
                return
            self._fail_locked(session, code, message)
            preparing, finalizing, worker = session.preparing, session.finalizing, session.worker
        if preparing or finalizing:
            return
        if worker is not None and worker is not threading.current_thread():
            worker.join()
        elif worker is threading.current_thread() and session.stt_started:
            self._safe_stt_cancel(session)
        self._release(session)

    def _fail_locked(self, session: _Session, code: str, message: str) -> None:
        if session.state not in protocol.TERMINAL_STATES:
            session.failed = True
            session.cancel_event.set()
            try:
                session.state = protocol.next_state(session.state, "error")
            except protocol.DictationProtocolError:
                session.state = "failed"
            self._discard_audio(session)
            try:
                self._emit(session, "error", {"code": code, "message": message})
            except Exception:
                log.warning("Could not deliver local dictation error event")

    def _discard_audio(self, session: _Session) -> None:
        while True:
            try:
                item = session.audio_queue.get_nowait()
            except queue.Empty:
                break
            if item is not _STOP:
                try:
                    session.audio_budget.release(len(item))
                except protocol.DictationProtocolError:
                    pass
        try:
            session.audio_queue.put_nowait(_STOP)
        except queue.Full:
            pass

    def _safe_stt_cancel(self, session: _Session) -> None:
        try:
            self.stt.cancel(session.session_id)
        except Exception:
            pass

    def _release(self, session: _Session) -> None:
        with self._lock:
            if self._active is session:
                self._active = None
            lease, session.lease = session.lease, None
        if lease is not None:
            lease.release()

    def _current(self) -> Optional[_Session]:
        with self._lock:
            return self._active

    def _find(self, session_id: str) -> Optional[_Session]:
        try:
            normalized = self._session_id(session_id)
        except protocol.DictationProtocolError:
            return None
        with self._lock:
            session = self._active
            return session if session is not None and session.session_id == normalized else None

    def _transition(
        self, session: _Session, state_event: str, event_type: str, payload: dict[str, Any]
    ) -> None:
        session.state = protocol.next_state(session.state, state_event)
        self._emit(session, event_type, payload)

    def _emit(self, session: _Session, kind: str, payload: dict[str, Any]) -> None:
        self._send(self._event(session, kind, payload))

    def _event(self, session: _Session, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        event = {
            "version": protocol.PROTOCOL_VERSION,
            "session_id": session.session_id,
            "seq": session.event_sequence,
            "type": kind,
            "payload": payload,
        }
        session.event_sequence += 1
        return event

    def _send(self, event: dict[str, Any]) -> None:
        protocol.encode_event(event)
        if self.emit is not None:
            accepted = self.emit(event)
            if accepted is False and event["type"] != "partial":
                raise RuntimeError("dictation event transport is full")

    @staticmethod
    def _session_id(value: Any) -> str:
        if not isinstance(value, str):
            raise protocol.DictationProtocolError("invalid_session_id", "session_id must be a UUID string")
        try:
            parsed = uuid.UUID(value)
        except (ValueError, AttributeError) as exc:
            raise protocol.DictationProtocolError("invalid_session_id", "session_id must be a UUID string") from exc
        normalized = str(parsed)
        if value.lower() != normalized:
            raise protocol.DictationProtocolError("invalid_session_id", "session_id must use canonical UUID form")
        return normalized

    @staticmethod
    def validate_profile(value: Any) -> dict[str, Any]:
        if not isinstance(value, dict) or any(key not in _ALLOWED_PROFILE_FIELDS for key in value):
            raise protocol.DictationProtocolError("invalid_profile", "Dictation profile contains unsupported fields")
        try:
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError) as exc:
            raise protocol.DictationProtocolError("invalid_profile", "Dictation profile must be valid JSON") from exc
        if len(encoded) > _MAX_PROFILE_BYTES:
            raise protocol.DictationProtocolError("profile_too_large", "Dictation profile is too large")

        language = value.get("language", "auto")
        if not isinstance(language, str) or not language.strip() or len(language) > _MAX_LANGUAGE_CHARS:
            raise protocol.DictationProtocolError("invalid_language", "Dictation language is invalid")
        language = language.strip()
        preference = value.get("preference", "fast")
        if not isinstance(preference, str) or preference not in {"fast", "accurate"}:
            raise protocol.DictationProtocolError("invalid_preference", "Dictation preference must be fast or accurate")
        cleanup = value.get("cleanup", True)
        if not isinstance(cleanup, bool):
            raise protocol.DictationProtocolError("invalid_cleanup", "cleanup must be a boolean")
        transform = value.get("transform")
        if transform is not None and (not isinstance(transform, str) or len(transform) > cleanup_module.MAX_TRANSFORM_CHARS):
            raise protocol.DictationProtocolError("invalid_transform", "Transform must be a short text instruction")
        preserve_numbers = value.get("preserve_numbers", False)
        if not isinstance(preserve_numbers, bool):
            raise protocol.DictationProtocolError("invalid_profile", "preserve_numbers must be a boolean")
        local_model = value.get("local_model", cleanup_module.DEFAULT_CLEANUP_MODEL)
        if (not isinstance(local_model, str) or not local_model.strip()
                or len(local_model.strip()) > 200 or "://" in local_model):
            raise protocol.DictationProtocolError("invalid_profile", "Dictation cleanup model is invalid")
        practice = value.get("practice", False)
        if not isinstance(practice, bool):
            raise protocol.DictationProtocolError("invalid_profile", "practice must be a boolean")
        polished = value.get("polished", False)
        if not isinstance(polished, bool):
            raise protocol.DictationProtocolError("invalid_profile", "polished must be a boolean")
        return {
            "polished": polished,
            "practice": practice,
            "language": language,
            "preference": preference,
            "cleanup": cleanup,
            "transform": transform.strip() if isinstance(transform, str) and transform.strip() else None,
            "preserve_numbers": preserve_numbers,
            "local_model": local_model.strip(),
        }

    def _elapsed_ms(self, started_at: float) -> int:
        return max(0, round((self.clock() - started_at) * 1000))
