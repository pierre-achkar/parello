"""What this install can actually do, reported to the UI up front.

Every probe here is allowed to fail: a missing backend or an unaccepted model
licence is a thing to *say*, not a reason for the page to 500 on load.
"""

from __future__ import annotations

from typing import Optional

from .. import __version__
from ..core import asr, audio, catalog, diarization, live, models
from ..dictation.cleanup import DEFAULT_CLEANUP_MODEL, LocalOllamaClient
from ..dictation.stt import PARAKEET_LANGUAGES, profile_capabilities as dictation_stt_profiles
from ..llm.ollama import model_context_length
from .stores.prefs import DEFAULTS as SETTINGS_DEFAULTS


def preferred_models(mode: str) -> dict:
    """Label queued work with the models its mode uses."""
    return {
        "asr_backend": None if mode == "diarize" else "parakeet",
        "asr_model": None if mode == "diarize" else catalog.PARAKEET_ID,
        "diarization_model": diarization.DEFAULT_MODEL if mode in ("diarize", "both") else None,
    }


def guess_capture_source(device_name: Optional[str]) -> str:
    """A virtual-audio device name (BlackHole, Loopback, an Aggregate Device)
    is how someone routes system/call audio in; anything else reported by
    `getUserMedia` is an ordinary microphone."""
    name = (device_name or "").lower()
    if any(k in name for k in ("blackhole", "loopback", "soundflower", "aggregate", "system audio")):
        return "system"
    return "mic" if name else "unknown"


def _llm_capabilities(settings: dict) -> dict:
    """Whether the local model is actually usable right now, so Settings can
    say so rather than let a broken choice fail silently on first use."""
    local_model = settings.get("llm_local_model") or SETTINGS_DEFAULTS["llm_local_model"]
    local_ctx = model_context_length("http://127.0.0.1:11434", local_model)
    local_ok = local_ctx is not None

    return {
        "local": {
            "available": local_ok,
            "model": local_model,
            "context_length": local_ctx,
            "error": None if local_ok else
                     f"Ollama isn't reachable, or {local_model!r} isn't pulled "
                     f"(`ollama pull {local_model}`).",
        },
    }


def _model_is_ready(backend: Optional[str], model: Optional[str]) -> bool:
    """Report whether inference can resolve complete local model files."""
    if not backend or not model:
        return False
    try:
        models.resolve_inference_model(backend, model)
    except Exception:
        return False
    return True


def capabilities(settings: Optional[dict] = None, *, speaker_pack=None) -> dict:
    settings = settings or SETTINGS_DEFAULTS
    speech_available = live.available()
    backend = "parakeet" if speech_available else None
    asr_error = None if backend else "The Parakeet speech runtime is not installed."
    speech_model = catalog.PARAKEET_ID
    speech_cached = _model_is_ready(backend, speech_model)

    if speaker_pack is not None:
        speaker_ready = speaker_pack.status()["status"] == "ready"
        speaker_available = speaker_ready
        speaker_error = None if speaker_ready else "Download speaker labels in speech setup."
    else:
        speaker_ready = models.is_cached(diarization.DEFAULT_MODEL)
        try:
            diarization.resolve_token(None, env_files=diarization.default_env_files())
            speaker_available, speaker_error = True, None
        except Exception as exc:
            speaker_available, speaker_error = False, str(exc)

    return {
        "version": __version__,
        "asr_backend": backend,
        "asr_error": asr_error,
        "asr_model": speech_model if speech_available else None,
        "asr_cached": speech_cached,
        "diarization_available": speaker_available,
        "diarization_error": speaker_error,
        "diarization_model": diarization.DEFAULT_MODEL,
        "diarization_cached": speaker_ready,
        "languages": [{"code": "auto", "label": "Detect automatically"}, *asr.language_options("parakeet")],
        "audio_extensions": sorted(audio.AUDIO_EXTS),
        "live": {
            "available": speech_available,
            "error": None if speech_available else
                     "parakeet-mlx is not installed. pip install -e \".[parakeet]\"",
            "backend": backend,
            "model": speech_model,
            "cached": speech_cached,
        },
        "dictation_stt": {
            "profiles": [{
                "backend": "parakeet", "model": speech_model, "available": speech_available,
                "cached": speech_cached, "partials": False, "languages": sorted(PARAKEET_LANGUAGES),
            }],
        },
        "llm": _llm_capabilities(settings),
    }


def dictation_capabilities(preferences: dict) -> dict:
    """Describe only the models and preferences used by local dictation."""
    profiles = dictation_stt_profiles()
    language = preferences["language"]
    preference = preferences["stt_profile"]
    selected = next((item for item in profiles if item["backend"] == "parakeet" and item["available"]), None)
    backend = "parakeet" if selected else None
    stt = {
        "status": "unavailable" if selected is None or not selected["cached"] else "ready",
        "backend": backend,
        "model": selected["model"] if selected else None,
        "cached": bool(selected and selected["cached"]),
        "profile": preference,
        "language": language,
        "language_compatible": bool(selected) and catalog.supports_speech_language(language),
        "partials": bool(selected and selected["partials"]),
        "error": None if selected and selected["cached"] else (
            "No compatible local speech model is installed and cached."
            if selected is None else "The selected speech model is missing. Download it in Settings › Models."
        ),
    }

    model = preferences["local_model"]
    cleanup = LocalOllamaClient(model).inspect()
    cleanup["latency_profile"] = (
        {
            "label": "M4 Pro benchmark · warm requests",
            "hardware": "Apple M4 Pro",
            "p95_ms": {"10_second_utterance": 893, "30_second_utterance": 1917,
                       "120_second_utterance": 7204},
            "note": "Cleanup only; does not include STT or initial model loading.",
        }
        if model == DEFAULT_CLEANUP_MODEL and cleanup["status"] == "ready" else None
    )
    cleanup["memory_profile"] = (
        {
            "label": "M4 Pro measured residency",
            "hardware": "Apple M4 Pro · 24 GB unified memory",
            "combined_rss": "4.38 GiB at the STT snapshot",
            "note": (
                "Observed with Qwen resident and the speech model cache active. "
                "Process RSS omits some Metal allocations and is not a complete RAM requirement."
            ),
        }
        if model == DEFAULT_CLEANUP_MODEL and cleanup["status"] == "ready" else None
    )
    return {"stt": stt, "cleanup": cleanup}
