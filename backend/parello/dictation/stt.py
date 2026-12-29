"""Resident, cache-only speech recognition for desktop dictation.

Model weights outlive an utterance. Buffered audio does
not: each ``begin`` creates new per-session state and ``finish``/``cancel``
discards it. The class has no job-queue or cloud-provider dependency.
"""

from __future__ import annotations

import gc
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from functools import wraps
from typing import Any, Optional

from .protocol import MAX_SESSION_SAMPLES, SAMPLE_RATE
from ..core import asr, catalog, models
from ..core.diarization import release_speech_cache

log = logging.getLogger(__name__)

PARAKEET_MODEL = "mlx-community/parakeet-tdt-0.6b-v3"

# Routing never guesses that an unfamiliar or mixed-language choice is Parakeet-compatible.
PARAKEET_LANGUAGES = asr.PARAKEET_LANGUAGES
KNOWN_LANGUAGES = frozenset(entry["code"] for entry in asr.UI_LANGUAGES) | PARAKEET_LANGUAGES
MODEL_IDS = {"parakeet": PARAKEET_MODEL}
MAX_BUFFER_SAMPLES = MAX_SESSION_SAMPLES
SILENCE_PEAK = 1e-7
IDLE_UNLOAD_SECONDS = 300.0

def _routing_language(value: str) -> Optional[str]:
    original = (value or "").strip().replace("_", "-")
    raw = original.lower()
    if raw in {"", "auto", "detect", "detect automatically", "automatic", "mixed", "mixed language"}:
        return None
    if _is_language_pair(original):
        return None
    return asr.resolve_language(raw.split("-", 1)[0])


def configured_language_codes(value: str) -> tuple[str, ...]:
    """Individual languages for a saved single language, locale or explicit pair."""
    if _is_language_pair(value):
        return tuple(value.strip().lower().replace("_", "-").replace("+", "-").replace("/", "-").split("-"))
    code = _routing_language(value)
    return (code,) if code else ()


def _is_language_pair(value: str) -> bool:
    """Distinguish explicit language pairs from regional locale tags."""
    original = (value or "").strip().replace("_", "-")
    raw = original.lower()
    explicit_pair = "+" in original or "/" in original
    parts = raw.replace("+", "-").replace("/", "-").split("-")
    if len(parts) != 2 or not all(part in KNOWN_LANGUAGES for part in parts):
        return False
    if explicit_pair:
        return True

    # Hyphenated pairs are the legacy mixed-language syntax (en-de). Locale
    # tags use an uppercase region (en-CA); identical subtags such as de-DE
    # are also unambiguously regional even when case was lost.
    original_parts = original.split("-")
    regional = parts[0] == parts[1] or (
        len(original_parts) == 2 and len(original_parts[1]) == 2
        and original_parts[1].isalpha() and original_parts[1].isupper()
    )
    return not regional


def _is_mixed_or_automatic(value: str) -> bool:
    raw = (value or "").strip().lower().replace("_", "-")
    if raw in {"", "auto", "detect", "detect automatically", "automatic", "mixed", "mixed language"}:
        return True
    return _is_language_pair(value)


def _preference(value: str) -> str:
    value = (value or "fast").strip().lower()
    if value in {"fast", "speed", "low-latency", "low_latency"}:
        return "fast"
    if value in {"accurate", "accuracy", "quality"}:
        return "accurate"
    raise ValueError("preference must be 'fast' or 'accurate'")


def select_backend(language: str, available: set[str], preference: str) -> str:
    """Parakeet for auto/mixed and every Parakeet language; anything else is an explicit error."""
    _preference(preference)
    if "parakeet" not in available:
        log.warning("parakeet-mlx is not available.")
        raise RuntimeError(catalog.SPEECH_UNAVAILABLE)
    if not (_is_mixed_or_automatic(language) or _routing_language(language) in PARAKEET_LANGUAGES):
        raise RuntimeError(f"{catalog.LANGUAGE_UNSUPPORTED} Choose one of its 25 European languages.")
    return "parakeet"


def _available_backends() -> set[str]:
    return {"parakeet"} if asr.module_available("parakeet_mlx") else set()


def _required_files(backend: str, model_id: str | None = None) -> tuple[str, ...]:
    # parakeet-mlx reads the tokenizer labels from config.json; its loader
    # needs only these two files from the snapshot.
    return ("config.json", "model.safetensors")


def _has_complete_weights(path: Path, backend: str, model_id: str | None = None) -> bool:
    def nonempty(filename: str) -> bool:
        try:
            artifact = path / filename
            return artifact.is_file() and artifact.stat().st_size > 0
        except OSError:
            return False

    return all(nonempty(name) for name in _required_files(backend))


def _load_parakeet_model(path: str | Path):
    from parakeet_mlx import from_pretrained

    return from_pretrained(str(path))


def _transcribe_parakeet(model, samples) -> str:
    """Transcribe the whole utterance at once; streaming is far less accurate."""
    import mlx.core as mx
    from parakeet_mlx.audio import get_logmel

    mel = get_logmel(mx.array(samples), model.preprocessor_config)
    return model.generate(mel)[0].text


def profile_capabilities() -> list[dict[str, Any]]:
    """Return local-only preparation state for the speech model profile."""
    installed = _available_backends()
    model_id = MODEL_IDS["parakeet"]
    path = models.resolve_cached_path(
        model_id, required_files=_required_files("parakeet"),
    ) if installed else None
    return [{
        "backend": "parakeet",
        "model": model_id,
        "available": bool(installed),
        "cached": bool(path and _has_complete_weights(path, "parakeet")),
        "partials": False,
        "languages": sorted(PARAKEET_LANGUAGES),
    }]


@dataclass
class _Session:
    session_id: str
    language: Optional[str]
    backend: str
    model_id: str
    model_path: str
    started: float
    chunks: list[Any] = field(default_factory=list)
    sample_count: int = 0
    saw_audio: bool = False


def _on_model_thread(method):
    """Run ``method`` on the instance's single model thread.

    MLX 0.32 binds GPU streams and lazy arrays to the thread that created them;
    using them from another thread aborts the whole process ("There is no
    Stream(gpu, N) in current thread"). Each dictation session has its own
    worker thread and the idle timer has another, so every model-touching entry
    point is funnelled onto one long-lived thread instead.
    """
    @wraps(method)
    def wrapper(self, *args, **kwargs):
        if threading.current_thread() is self._model_thread:
            return method(self, *args, **kwargs)
        return self._model_executor.submit(method, self, *args, **kwargs).result()
    return wrapper


class ResidentSTT:
    """One resident local model with isolated, bounded utterance state."""

    def __init__(
        self,
        *,
        max_session_seconds: float = MAX_BUFFER_SAMPLES / SAMPLE_RATE,
        idle_unload_seconds: float = IDLE_UNLOAD_SECONDS,
    ) -> None:
        if max_session_seconds <= 0:
            raise ValueError("max_session_seconds must be positive")
        self.max_session_samples = min(MAX_BUFFER_SAMPLES, int(max_session_seconds * SAMPLE_RATE))
        self.idle_unload_seconds = max(0.0, float(idle_unload_seconds))
        self._lock = threading.RLock()
        self._model = None
        self._model_path: Optional[str] = None
        self._backend: Optional[str] = None
        self._model_id: Optional[str] = None
        self._language: Optional[str] = None
        self._profile_request: Optional[dict[str, Any]] = None
        self._session: Optional[_Session] = None
        self._idle_timer: Optional[threading.Timer] = None
        self._model_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="dictation-model")
        self._model_thread = self._model_executor.submit(threading.current_thread).result()

    @_on_model_thread
    def prepare(self, profile: dict) -> dict:
        """Load an already-cached model; never download during dictation."""
        if not isinstance(profile, dict):
            raise TypeError("profile must be a dictionary")
        with self._lock:
            self._cancel_current_session()
            self._cancel_idle_timer()
            request = dict(profile)
            language_value = str(request.get("language") or "auto")
            preference = _preference(str(request.get("preference") or "fast"))
            try:
                chosen = request.get("backend")
                if chosen:  # an explicit model choice never silently falls back to another engine
                    if chosen not in _available_backends():
                        log.warning("The %s speech runtime is not installed.", chosen)
                        raise RuntimeError(catalog.SPEECH_UNAVAILABLE)
                    backend = chosen
                else:
                    backend = select_backend(language_value, _available_backends(), preference)
            except (RuntimeError, ValueError) as exc:
                self._drop_model()
                self._profile_request = request
                return {"status": "unsupported", "backend": None, "model": None,
                        "partials": False, "error": str(exc)}

            model_id = str(request.get("model") or MODEL_IDS[backend])
            try:
                required = _required_files(backend, model_id)
            except ValueError as exc:
                self._drop_model()
                self._profile_request = request
                return {"status": "unsupported", "backend": None, "model": None,
                        "partials": False, "error": str(exc)}
            path = models.resolve_cached_path(model_id, required_files=required)
            if path is None or not _has_complete_weights(path, backend, model_id):
                log.warning("Speech model %s is missing.", model_id)
                self._drop_model()
                self._profile_request = request
                self._backend, self._model_id = backend, model_id
                self._language = None if _is_mixed_or_automatic(language_value) else _routing_language(language_value)
                return {
                    "status": "missing", "backend": backend, "model": model_id,
                    "partials": False,
                    "error": catalog.SPEECH_MODEL_NEEDED,
                }

            resolved_path = str(path)
            same_resident_model = (
                self._model is not None and self._backend == backend
                and self._model_id == model_id and self._model_path == resolved_path
            )
            if same_resident_model:
                model = self._model
            else:
                self._drop_model()
                try:
                    model = _load_parakeet_model(path)
                except Exception as exc:
                    self._profile_request = request
                    self._backend, self._model_id = backend, model_id
                    return {"status": "failed", "backend": backend, "model": model_id,
                            "partials": False, "error": str(exc) or exc.__class__.__name__}

            self._profile_request = request
            self._backend, self._model_id = backend, model_id
            self._model_path, self._model = resolved_path, model
            self._language = None if _is_mixed_or_automatic(language_value) else _routing_language(language_value)
            self._schedule_idle_unload()
            return {
                "status": "ready", "backend": backend, "model": model_id,
                "language": self._language, "partials": False, "error": None,
            }

    @_on_model_thread
    def begin(self, session_id: str) -> None:
        with self._lock:
            if not isinstance(session_id, str) or not session_id:
                raise ValueError("session id must be a non-empty string")
            if self._session is not None:
                raise RuntimeError("another dictation session is already active")
            if self._model is None:
                if self._profile_request is None:
                    raise RuntimeError("prepare an available local model before dictation")
                status = self.prepare(self._profile_request)
                if status["status"] != "ready":
                    raise RuntimeError(status.get("error") or "prepare a local model before dictation")
            assert self._backend and self._model_id and self._model_path
            self._cancel_idle_timer()
            session = _Session(
                session_id=session_id,
                language=self._language,
                backend=self._backend,
                model_id=self._model_id,
                model_path=self._model_path,
                started=time.monotonic(),
            )
            self._session = session

    @_on_model_thread
    def feed(self, session_id: str, pcm) -> Optional[dict]:
        import numpy as np

        with self._lock:
            session = self._require_session(session_id)
            samples = np.asarray(pcm, dtype=np.float32)
            if samples.ndim != 1:
                raise ValueError("dictation audio must be mono float32 PCM")
            if not np.isfinite(samples).all():
                raise ValueError("dictation audio contains a non-finite sample")
            if samples.size > SAMPLE_RATE:
                self._abort_session(session)
                self._schedule_idle_unload()
                raise ValueError("dictation audio frames are limited to one second")
            if session.sample_count + samples.size > self.max_session_samples:
                self._abort_session(session)
                self._schedule_idle_unload()
                raise ValueError("dictation audio exceeded the maximum session duration")
            if samples.size == 0:
                return None

            samples = samples.copy()
            session.sample_count += samples.size
            self._cancel_idle_timer()
            if float(np.max(np.abs(samples), initial=0.0)) <= SILENCE_PEAK:
                return None
            session.saw_audio = True
            session.chunks.append(samples)
            return None

    @_on_model_thread
    def finish(self, session_id: str) -> dict:
        import numpy as np

        with self._lock:
            session = self._require_session(session_id)
            try:
                if not session.saw_audio:
                    raw_text, language = "", session.language
                else:
                    samples = np.concatenate(session.chunks) if session.chunks else np.empty(0, dtype=np.float32)
                    raw = {"raw_text": _transcribe_parakeet(self._model, samples)}
                    raw_text, language = raw.get("raw_text", ""), raw.get("language") or session.language
                return {
                    "raw_text": (raw_text or "").strip(),
                    "language": language,
                    "backend": session.backend,
                    "model": session.model_id,
                    "duration_s": round(session.sample_count / SAMPLE_RATE, 3),
                }
            except Exception:
                self._abort_session(session)
                self._schedule_idle_unload()
                raise
            finally:
                if self._session is session:
                    self._session = None
                    self._schedule_idle_unload()

    @_on_model_thread
    def cancel(self, session_id: str) -> None:
        with self._lock:
            session = self._require_session(session_id)
            self._abort_session(session)
            self._schedule_idle_unload()

    @_on_model_thread
    def unload(self) -> None:
        """Release resident weights so another local task can reclaim memory."""
        with self._lock:
            self._cancel_current_session()
            self._cancel_idle_timer()
            self._drop_model()

    @_on_model_thread
    def close(self) -> None:
        with self._lock:
            self.unload()
            self._profile_request = None

    def _require_session(self, session_id: str) -> _Session:
        session = self._session
        if session is None or session.session_id != session_id:
            raise ValueError("dictation session id does not match the active session")
        return session

    def _abort_session(self, session: _Session) -> None:
        session.chunks.clear()
        session.sample_count = 0
        session.saw_audio = False
        if self._session is session:
            self._session = None

    def _cancel_current_session(self) -> None:
        if self._session is not None:
            self._abort_session(self._session)

    def _cancel_idle_timer(self) -> None:
        timer, self._idle_timer = self._idle_timer, None
        if timer is not None:
            timer.cancel()

    def _schedule_idle_unload(self) -> None:
        self._cancel_idle_timer()
        if self.idle_unload_seconds <= 0 or self._model is None or self._session is not None:
            return
        timer = threading.Timer(self.idle_unload_seconds, self._unload_if_idle)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    @_on_model_thread
    def _unload_if_idle(self) -> None:
        with self._lock:
            self._idle_timer = None
            if self._session is None:
                self._drop_model()

    def _drop_model(self) -> None:
        # MLX keeps freed weights cached: without the release, unloading returned none of
        # the 2.3 GB; with it the process falls back to 90 MB (measured 2026-12-13).
        had_model, self._model = self._model is not None, None
        if had_model:
            gc.collect()
            release_speech_cache()
        self._model_path = None
        self._backend = None
        self._model_id = None
        self._language = None
