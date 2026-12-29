"""Time formatting, text cleanup, and the output writers."""

from __future__ import annotations

import contextlib
import json
import os
import re
import stat
from pathlib import Path
from typing import Any


# --- time ----------------------------------------------------------------

def clock(seconds: float) -> str:
    """Human-readable elapsed time: 4:07 or 1:04:07."""
    seconds = max(0.0, float(seconds))
    h, rem = divmod(int(seconds), 3600)
    m, s = divmod(rem, 60)
    return f"{h:d}:{m:02d}:{s:02d}" if h else f"{m:d}:{s:02d}"


def timestamp(seconds: float, comma: bool = True) -> str:
    """Subtitle timestamp: 00:04:07,250 for SRT, 00:04:07.250 for VTT."""
    seconds = max(0.0, float(seconds))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    sep = "," if comma else "."
    return f"{int(h):02d}:{int(m):02d}:{int(s):02d}{sep}{int((s % 1) * 1000):03d}"


# --- text ----------------------------------------------------------------

def clean(text: str) -> str:
    return " ".join(text.split()).strip()


def join_words(pieces: list[str]) -> str:
    """Join word tokens back into a sentence without space-before-punctuation."""
    text = " ".join(p for p in pieces if p)
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"\s+([,.;:!?%\)\]])", r"\1", text)
    text = re.sub(r"([\(\[])\s+", r"\1", text)
    return text.strip()


_DIGITS = {w: str(i) for i, ws in enumerate(zip(
    "null eins zwei drei vier fünf sechs sieben acht neun".split(),
    "zero one two three four five six seven eight nine".split())) for w in ws}
_DIGITS["zwo"] = "2"
_DIGITS["oh"] = "0"
_DIGIT_WORD = re.compile(r"(\w+?)([^\w\s]*)$")


def spoken_digits(segment: dict) -> dict:
    """Merge runs of 3+ spelled single digits ("drei acht vier") into one digit string.

    A run is consecutive digit words; punctuation on a word ends the run there and
    stays on the merged token. "oh" counts as zero only in runs with 2+ other digits.
    """
    words = segment["words"]
    out: list[dict] = []
    text = segment["text"]
    i = 0
    while i < len(words):
        j, digits, plain = i, "", 0
        while j < len(words):
            m = _DIGIT_WORD.match(words[j]["word"])
            d = _DIGITS.get(m.group(1).lower()) if m else None
            if d is None:
                break
            digits += d
            plain += m.group(1).lower() != "oh"
            j += 1
            if m.group(2):
                break
        if j - i >= 3 and plain >= 2:
            run = words[i:j]
            merged = digits + _DIGIT_WORD.match(run[-1]["word"]).group(2)
            text = text.replace(" ".join(w["word"] for w in run), merged, 1)
            out.append({**run[0], "end": run[-1]["end"], "word": merged,
                        "score": min(w["score"] for w in run)})
            i = j
        else:
            out.append(words[i])
            i += 1
    return {**segment, "text": text, "words": out}


def has_content(text: str) -> bool:
    return any(ch.isalnum() for ch in text)


def paragraphs(segments: list[dict], gap: float = 2.0, max_chars: int = 700) -> str:
    """Merge segments into readable paragraphs, breaking on long pauses."""
    out: list[str] = []
    current: list[str] = []
    prev_end: float | None = None

    for seg in segments:
        text = seg["text"]
        if not text:
            continue
        too_long = sum(len(p) for p in current) > max_chars
        if current and (too_long or (prev_end is not None and seg["start"] - prev_end > gap)):
            out.append(" ".join(current))
            current = []
        current.append(text)
        prev_end = seg["end"]

    if current:
        out.append(" ".join(current))
    return "\n\n".join(out).strip()


# --- writers -------------------------------------------------------------

def write(path: Path, content: str) -> Path:
    """Write atomically, so an interrupted run never leaves a half-written file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)
    hide(path)
    return path


def hide(path: Path) -> None:
    """Finder does not show the results that only programs read. They stay in place (Cmd+Shift+. shows them)."""
    if path.suffix not in (".json", ".rttm") or not hasattr(os, "chflags"):
        return
    with contextlib.suppress(OSError):   # some external disks cannot store this mark
        flags = path.stat().st_flags
        if not flags & stat.UF_HIDDEN:
            os.chflags(path, flags | stat.UF_HIDDEN)


def write_json(path: Path, payload: dict[str, Any]) -> Path:
    return write(path, json.dumps(payload, ensure_ascii=False, indent=2))


def write_srt(path: Path, cues: list[dict], speaker_prefix: bool = False) -> Path:
    blocks = []
    for i, cue in enumerate((c for c in cues if c["text"]), start=1):
        label = f"{cue['speaker']}: " if speaker_prefix else ""
        blocks.append(
            f"{i}\n{timestamp(cue['start'])} --> {timestamp(cue['end'])}\n{label}{cue['text']}"
        )
    return write(path, "\n\n".join(blocks) + "\n")


def write_vtt(path: Path, cues: list[dict]) -> Path:
    blocks = [
        f"{timestamp(c['start'], comma=False)} --> {timestamp(c['end'], comma=False)}\n{c['text']}"
        for c in cues if c["text"]
    ]
    return write(path, "WEBVTT\n\n" + "\n\n".join(blocks) + "\n")


def write_speaker_text(path: Path, utterances: list[dict], timestamps: bool = False) -> Path:
    lines = []
    for utt in utterances:
        prefix = f"[{clock(utt['start'])}] " if timestamps else ""
        lines.append(f"{prefix}{utt['speaker']}: {utt['text']}")
    return write(path, "\n\n".join(lines) + "\n")


def write_rttm(path: Path, turns: list[dict], uri: str) -> Path:
    uri = "_".join(uri.split())   # spaces separate the columns
    lines = [
        f"SPEAKER {uri} 1 {t['start']:.3f} {t['end'] - t['start']:.3f} "
        f"<NA> <NA> {t['speaker']} <NA> <NA>"
        for t in turns
    ]
    return write(path, "\n".join(lines) + "\n")
