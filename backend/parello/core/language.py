"""Which language a text is in, from common function words. No model, no network."""

from __future__ import annotations

import re
from typing import Optional

WORD = re.compile(r"[^\W\d_][\w'’-]*")
EN_COMMON = {"the", "and", "i", "we", "you", "is", "are", "to", "of", "it", "that", "should", "not", "this", "have", "can", "but", "so"}
DE_COMMON = {"der", "die", "das", "und", "ich", "wir", "du", "sie", "ist", "sind", "zu", "nicht", "ein", "eine", "mit", "auf", "aber", "dass", "hab", "habe"}

MIN_WORDS = 20


def transcript_language(text: str) -> Optional[str]:
    """"de", "en", "de+en", or None when the text is too short or neither language stands out."""
    words = [w.casefold() for w in WORD.findall(text)]
    if len(words) < MIN_WORDS:
        return None
    en = sum(w in EN_COMMON for w in words)
    de = sum(w in DE_COMMON for w in words)
    hits = en + de
    # Other languages hit neither list often; require function words to be a real share.
    if hits < 0.15 * len(words):
        return None
    share = de / hits
    return "de" if share >= 0.8 else "en" if share <= 0.2 else "de+en"
