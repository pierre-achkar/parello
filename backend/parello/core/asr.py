"""Speech-to-text (Parakeet) and transcript quality checks.

`parakeet-mlx` (NVIDIA Parakeet TDT 0.6b v3) runs on the Apple GPU. It covers
25 European languages. It returns the canonical segment list that the merge
consumes.
"""

from __future__ import annotations

import importlib.util
import inspect
import logging
from pathlib import Path
from typing import Any, Callable, Optional

from . import formats, models

log = logging.getLogger(__name__)

DEFAULT_MODELS = {"parakeet": "mlx-community/parakeet-tdt-0.6b-v3"}

# Offered in the UI dropdown. Any ISO 639-1 code not listed here is still
# parsed when passed through directly, because resolve_language falls through
# to the raw value.
UI_LANGUAGES = [
    {"code": "auto", "label": "Detect automatically"},
    {"code": "en", "label": "English"},
    {"code": "de", "label": "German"},
    {"code": "fr", "label": "French"},
    {"code": "es", "label": "Spanish"},
    {"code": "it", "label": "Italian"},
    {"code": "pt", "label": "Portuguese"},
    {"code": "nl", "label": "Dutch"},
    {"code": "pl", "label": "Polish"},
    {"code": "ru", "label": "Russian"},
    {"code": "uk", "label": "Ukrainian"},
    {"code": "cs", "label": "Czech"},
    {"code": "sv", "label": "Swedish"},
    {"code": "da", "label": "Danish"},
    {"code": "no", "label": "Norwegian"},
    {"code": "fi", "label": "Finnish"},
    {"code": "tr", "label": "Turkish"},
    {"code": "el", "label": "Greek"},
    {"code": "ro", "label": "Romanian"},
    {"code": "hu", "label": "Hungarian"},
    {"code": "bg", "label": "Bulgarian"},
    {"code": "hr", "label": "Croatian"},
    {"code": "sk", "label": "Slovak"},
    {"code": "sl", "label": "Slovenian"},
    {"code": "ca", "label": "Catalan"},
    {"code": "ar", "label": "Arabic"},
    {"code": "he", "label": "Hebrew"},
    {"code": "fa", "label": "Persian"},
    {"code": "hi", "label": "Hindi"},
    {"code": "ur", "label": "Urdu"},
    {"code": "id", "label": "Indonesian"},
    {"code": "vi", "label": "Vietnamese"},
    {"code": "th", "label": "Thai"},
    {"code": "zh", "label": "Chinese"},
    {"code": "ja", "label": "Japanese"},
    {"code": "ko", "label": "Korean"},
]

LANGUAGE_ALIASES = {
    "auto": None, "detect": None, "": None,
    **{entry["label"].lower(): entry["code"]
       for entry in UI_LANGUAGES if entry["code"] != "auto"},
}

# --- backend selection ---------------------------------------------------

def module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


# NVIDIA's model card lists these 25 languages for Parakeet TDT v3.
PARAKEET_LANGUAGES = frozenset({
    "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de",
    "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk",
    "sl", "es", "sv", "ru", "uk",
})


# Parakeet's languages (code -> English name), used for the Language pickers.
PARAKEET_LANGUAGE_NAMES = {
    "bg": "Bulgarian", "hr": "Croatian", "cs": "Czech", "da": "Danish", "nl": "Dutch",
    "en": "English", "et": "Estonian", "fi": "Finnish", "fr": "French", "de": "German",
    "el": "Greek", "hu": "Hungarian", "it": "Italian", "lv": "Latvian", "lt": "Lithuanian",
    "mt": "Maltese", "pl": "Polish", "pt": "Portuguese", "ro": "Romanian", "sk": "Slovak",
    "sl": "Slovenian", "es": "Spanish", "sv": "Swedish", "ru": "Russian", "uk": "Ukrainian",
}


def language_options(family: str) -> list[dict[str, str]]:
    """Languages a model family can transcribe, as [{code, label}] sorted by English name.
    Families without speech recognition (e.g. ollama) have none."""
    if family != "parakeet":
        return []
    return sorted(({"code": c, "label": PARAKEET_LANGUAGE_NAMES[c]} for c in PARAKEET_LANGUAGES),
                  key=lambda e: e["label"])


def resolve_language(value: str) -> Optional[str]:
    key = (value or "").strip().lower()
    return LANGUAGE_ALIASES.get(key, key or None)


def accepted_kwargs(fn: Callable, kwargs: dict[str, Any]) -> dict[str, Any]:
    """Drop kwargs the callable cannot take, so version drift degrades instead of crashing."""
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return kwargs
    if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return kwargs
    keep = {k: v for k, v in kwargs.items() if k in params}
    for dropped in sorted(set(kwargs) - set(keep)):
        log.debug("Backend does not accept %r; dropping it", dropped)
    return keep


# --- canonical shape -----------------------------------------------------

def _segment(index: int, start: float, end: float, text: str, words: list[dict]) -> dict:
    return {
        "id": index,
        "start": round(float(start), 3),
        "end": round(float(end), 3),
        "text": formats.clean(text),
        "words": words,
    }


# --- backends ------------------------------------------------------------

# MLX keeps freed GPU memory for a sound of the same length, and no two are. Without a limit, a recording of
# 15 minutes took 11 GB, live text 7 GB after two minutes and twelve dictations 5.5 GB. With this one they stay
# below 3 GB in the same time (measured 2026-12-30); keeping nothing takes half as long again.
KEPT_GPU_BYTES = 250_000_000


def load_parakeet(path):
    """The speech model from a folder on this Mac. Everything that uses it loads it here."""
    import mlx.core as mx
    from parakeet_mlx import from_pretrained

    mx.set_cache_limit(KEPT_GPU_BYTES)
    return from_pretrained(str(path))


def run_parakeet_at_pauses(samples, opts, language: Optional[str]) -> tuple[list[dict], Optional[str]]:
    """Final meeting transcript: Parakeet on pieces cut at the speakers' pauses.

    Parakeet's built-in fixed windows dropped speech at window joins and after language
    switches; independent pause-aligned pieces kept both languages on real recordings.
    """
    from types import SimpleNamespace

    import mlx.core as mx
    from parakeet_mlx.audio import get_logmel

    from . import audio

    model = load_parakeet(models.resolve_inference_model("parakeet", opts.model))
    segments: list[dict] = []
    pieces = audio.split_at_pauses(samples)
    heard = audio.audible_pieces(samples, pieces)
    if len(heard) < len(pieces):
        log.info("Skipping %d of %d pieces with no speech-level audio.", len(pieces) - len(heard), len(pieces))
    for start, end in heard:
        offset = start / audio.SAMPLE_RATE
        result = model.generate(get_logmel(mx.array(samples[start:end]), model.preprocessor_config))[0]
        for sentence in getattr(result, "sentences", []) or []:
            tokens = [
                SimpleNamespace(text=tok.text, start=tok.start + offset, end=tok.end + offset)
                for tok in getattr(sentence, "tokens", []) or []
            ]
            words = parakeet_words(tokens, getattr(sentence, "text", None))
            segments.append(formats.spoken_digits(_segment(
                len(segments), sentence.start + offset, sentence.end + offset, sentence.text, words,
            )))
    return segments, language


def run_parakeet(source: Path, opts, language: Optional[str]) -> tuple[list[dict], Optional[str]]:
    model = load_parakeet(models.resolve_inference_model("parakeet", opts.model))
    options = {
        # Local attention windowing keeps memory flat on multi-hour audio.
        "chunk_duration": getattr(opts, "chunk_duration", 120.0),
        "overlap_duration": getattr(opts, "overlap_duration", 15.0),
    }
    result = model.transcribe(str(source), **accepted_kwargs(model.transcribe, options))

    segments = []
    for i, sentence in enumerate(getattr(result, "sentences", []) or []):
        words = parakeet_words(getattr(sentence, "tokens", []) or [], getattr(sentence, "text", None))
        segments.append(_segment(i, sentence.start, sentence.end, sentence.text, words))
    return segments, language


def parakeet_words(tokens, text: Optional[str] = None) -> list[dict]:
    """Join Parakeet's sub-word tokens into the words of the sentence text.

    Treating each token as a word made speaker transcripts read "It em 1. We ag re ed",
    and digit tokens carry no leading space ("Item" + "1"), so word boundaries come
    from the decoded sentence text; token leading spaces are only the fallback.
    """
    pieces = [(tok, getattr(tok, "text", "")) for tok in tokens if getattr(tok, "text", "").strip()]
    targets = text.split() if text else None
    words: list[dict] = []
    filled = 0  # characters of the current target word already covered by tokens
    for tok, raw in pieces:
        piece = raw.strip()
        if targets is not None:
            starts_word = not words or filled >= len(targets[len(words) - 1])
        else:
            starts_word = not words or raw[:1].isspace()
        if starts_word:
            words.append({
                "start": round(float(tok.start), 3),
                "end": round(float(tok.end), 3),
                "word": piece,
                "score": 0.0,  # Parakeet exposes no per-token confidence
            })
            filled = len(piece)
        else:
            words[-1]["word"] += piece
            words[-1]["end"] = round(float(tok.end), 3)
            filled += len(piece)
        if targets is not None and len(words) > len(targets):
            return parakeet_words(tokens)  # text and tokens disagree: fall back to spaces
    if targets is not None:
        for word, target in zip(words, targets):
            word["word"] = target
    return words


# --- quality -------------------------------------------------------------

def has_content(segments: list[dict]) -> bool:
    return any(formats.has_content(seg["text"]) for seg in segments)


def report_quality(segments: list[dict], duration: Optional[float]) -> None:
    """Surface the two failure modes that silently ruin a transcript."""
    if not segments:
        return

    # 1. Repetition loops: a window where the decoder latched onto one phrase.
    loops = [
        seg for seg in segments
        if len(seg["text"].split()) >= 12
        and len(set(seg["text"].lower().split())) / len(seg["text"].split()) < 0.25
    ]
    if loops:
        log.warning(
            "%d segment(s) look like repetition loops (first at %s: %.60s...). Re-run the transcription.",
            len(loops), formats.clock(loops[0]["start"]), loops[0]["text"],
        )

    # 2. Coverage: large unspoken stretches usually mean a decode gave up early.
    if duration:
        covered = sum(seg["end"] - seg["start"] for seg in segments)
        log.info("Speech coverage: %.0f%% of %s", 100 * covered / duration, formats.clock(duration))
        if segments[-1]["end"] < duration * 0.9:
            log.warning(
                "Transcript ends at %s but audio runs to %s -- decoding may have stopped early.",
                formats.clock(segments[-1]["end"]), formats.clock(duration),
            )
