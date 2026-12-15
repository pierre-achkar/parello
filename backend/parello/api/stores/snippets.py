"""Personal exact-utterance snippets persisted as local JSON."""

from __future__ import annotations

import json
import logging
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from ...dictation.expansions import normalize_trigger

log = logging.getLogger(__name__)

MAX_BODY = 16_000


class SnippetNotFound(LookupError):
    """Raised when a requested snippet ID no longer exists."""


class SnippetPersistenceError(RuntimeError):
    """Raised when a snippet change cannot be saved to disk."""


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _clean_snippet(raw: object) -> Optional[dict[str, str]]:
    if not isinstance(raw, dict):
        return None
    snippet_id = raw.get("id")
    trigger = raw.get("trigger")
    body = raw.get("body")
    created_at = raw.get("created_at")
    updated_at = raw.get("updated_at")
    if not isinstance(snippet_id, str) or not snippet_id:
        return None
    if not isinstance(trigger, str) or not normalize_trigger(trigger):
        return None
    if not isinstance(body, str) or len(body) > MAX_BODY:
        return None
    if not isinstance(created_at, str) or not isinstance(updated_at, str):
        return None
    return {
        "id": snippet_id,
        "trigger": trigger,
        "body": body,
        "created_at": created_at,
        "updated_at": updated_at,
    }


class SnippetStore:
    """Thread-safe personal snippets with atomic, fail-visible persistence."""

    def __init__(self, path: Optional[Path]) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._entries = self._load()

    def _load(self) -> list[dict[str, str]]:
        if self.path is None or not self.path.is_file():
            return []
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable snippets (%s); using none.", exc)
            return []
        if not isinstance(raw, list):
            return []
        entries: list[dict[str, str]] = []
        seen: set[str] = set()
        for item in raw:
            entry = _clean_snippet(item)
            if entry is None:
                continue
            normalized = normalize_trigger(entry["trigger"])
            if normalized in seen:
                continue
            entries.append(entry)
            seen.add(normalized)
        return entries

    def _save(self, entries: list[dict[str, str]]) -> None:
        if self.path is None:
            return
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(entries, indent=2), encoding="utf-8")
            tmp.replace(self.path)
        except OSError as exc:
            log.warning("Could not save snippets: %s", exc)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                log.warning("Could not remove temporary snippets file: %s", tmp)
            raise SnippetPersistenceError(
                "Could not save snippets. Please try again."
            ) from exc

    def list(self) -> list[dict[str, str]]:
        with self._lock:
            return [dict(entry) for entry in self._entries]

    def add(self, trigger: str, body: str) -> dict[str, str]:
        trigger = self._validate_trigger(trigger)
        body = self._validate_body(body)
        normalized = normalize_trigger(trigger)
        now = _timestamp()
        entry = {
            "id": uuid.uuid4().hex,
            "trigger": trigger,
            "body": body,
            "created_at": now,
            "updated_at": now,
        }
        with self._lock:
            if any(normalize_trigger(item["trigger"]) == normalized for item in self._entries):
                raise ValueError("A snippet with this trigger already exists.")
            next_entries = [*self._entries, entry]
            self._save(next_entries)
            self._entries = next_entries
        return dict(entry)

    def update(self, snippet_id: str, trigger: str, body: str) -> dict[str, str]:
        trigger = self._validate_trigger(trigger)
        body = self._validate_body(body)
        normalized = normalize_trigger(trigger)
        with self._lock:
            index = next((i for i, entry in enumerate(self._entries)
                          if entry["id"] == snippet_id), None)
            if index is None:
                raise SnippetNotFound("No such snippet.")
            current = self._entries[index]
            duplicate = any(
                other["id"] != snippet_id
                and normalize_trigger(other["trigger"]) == normalized
                for other in self._entries
            )
            if duplicate:
                raise ValueError("A snippet with this trigger already exists.")
            entry = {
                "id": snippet_id,
                "trigger": trigger,
                "body": body,
                "created_at": current["created_at"],
                "updated_at": _timestamp(),
            }
            next_entries = list(self._entries)
            next_entries[index] = entry
            self._save(next_entries)
            self._entries = next_entries
        return dict(entry)

    def remove(self, snippet_id: str) -> bool:
        with self._lock:
            next_entries = [entry for entry in self._entries if entry["id"] != snippet_id]
            removed = len(next_entries) != len(self._entries)
            if removed:
                self._save(next_entries)
                self._entries = next_entries
        return removed

    @staticmethod
    def _validate_trigger(trigger: str) -> str:
        if not isinstance(trigger, str) or not normalize_trigger(trigger):
            raise ValueError("A non-empty snippet trigger is required.")
        return trigger

    @staticmethod
    def _validate_body(body: str) -> str:
        if not isinstance(body, str):
            raise ValueError("Snippet text must be a string.")
        if len(body) > MAX_BODY:
            raise ValueError("Snippet text must be 16,000 characters or fewer.")
        return body
