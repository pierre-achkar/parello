"""Deterministic matching rules for local dictation expansions."""

from __future__ import annotations

import unicodedata
from typing import Optional


def normalize_trigger(text: str) -> str:
    """Normalize an utterance or trigger for exact whole-utterance matching.

    Compatibility normalization and Unicode case folding make equivalent
    text compare consistently. Repeated whitespace is collapsed, and only
    punctuation at the utterance edges is ignored.
    """
    if not isinstance(text, str):
        return ""
    normalized = unicodedata.normalize("NFKC", text)
    normalized = unicodedata.normalize("NFKC", normalized.casefold())
    normalized = " ".join(normalized.split())
    start = 0
    end = len(normalized)
    while start < end and (
        normalized[start].isspace() or unicodedata.category(normalized[start]).startswith("P")
    ):
        start += 1
    while end > start and (
        normalized[end - 1].isspace() or unicodedata.category(normalized[end - 1]).startswith("P")
    ):
        end -= 1
    return normalized[start:end]


def expand_exact_utterance(text: str, snippets: list[dict]) -> Optional[str]:
    """Return one saved body when the complete normalized utterance matches.

    Only the first matching snippet is returned. The body is not normalized
    or scanned again, so its formatting is preserved and expansion cannot
    recurse into another trigger.
    """
    normalized_text = normalize_trigger(text)
    if not normalized_text:
        return None
    for snippet in snippets:
        if not isinstance(snippet, dict):
            continue
        trigger = snippet.get("trigger")
        body = snippet.get("body")
        if isinstance(trigger, str) and normalize_trigger(trigger) == normalized_text:
            return body if isinstance(body, str) else None
    return None
