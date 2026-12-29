"""Rename speakers after a run, and regenerate the affected outputs.

You cannot know who "Speaker 2" is until you have read the transcript, so
requiring names up front is the wrong shape. Everything needed to rename them
afterwards is already in the JSON the pipeline wrote: this rebuilds the text,
subtitle, and RTTM outputs from it, without re-running any model.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
from pathlib import Path
from typing import Optional

from . import formats

log = logging.getLogger(__name__)


def _load(path: Path) -> Optional[dict]:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError, UnicodeDecodeError) as exc:
        log.warning("Could not read %s: %s", path.name, exc)
        return None
    return data if isinstance(data, dict) else None


def labelled_rows(data: Optional[dict], key: str) -> list[dict]:
    """The rows under `key` that actually carry a speaker label.

    Result files are read back from disk, where a run killed mid-write or a
    hand-edited file can leave rows that are not the shape we wrote. Renaming a
    speaker must not fall over on them.
    """
    if not data:
        return []
    rows = data.get(key)
    if not isinstance(rows, list):
        return []
    return [r for r in rows if isinstance(r, dict) and isinstance(r.get("speaker"), str)]


def _first_appearance(rows: list[dict]) -> list[str]:
    seen: list[str] = []
    for row in rows:
        if row["speaker"] not in seen:
            seen.append(row["speaker"])
    return seen


def spoken_rows(out_dir: Path, stem: str) -> list[dict]:
    """Who speaks when, with the names as they are now: the lines, or the turns when there is no text."""
    return (labelled_rows(_load(out_dir / f"{stem}.diarized.json"), "utterances")
            or labelled_rows(_load(out_dir / f"{stem}.speakers.json"), "turns"))


def current_speakers(out_dir: Path, stem: str) -> list[str]:
    """Speaker labels currently used, in order of first appearance."""
    return _first_appearance(spoken_rows(out_dir, stem))


def clean_name(new: str, label: str = "speaker") -> str:
    # split() collapses every run of whitespace, newlines and tabs included,
    # so a name can never carry a line break into the text outputs.
    name = " ".join(str(new).split())
    if not name:
        raise ValueError(f"The new name for {label!r} is empty.")
    if len(name) > 60:
        raise ValueError(f"The new name for {label!r} is too long (max 60 characters).")
    return name


def validate(mapping: dict[str, str], known: list[str], allow_merge: bool = False) -> dict[str, str]:
    """Keep only real renames to known speakers, and reject unusable names.

    Two speakers ending with the same name is a merge: refused unless asked for."""
    clean: dict[str, str] = {}
    for old, new in mapping.items():
        if old not in known:
            raise ValueError(f"{old!r} is not a speaker in this transcript.")
        name = clean_name(new, old)
        if name != old:
            clean[old] = name

    renamed = [clean.get(s, s) for s in known]
    if not allow_merge and len(set(renamed)) != len(renamed):
        raise ValueError("Two speakers would end up with the same name.")
    return clean


_ORIGINALS = ("diarized", "speakers")


def _original(out_dir: Path, stem: str, kind: str) -> Path:
    return out_dir / f"{stem}.{kind}.original.json"


def has_edits(out_dir: Path, stem: str) -> bool:
    return any(_original(out_dir, stem, k).is_file() for k in _ORIGINALS)


def _keep_originals(out_dir: Path, stem: str) -> None:
    """Save the model's labels once, before the first edit. Never overwrites."""
    for kind in _ORIGINALS:
        source, saved = out_dir / f"{stem}.{kind}.json", _original(out_dir, stem, kind)
        if source.is_file() and not saved.exists():
            shutil.copyfile(source, saved)
            formats.hide(saved)


def _save(out_dir: Path, stem: str, utterances: Optional[list[dict]] = None,
          turns: Optional[list[dict]] = None, timestamps: bool = False) -> list[Path]:
    """Write every labelled output from the JSON on disk, with rows replaced if given."""
    written: list[Path] = []
    diarized = _load(out_dir / f"{stem}.diarized.json")
    if diarized:
        if utterances is None:   # restoring: keep the saved JSON byte for byte
            utterances = labelled_rows(diarized, "utterances")
        else:
            diarized["utterances"] = utterances
            written.append(formats.write_json(out_dir / f"{stem}.diarized.json", diarized))
        written.append(formats.write_speaker_text(
            out_dir / f"{stem}.diarized.txt", utterances, timestamps))
        written.append(formats.write_srt(
            out_dir / f"{stem}.diarized.srt", utterances, speaker_prefix=True))

    speakers = _load(out_dir / f"{stem}.speakers.json")
    if speakers:
        if turns is None:
            turns = labelled_rows(speakers, "turns")
        else:
            speakers["turns"] = turns
            speakers["speakers"] = sorted({t["speaker"] for t in turns})
            written.append(formats.write_json(out_dir / f"{stem}.speakers.json", speakers))
        uri = Path(speakers.get("audio", stem)).stem or stem
        written.append(formats.write_rttm(out_dir / f"{stem}.rttm", turns, uri))
    return written


def apply(out_dir: Path, stem: str, mapping: dict[str, str], timestamps: bool = False) -> list[Path]:
    """Rewrite every output that carries a speaker label. Returns the files changed."""
    if not mapping:
        return []
    rename = lambda s: mapping.get(s, s)  # noqa: E731
    _keep_originals(out_dir, stem)
    diarized = _load(out_dir / f"{stem}.diarized.json")
    speakers = _load(out_dir / f"{stem}.speakers.json")
    written = _save(
        out_dir, stem,
        [{**u, "speaker": rename(u["speaker"])} for u in labelled_rows(diarized, "utterances")]
        if diarized else None,
        [{**t, "speaker": rename(t["speaker"])} for t in labelled_rows(speakers, "turns")]
        if speakers else None,
        timestamps)
    log.info("Renamed %d speaker(s); rewrote %d file(s)", len(mapping), len(written))
    return written


def reassign_line(out_dir: Path, stem: str, index: int, speaker: str,
                  timestamps: bool = False) -> list[Path]:
    """Give one utterance (by position among the labelled rows) another speaker.

    The speaker turns under its span are clipped so the span carries the new
    speaker in speakers.json and the RTTM too."""
    name = clean_name(speaker)
    diarized = _load(out_dir / f"{stem}.diarized.json")
    utterances = labelled_rows(diarized, "utterances")
    if not 0 <= index < len(utterances):
        raise ValueError("That line does not exist.")
    target = utterances[index]
    utterances[index] = {**target, "speaker": name, "corrected": True}

    turns = None
    speakers = _load(out_dir / f"{stem}.speakers.json")
    start, end = target.get("start"), target.get("end")
    if speakers and isinstance(start, (int, float)) and isinstance(end, (int, float)):
        turns = []
        for t in labelled_rows(speakers, "turns"):
            ts, te = t.get("start"), t.get("end")
            if not isinstance(ts, (int, float)) or not isinstance(te, (int, float)) \
                    or te <= start or ts >= end:
                turns.append(t)
                continue
            if ts < start:
                turns.append({**t, "end": start})
            if te > end:
                turns.append({**t, "start": end})
        turns.append({"start": start, "end": end, "speaker": name})
        turns.sort(key=lambda t: (t.get("start", 0), t.get("end", 0)))

    _keep_originals(out_dir, stem)
    return _save(out_dir, stem, utterances, turns, timestamps)


def reset(out_dir: Path, stem: str, timestamps: bool = False) -> list[Path]:
    """Restore the saved model labels (names included) and drop the copies."""
    for kind in _ORIGINALS:
        saved = _original(out_dir, stem, kind)
        if saved.is_file():
            os.replace(saved, out_dir / f"{stem}.{kind}.json")
    return _save(out_dir, stem, timestamps=timestamps)
