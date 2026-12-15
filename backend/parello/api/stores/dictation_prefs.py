"""Versioned user preferences specific to the local dictation workflow."""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path
from typing import Any

from ...core import catalog

log = logging.getLogger(__name__)

VERSION = 1
DEFAULTS: dict[str, Any] = {
    "version": VERSION,
    "setup_version": 0,
    "setup_skipped": False,
    "history_enabled": True,
    "audio_retention": "never",
    "language": "auto",
    "stt_profile": "fast",
    # "" = Recommended; otherwise a catalog id or `family:owner/name`.
    "dictation_model": "",
    # "off" | "minimal" (history-only, keeps every word) | "polished" (before insertion).
    # `cleanup_enabled` is kept in sync (mode != "off") for older readers and rollback.
    "cleanup_mode": "minimal",
    "cleanup_enabled": True,
    "local_model": "qwen3.5:4b",
}


def _clean(raw: object, current: dict[str, Any] | None = None) -> dict[str, Any]:
    data = dict(current or DEFAULTS)
    if not isinstance(raw, dict):
        raise ValueError("Dictation preferences must be an object.")
    if "setup_version" in raw:
        setup_version = raw["setup_version"]
        if type(setup_version) is not int or setup_version not in {0, 1}:
            raise ValueError("setup_version must be 0 or 1.")
        data["setup_version"] = setup_version
    if "setup_skipped" in raw:
        if not isinstance(raw["setup_skipped"], bool):
            raise ValueError("setup_skipped must be a boolean.")
        data["setup_skipped"] = raw["setup_skipped"]
    if raw.get("audio_retention", data["audio_retention"]) != "never":
        raise ValueError("Audio retention is not available until audio persistence is implemented.")
    if "history_enabled" in raw:
        if not isinstance(raw["history_enabled"], bool):
            raise ValueError("history_enabled must be a boolean.")
        data["history_enabled"] = raw["history_enabled"]
    if "audio_retention" in raw:
        data["audio_retention"] = "never"
    if "language" in raw:
        language = raw["language"]
        if not isinstance(language, str) or not language.strip() or len(language.strip()) > 64:
            raise ValueError("language must be non-empty text of at most 64 characters.")
        if not catalog.supports_speech_language(language):
            if current is not None:
                raise ValueError("Parakeet does not support this dictation language.")
            language = "auto"
        data["language"] = language.strip()
    if "stt_profile" in raw:
        profile = raw["stt_profile"]
        if not isinstance(profile, str) or profile not in {"fast", "accurate"}:
            raise ValueError("stt_profile must be 'fast' or 'accurate'.")
        data["stt_profile"] = "fast"
    if "dictation_model" in raw:
        model = raw["dictation_model"]
        if not isinstance(model, str):
            raise ValueError("dictation_model must be text.")
        if model and not catalog.decode_selection(model, "dictation"):
            if current is not None:
                raise ValueError("Parello beta uses Parakeet TDT v3 for speech.")
            model = ""
        data["dictation_model"] = model
        data["stt_profile"] = "fast"
    if "cleanup_mode" in raw:
        if raw["cleanup_mode"] not in {"off", "minimal", "polished"}:
            raise ValueError("cleanup_mode must be 'off', 'minimal' or 'polished'.")
        data["cleanup_mode"] = raw["cleanup_mode"]
    elif "cleanup_enabled" in raw:  # old files and clients: false -> off, true keeps a non-off mode
        if not isinstance(raw["cleanup_enabled"], bool):
            raise ValueError("cleanup_enabled must be a boolean.")
        if not raw["cleanup_enabled"]:
            data["cleanup_mode"] = "off"
        elif data["cleanup_mode"] == "off":
            data["cleanup_mode"] = "minimal"
    data["cleanup_enabled"] = data["cleanup_mode"] != "off"
    if "local_model" in raw:
        model = raw["local_model"]
        if (not isinstance(model, str) or not model.strip() or len(model.strip()) > 200
                or "://" in model):
            raise ValueError("local_model must be non-empty text of at most 200 characters.")
        data["local_model"] = model.strip()
    return data


class DictationPrefs:
    """Separate atomic JSON file; updates never rewrite the meeting settings."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()
        self._newer_version = False
        self._data = self._load()

    def _load(self) -> dict[str, Any]:
        if not self.path.is_file():
            return self._new_defaults()
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable dictation preferences (%s); using defaults.", exc)
            return dict(DEFAULTS)
        if not isinstance(raw, dict):
            return dict(DEFAULTS)
        version = raw.get("version", VERSION)
        if isinstance(version, int) and version > VERSION:
            self._newer_version = True
            return dict(DEFAULTS)
        try:
            return _clean(raw)
        except ValueError as exc:
            log.warning("Ignoring invalid dictation preferences (%s); using defaults.", exc)
            return dict(DEFAULTS)

    @staticmethod
    def _new_defaults() -> dict[str, Any]:
        """Fresh preferences: polishing starts off on Macs with less than 16 GB of memory and
        uses the measured best model for this Mac. Saved files keep their model."""
        data = dict(DEFAULTS)
        memory = catalog.total_memory_gb()
        data["local_model"] = catalog.recommend("polishing", None, {"memory_gb": memory})["model"]
        if memory is not None and memory < catalog.LOW_MEMORY_GB:
            data["cleanup_mode"], data["cleanup_enabled"] = "off", False
        return data

    def get(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._data)

    def update(self, raw: object) -> dict[str, Any]:
        with self._lock:
            if self._newer_version:
                raise ValueError("Dictation preferences were saved by a newer Parello version.")
            next_data = _clean(raw, self._data)
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = self.path.with_suffix(self.path.suffix + ".tmp")
            try:
                tmp.write_text(json.dumps(next_data, indent=2), encoding="utf-8")
                tmp.chmod(0o600)
                tmp.replace(self.path)
            except OSError:
                tmp.unlink(missing_ok=True)
                raise
            self._data = next_data
            return dict(self._data)
