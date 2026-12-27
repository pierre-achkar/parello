"""Persisted job defaults for the web UI.

The UI keeps language, speaker hints and vocabulary out of the recording
pane -- they are set once here and reused for every run. They live on the
server rather than in the web view's localStorage, which a changed port
(a new origin) would silently drop.
"""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path
from typing import Any, Optional

from ...core import catalog

log = logging.getLogger(__name__)

MODES = ("transcribe", "diarize", "both")
MAX_TEXT = 2000
MAX_SPEAKERS = 50
MAX_MODEL_NAME = 200
MAX_RECENT_LANGUAGES = 3
MAX_DISPLAY_NAME = 30

DEFAULTS: dict[str, Any] = {
    "output_folder": "",
    "mode": "both",
    "language": "auto",
    # Live recording language, kept apart from the files' `language`. On first read it
    # is a copy of `language` so nobody's choice changes.
    "live_language": "auto",
    # Up to 3 codes, most recent first, never "auto"; shared by both language pickers.
    "recent_languages": [],
    "num_speakers": None,
    "min_speakers": None,
    "max_speakers": None,
    "speaker_names": "",
    "initial_prompt": "",
    "timestamps": False,
    # Per-role speech model. "" = Recommended; otherwise a catalog id or
    # `family:owner/name` for a custom model.
    "final_model": "",
    "live_model": "",
    # The meeting brief's local model.
    "llm_local_model": "qwen3.5:4b",
    # Consent aids: remind the user to tell participants, and show the
    # recording indicator (menu bar item). Both on unless the user turns them off.
    "recording_reminder": True,
    "recording_indicator": True,
    # Suggest recording (Flow Bar prompt) when a known call app starts using the microphone.
    "meeting_suggestion": True,
    # Home offers speaker labels until the user says "Not now".
    "speaker_labels_hint": True,
    # When a recording goes quiet for 2 minutes: "stop" = warn, then stop; "ask" = warn only; "off".
    "quiet_stop": "stop",
    # What a meeting recording captures, as last chosen on Transcribe; the Flow Bar's record button uses it too.
    "meeting_sources": ["microphone"],
    # Recording audio retention: "keep", "30d" or "after_final". Only audio.
    "audio_retention": "keep",
    # Brief templates: last template picked in the Brief tab, and the brief's language
    # ("auto" = the meeting's own language).
    "brief_template": "protocol",
    "brief_language": "auto",
    # What Home greets the user with. "" = no name.
    "display_name": "",
}
BRIEF_LANGUAGES = ("auto", "en", "de")
AUDIO_RETENTION = ("keep", "30d", "after_final")
QUIET_STOP = ("stop", "ask", "off")
MEETING_SOURCES = ("microphone", "system")


def _count(value: object) -> Optional[int]:
    """A speaker count, or None for "let the model decide"."""
    if value in (None, "", False):
        return None
    try:
        n = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    return n if 1 <= n <= MAX_SPEAKERS else None


def clean(raw: object) -> dict[str, Any]:
    """Coerce anything -- a request body, a hand-edited file -- into valid
    settings. Unknown keys are dropped and bad values fall back to the
    default, so a malformed file degrades to "defaults" and never to a 500
    on every page load."""
    data = raw if isinstance(raw, dict) else {}
    out = dict(DEFAULTS)
    folder = data.get("output_folder")
    if isinstance(folder, str) and len(folder) <= 4096 and "\x00" not in folder and Path(folder).is_absolute():
        out["output_folder"] = folder

    mode = data.get("mode")
    if mode in MODES:
        out["mode"] = mode

    language = data.get("language")
    if isinstance(language, str) and language.strip() and catalog.supports_speech_language(language):
        out["language"] = language.strip()[:40]

    live = data.get("live_language")
    if isinstance(live, str) and live.strip() and catalog.supports_speech_language(live):
        out["live_language"] = live.strip()[:40]
    else:
        out["live_language"] = out["language"]
    out["recent_languages"] = []
    for code in data.get("recent_languages") if isinstance(data.get("recent_languages"), list) else []:
        code = code.strip()[:40] if isinstance(code, str) else ""
        if code not in ("", "auto") and code not in out["recent_languages"] and catalog.supports_speech_language(code):
            out["recent_languages"].append(code)
    del out["recent_languages"][MAX_RECENT_LANGUAGES:]

    for key in ("num_speakers", "min_speakers", "max_speakers"):
        out[key] = _count(data.get(key))
    # A backwards range would be rejected by the job endpoint on every run.
    if (out["min_speakers"] and out["max_speakers"]
            and out["min_speakers"] > out["max_speakers"]):
        out["min_speakers"] = out["max_speakers"] = None

    for key in ("speaker_names", "initial_prompt"):
        value = data.get(key)
        out[key] = value.strip()[:MAX_TEXT] if isinstance(value, str) else ""

    name = data.get("display_name")
    out["display_name"] = " ".join(name.split())[:MAX_DISPLAY_NAME].strip() if isinstance(name, str) else ""

    out["timestamps"] = bool(data.get("timestamps"))
    for key in ("recording_reminder", "recording_indicator", "meeting_suggestion", "speaker_labels_hint"):
        out[key] = data[key] if isinstance(data.get(key), bool) else True

    if data.get("quiet_stop") in QUIET_STOP:
        out["quiet_stop"] = data["quiet_stop"]

    sources = data.get("meeting_sources")
    out["meeting_sources"] = [s for s in MEETING_SOURCES if isinstance(sources, list) and s in sources] or ["microphone"]

    if data.get("audio_retention") in AUDIO_RETENTION:
        out["audio_retention"] = data["audio_retention"]

    if data.get("brief_language") in BRIEF_LANGUAGES:
        out["brief_language"] = data["brief_language"]
    template = data.get("brief_template")
    if isinstance(template, str) and 0 < len(template) <= 80:
        out["brief_template"] = template

    # Keep compatible choices from old files; retired speech selections fall back.
    for role, key in (("final", "final_model"), ("live", "live_model")):
        if catalog.decode_selection(data.get(key), role):
            out[key] = data[key]

    value = data.get("llm_local_model")
    if isinstance(value, str) and value.strip():
        out["llm_local_model"] = value.strip()[:MAX_MODEL_NAME]

    return out


class Prefs:
    """Job defaults, read once and written through on every change."""

    def __init__(self, path: Optional[Path]) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._data = self._load()

    def _load(self) -> dict[str, Any]:
        if self.path is None or not self.path.is_file():
            return dict(DEFAULTS)
        try:
            return clean(json.loads(self.path.read_text(encoding="utf-8")))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable settings (%s); using defaults.", exc)
            return dict(DEFAULTS)

    def get(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._data)

    def set(self, raw: object) -> dict[str, Any]:
        with self._lock:
            if isinstance(raw, dict):  # a partial body keeps what it does not mention
                raw = {"live_language": self._data["live_language"],
                       "recent_languages": self._data["recent_languages"], **raw}
            data = clean(raw)
            # A newly picked language (files or live) goes to the front of the shared recents.
            for key in ("language", "live_language"):
                code = data[key]
                if code != "auto" and code != self._data[key]:
                    data["recent_languages"] = [code, *(c for c in data["recent_languages"] if c != code)][:MAX_RECENT_LANGUAGES]
            self._data = data
            if self.path is not None:
                try:
                    self.path.parent.mkdir(parents=True, exist_ok=True)
                    tmp = self.path.with_suffix(self.path.suffix + ".tmp")
                    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
                    tmp.replace(self.path)
                except OSError as exc:
                    # Settings are a convenience; losing them must not fail
                    # the request that changed them.
                    log.warning("Could not save settings: %s", exc)
            return dict(data)


def with_shared_local_model(settings: dict[str, Any], dictation_prefs: dict[str, Any]) -> dict[str, Any]:
    """Meeting settings as every consumer sees them: the briefs' local model is the
    one shared Local AI model (dictation prefs `local_model`), never the file's copy."""
    return {**settings, "llm_local_model": dictation_prefs["local_model"]}


def adopt_legacy_local_model(settings: "Prefs", dictation_prefs: Any) -> None:
    """One-time (idempotent) migration: a brief model customised before the shared
    Local AI model existed is adopted when the shared model is still the default.
    Afterwards the file copy is reset to the default so it can never fire again."""
    default = DEFAULTS["llm_local_model"]
    legacy = settings.get()["llm_local_model"]
    if legacy == default:
        return
    if dictation_prefs.get()["local_model"] == default:
        dictation_prefs.update({"local_model": legacy})
    settings.set({**settings.get(), "llm_local_model": default})
