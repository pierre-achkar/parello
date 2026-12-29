"""Personal dictation Transforms persisted as local JSON."""

from __future__ import annotations

import json
import logging
import threading
import uuid
from pathlib import Path
from typing import Optional

from ...dictation.cleanup import MAX_TRANSFORM_CHARS

log = logging.getLogger(__name__)

MAX_NAME_CHARS = 80
_BUILTINS = (
    {
        "id": "minimal-cleanup",
        "name": "Minimal cleanup",
        "prompt": (
            "Make only small corrections to punctuation, capitalization, and clear "
            "speech-recognition errors. Preserve the original meaning, wording, names, "
            "numbers, negation, code, URLs, and language. Do not summarize or add facts."
        ),
        "is_builtin": True,
    },
    {
        "id": "concise-rewrite",
        "name": "Concise rewrite",
        "prompt": (
            "Rewrite the transcript clearly and concisely while preserving every fact, "
            "name, number, negation, URL, and the original language. Do not add facts."
        ),
        "is_builtin": True,
    },
)
_BUILTIN_BY_ID = {item["id"]: item for item in _BUILTINS}


class TransformNotFound(LookupError):
    """Raised when a requested Transform ID does not exist."""


class TransformPersistenceError(RuntimeError):
    """Raised when a Transform change cannot be saved atomically."""


class SelectedTransformError(RuntimeError):
    """Raised when deleting the active Transform without a replacement."""


def _clean(raw: object) -> Optional[dict[str, str | bool]]:
    if not isinstance(raw, dict):
        return None
    transform_id = raw.get("id")
    name = raw.get("name")
    prompt = raw.get("prompt")
    is_builtin = raw.get("is_builtin")
    if (not isinstance(transform_id, str) or not transform_id
            or not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_NAME_CHARS
            or not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_TRANSFORM_CHARS
            or not isinstance(is_builtin, bool)):
        return None
    return {
        "id": transform_id,
        "name": name,
        "prompt": prompt,
        "is_builtin": is_builtin,
    }


class TransformStore:
    """Thread-safe personal Transform presets with fail-visible atomic saves."""

    def __init__(self, path: Optional[Path]) -> None:
        self.path = Path(path) if path is not None else None
        self._lock = threading.Lock()
        self._entries, self._selected_transform_id = self._load()

    def _load(self) -> tuple[list[dict[str, str | bool]], str]:
        entries = [dict(item) for item in _BUILTINS]
        if self.path is None or not self.path.is_file():
            return entries, "minimal-cleanup"
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable Transforms (%s); using built-ins.", exc)
            return entries, "minimal-cleanup"
        saved = raw.get("transforms") if isinstance(raw, dict) else None
        if not isinstance(saved, list):
            return entries, "minimal-cleanup"

        by_id: dict[str, dict[str, str | bool]] = {}
        for item in saved:
            clean = _clean(item)
            if clean is None:
                continue
            transform_id = clean["id"]
            assert isinstance(transform_id, str)
            if transform_id in _BUILTIN_BY_ID:
                clean["is_builtin"] = True
            elif clean["is_builtin"]:
                continue
            by_id[transform_id] = clean

        entries = [by_id.pop(item["id"], dict(item)) for item in _BUILTINS]
        entries.extend(by_id.values())
        selected = raw.get("selected_transform_id")
        ids = {item["id"] for item in entries}
        selected_id = selected if isinstance(selected, str) and selected in ids else "minimal-cleanup"
        return entries, selected_id

    def _save(self, entries: list[dict[str, str | bool]], selected_transform_id: str) -> None:
        if self.path is None:
            return
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp.write_text(json.dumps({
                "version": 1,
                "selected_transform_id": selected_transform_id,
                "transforms": entries,
            }, indent=2), encoding="utf-8")
            tmp.chmod(0o600)
            tmp.replace(self.path)
        except OSError as exc:
            log.warning("Could not save Transforms: %s", exc)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                log.warning("Could not remove temporary Transforms file: %s", tmp)
            raise TransformPersistenceError("Could not save this rewrite. Try again.") from exc

    def list(self) -> list[dict[str, str | bool]]:
        with self._lock:
            # `edited` marks a built-in that differs from its default, so the app can offer to restore it.
            return [dict(entry) if _BUILTIN_BY_ID.get(entry["id"], entry) == entry
                    else {**entry, "edited": True} for entry in self._entries]

    @property
    def selected_transform_id(self) -> str:
        with self._lock:
            return self._selected_transform_id

    def select(self, transform_id: str) -> str:
        with self._lock:
            if not any(item["id"] == transform_id for item in self._entries):
                raise TransformNotFound("This rewrite no longer exists.")
            self._save(self._entries, transform_id)
            self._selected_transform_id = transform_id
        return transform_id

    def get(self, transform_id: str) -> dict[str, str | bool]:
        with self._lock:
            entry = next((item for item in self._entries if item["id"] == transform_id), None)
            if entry is None:
                raise TransformNotFound("This rewrite no longer exists.")
            return dict(entry)

    def get_selected(self) -> dict[str, str | bool]:
        """Return the selected ID and prompt from one locked store snapshot."""
        with self._lock:
            entry = next((item for item in self._entries
                          if item["id"] == self._selected_transform_id), None)
            if entry is None:
                raise TransformNotFound("No selected rewrite.")
            return dict(entry)

    def add(self, name: str, prompt: str) -> dict[str, str | bool]:
        name = self._validate_name(name)
        prompt = self._validate_prompt(prompt)
        entry: dict[str, str | bool] = {
            "id": uuid.uuid4().hex,
            "name": name,
            "prompt": prompt,
            "is_builtin": False,
        }
        with self._lock:
            next_entries = [*self._entries, entry]
            self._save(next_entries, entry["id"])
            self._entries = next_entries
            self._selected_transform_id = entry["id"]
        return dict(entry)

    def update(self, transform_id: str, name: str, prompt: str) -> dict[str, str | bool]:
        name = self._validate_name(name)
        prompt = self._validate_prompt(prompt)
        with self._lock:
            index = next((i for i, item in enumerate(self._entries)
                          if item["id"] == transform_id), None)
            if index is None:
                raise TransformNotFound("This rewrite no longer exists.")
            entry = {
                "id": transform_id,
                "name": name,
                "prompt": prompt,
                "is_builtin": self._entries[index]["is_builtin"],
            }
            next_entries = list(self._entries)
            next_entries[index] = entry
            self._save(next_entries, self._selected_transform_id)
            self._entries = next_entries
        return dict(entry)

    def reset(self, transform_id: str) -> dict[str, str | bool]:
        default = _BUILTIN_BY_ID.get(transform_id)
        if default is None:
            raise ValueError("Only built-in rewrites can be reset.")
        with self._lock:
            index = next((i for i, item in enumerate(self._entries)
                          if item["id"] == transform_id), None)
            if index is None:
                raise TransformNotFound("This rewrite no longer exists.")
            next_entries = list(self._entries)
            next_entries[index] = dict(default)
            self._save(next_entries, self._selected_transform_id)
            self._entries = next_entries
        return dict(default)

    def remove(self, transform_id: str, replacement_id: Optional[str] = None) -> bool:
        with self._lock:
            entry = next((item for item in self._entries if item["id"] == transform_id), None)
            if entry is None:
                return False
            if entry["is_builtin"]:
                raise ValueError("Built-in rewrites cannot be deleted.")
            selected_id = self._selected_transform_id
            if selected_id == transform_id:
                if replacement_id is None:
                    raise SelectedTransformError("Select a replacement before deleting the active rewrite.")
                if replacement_id == transform_id:
                    raise ValueError("A replacement must be a different rewrite.")
                if not any(item["id"] == replacement_id for item in self._entries):
                    raise TransformNotFound("The replacement rewrite no longer exists.")
                selected_id = replacement_id
            elif replacement_id is not None:
                raise ValueError("A replacement is only needed when deleting the active rewrite.")
            next_entries = [item for item in self._entries if item["id"] != transform_id]
            self._save(next_entries, selected_id)
            self._entries = next_entries
            self._selected_transform_id = selected_id
        return True

    @staticmethod
    def _validate_name(name: str) -> str:
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > MAX_NAME_CHARS:
            raise ValueError("A rewrite needs a name of at most 80 characters.")
        return name.strip()

    @staticmethod
    def _validate_prompt(prompt: str) -> str:
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("A rewrite needs instructions.")
        if len(prompt) > MAX_TRANSFORM_CHARS:
            raise ValueError("The instructions must be 2,000 characters or fewer.")
        return prompt
