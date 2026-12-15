"""Persisted vocabulary/expansion terms for the ASR prompt.

Same shape as `prefs.py`: read once, written through on every change, and a
corrupt or missing file degrades to "no entries" rather than a 500 on every
page load. Kept as its own store (a list, not a dict of fields) because
entries are added and removed one at a time from the Dictionary page.
"""

from __future__ import annotations

import json
import logging
import threading
import unicodedata
import uuid
from pathlib import Path
from typing import Any, Optional

log = logging.getLogger(__name__)

MAX_TERM = 80
MAX_EXPANSION = 120
MAX_HINT = 1000


class DictionaryEntryNotFound(LookupError):
    """Raised when an update targets an ID that is no longer in the list."""


class DictionaryPersistenceError(RuntimeError):
    """Raised when a dictionary change cannot be saved to disk."""


def _clean_entry(raw: object) -> Optional[dict[str, Any]]:
    """Coerce one stored entry, or None if it is not salvageable."""
    if not isinstance(raw, dict):
        return None
    entry_id = raw.get("id")
    term = raw.get("term")
    if not isinstance(entry_id, str) or not entry_id or not isinstance(term, str):
        return None
    term = term.strip()[:MAX_TERM]
    if not term:
        return None
    expansion = raw.get("expansion")
    expansion = expansion.strip()[:MAX_EXPANSION] if isinstance(expansion, str) else None
    starred = raw.get("starred") is True
    return {"id": entry_id, "term": term, "expansion": expansion or None,
            "starred": starred}


class DictionaryStore:
    """Personal vocabulary and abbreviation entries, read once and written
    through on every change."""

    def __init__(self, path: Optional[Path]) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._entries = self._load()

    def _load(self) -> list[dict[str, Any]]:
        if self.path is None or not self.path.is_file():
            return []
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            log.warning("Ignoring unreadable dictionary (%s); using none.", exc)
            return []
        if not isinstance(raw, list):
            return []
        return [e for e in (_clean_entry(item) for item in raw) if e is not None]

    def _save(self, entries: list[dict[str, Any]]) -> None:
        if self.path is None:
            return
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(entries, indent=2), encoding="utf-8")
            tmp.replace(self.path)
        except OSError as exc:
            log.warning("Could not save dictionary: %s", exc)
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                log.warning("Could not remove temporary dictionary file: %s", tmp)
            raise DictionaryPersistenceError(
                "Could not save dictionary. Please try again."
            ) from exc

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._entries)

    def add(self, term: str, expansion: Optional[str]) -> dict[str, Any]:
        term = (term or "").strip()[:MAX_TERM]
        if not term:
            raise ValueError("A term is required.")
        expansion = (expansion or "").strip()[:MAX_EXPANSION] or None
        entry = {"id": uuid.uuid4().hex[:8], "term": term, "expansion": expansion,
                 "starred": False}
        with self._lock:
            if any(e["term"].casefold() == term.casefold() for e in self._entries):
                raise ValueError("A term with this name already exists.")
            next_entries = [*self._entries, entry]
            self._save(next_entries)
            self._entries = next_entries
        return entry

    def update(self, entry_id: str, term: str, expansion: Optional[str], starred: bool) -> dict[str, Any]:
        """Update one saved entry without changing its stable ID."""
        term = (term or "").strip()[:MAX_TERM]
        if not term:
            raise ValueError("A term is required.")
        expansion = (expansion or "").strip()[:MAX_EXPANSION] or None
        if not isinstance(starred, bool):
            raise ValueError("Starred must be a boolean.")
        with self._lock:
            index = next((i for i, entry in enumerate(self._entries)
                          if entry["id"] == entry_id), None)
            if index is None:
                raise DictionaryEntryNotFound("No such dictionary entry.")
            current = self._entries[index]
            duplicate = any(
                other["id"] != entry_id and other["term"].casefold() == term.casefold()
                for other in self._entries
            )
            # Keep legacy duplicate entries usable for non-name edits. New
            # duplicate names, and renames into an existing name, are refused.
            if duplicate and current["term"].casefold() != term.casefold():
                raise ValueError("A term with this name already exists.")
            entry = {"id": entry_id, "term": term, "expansion": expansion,
                     "starred": starred}
            next_entries = list(self._entries)
            next_entries[index] = entry
            self._save(next_entries)
            self._entries = next_entries
        return entry

    def remove(self, entry_id: str) -> bool:
        with self._lock:
            next_entries = [e for e in self._entries if e["id"] != entry_id]
            removed = len(next_entries) != len(self._entries)
            if removed:
                self._save(next_entries)
                self._entries = next_entries
        return removed

    def prompt_hint(self) -> str:
        """Every entry, joined into a single ASR prompt-bias string: a plain
        term as itself, an expansion pair as `term (expansion)`."""
        with self._lock:
            entries = list(self._entries)
        parts = [f"{e['term']} ({e['expansion']})" if e["expansion"] else e["term"]
                 for e in entries]
        return ", ".join(parts)[:MAX_HINT]

    def expand_text(self, text: str) -> str:
        """Apply exact dictionary replacements once to finalized local text.

        Matching uses the same Unicode case-folding semantics as duplicate
        detection and is limited to whole terms. Matches are mapped back to
        complete original characters before replacement, so a multi-character
        case-fold expansion is never partially matched. Replacements are
        applied once and cannot trigger another entry.
        """
        if not text:
            return text
        with self._lock:
            replacements = []
            seen = set()
            for entry in self._entries:
                normalized = entry["term"].casefold()
                if entry["expansion"] and normalized not in seen:
                    replacements.append((entry["term"], entry["expansion"]))
                    seen.add(normalized)
        replacements.sort(key=lambda pair: (-len(pair[0].casefold()), pair[0].casefold()))
        if not replacements:
            return text

        folded_chars: list[str] = []
        source_starts: list[int] = []
        source_ends: list[int] = []
        for source_index, character in enumerate(text):
            folded = character.casefold()
            folded_chars.extend(folded)
            source_starts.extend([source_index] * len(folded))
            source_ends.extend([source_index + 1] * len(folded))
        folded_text = "".join(folded_chars)

        candidates: list[tuple[int, int, str]] = []
        for term, expansion in replacements:
            folded_term = term.casefold()
            cursor = 0
            while True:
                folded_start = folded_text.find(folded_term, cursor)
                if folded_start < 0:
                    break
                folded_end = folded_start + len(folded_term)
                start = source_starts[folded_start]
                end = source_ends[folded_end - 1]

                starts_at_character_boundary = (
                    folded_start == 0
                    or source_starts[folded_start - 1] != source_starts[folded_start]
                )
                ends_at_character_boundary = (
                    folded_end == len(folded_text)
                    or source_starts[folded_end - 1] != source_starts[folded_end]
                )
                whole_word = (
                    (start == 0 or not _is_word_character(text[start - 1]))
                    and (end == len(text) or not _is_word_character(text[end]))
                )
                if starts_at_character_boundary and ends_at_character_boundary and whole_word:
                    candidates.append((start, end, expansion))
                cursor = folded_start + 1

        candidates.sort(key=lambda match: (match[0], -(match[1] - match[0])))
        output: list[str] = []
        source_cursor = 0
        for start, end, expansion in candidates:
            if start < source_cursor:
                continue
            output.append(text[source_cursor:start])
            output.append(expansion)
            source_cursor = end
        output.append(text[source_cursor:])
        return "".join(output)


def _is_word_character(character: str) -> bool:
    """Keep letters, numbers, combining marks, and underscores within words."""
    return (
        character == "_"
        or character.isalnum()
        or unicodedata.category(character).startswith("M")
    )
