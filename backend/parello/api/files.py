"""Filesystem access for the routes, with the containment checks in one place.

Every path that reaches disk is resolved and checked to be inside the
directory the job owns, so a crafted filename cannot read or delete anything
else.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Optional

from fastapi import HTTPException

from ..jobs import Job

log = logging.getLogger(__name__)

MAX_TEXT_PREVIEW = 4_000_000


def reserve_path(directory: Path, filename: str) -> Path:
    """Claim a free filename, keeping the original where possible.

    The file is *created* here, exclusively, rather than merely checked for:
    two uploads of the same name arriving together would otherwise both see it
    free and the second would overwrite the first mid-write.
    """
    directory.mkdir(parents=True, exist_ok=True)
    stem, suffix = Path(filename).stem, Path(filename).suffix
    for n in range(1, 1000):
        candidate = directory / (filename if n == 1 else f"{stem}-{n}{suffix}")
        try:
            candidate.touch(exist_ok=False)
            return candidate
        except FileExistsError:
            continue
    raise HTTPException(409, "Too many uploads share this filename; rename the file.")


def output_file(job: Job, name: str) -> Path:
    if not job.out_dir:
        raise HTTPException(404, "This recording has no files.")
    base = Path(job.out_dir).resolve()
    target = (base / name).resolve()
    # A run's output directory is flat, so requiring the *immediate* parent
    # to match rejects `../` and any nested path outright.
    if target.parent != base or not target.is_file():
        raise HTTPException(404, "No such file.")
    return target


def read_result_json(path: Path) -> Optional[dict]:
    """Parse one of a job's own JSON results, or None if it is unusable.

    A run killed mid-write, or a file edited by hand, must degrade to "no
    transcript to show" rather than a 500 on every poll of the job -- but
    that is a corrupt-file problem, not a missing-file one. Callers like
    `read_transcript`'s fallback chain and the brief route's "no brief yet"
    check call this on a path they *expect* often won't exist, so a missing
    file returns None quietly; only a file that exists but won't parse is
    worth a warning.
    """
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        log.warning("Could not read %s: %s", path.name, exc)
        return None
    return data if isinstance(data, dict) else None


def is_line(row: object) -> bool:
    """A result row the UI can render: it needs a numeric span to seek to."""
    return (isinstance(row, dict)
            and isinstance(row.get("start"), (int, float))
            and isinstance(row.get("end"), (int, float)))


def read_transcript(out_dir: Optional[Path], stem: str,
                    draft_path: Optional[Path] = None, *, include_speakers: bool = True) -> dict:
    """The structured final transcript, falling back to a saved live draft.

    Shared by the `/transcript` route (what the Reader renders) and the
    brief generator (what gets sent to the model) -- both want the same
    "most specific result available" fallback, and only one of them should
    know that fallback order.
    """
    from ..core import relabel   # deferred: keeps api/files.py free of a
                                  # core import for every other caller

    empty = {"kind": "none", "lines": [], "speakers": []}

    def live_ids(row: dict) -> list[str]:
        values = row.get("live_segment_ids", [])
        return [value for value in values if isinstance(value, str)] if isinstance(values, list) else []

    if out_dir is not None:
        data = read_result_json(out_dir / f"{stem}.diarized.json") if include_speakers else None
        if data is not None:
            lines = []
            # `index` is the row's place among labelled utterances: what the
            # single-line speaker edit addresses.
            for index, utterance in enumerate(relabel.labelled_rows(data, "utterances")):
                if not is_line(utterance):
                    continue
                line = {"start": utterance["start"], "end": utterance["end"],
                        "speaker": utterance["speaker"], "text": utterance["text"],
                        "index": index}
                provenance_ids = live_ids(utterance)
                if provenance_ids:
                    line["live_segment_ids"] = provenance_ids
                lines.append(line)
            return {"kind": "diarized", "lines": lines,
                    "speakers": relabel.current_speakers(out_dir, stem),
                    "speaker_edits": relabel.has_edits(out_dir, stem),
                    "language": data.get("language")}

        data = read_result_json(out_dir / f"{stem}.json")
        if data is not None:
            lines = []
            for segment in data.get("segments", []):
                if not is_line(segment) or not segment.get("text"):
                    continue
                line = {"start": segment["start"], "end": segment["end"],
                        "speaker": None, "text": segment["text"]}
                provenance_ids = live_ids(segment)
                if provenance_ids:
                    line["live_segment_ids"] = provenance_ids
                lines.append(line)
            return {"kind": "plain", "lines": lines, "speakers": [],
                    "language": data.get("language")}

    draft_candidates = []
    if out_dir is not None:
        draft_candidates.append(out_dir / f"{stem}.live.json")
    if draft_path is not None and draft_path not in draft_candidates:
        draft_candidates.append(draft_path)
    for candidate in draft_candidates:
        data = read_result_json(candidate)
        if data is None:
            continue
        segments = data.get("segments", [])
        lines = [{"start": s["start"], "end": s["end"],
                  "speaker": s.get("speaker") if isinstance(s.get("speaker"), str) else None,
                  "text": s["text"]}
                 for s in segments if is_line(s) and isinstance(s.get("text"), str) and s.get("text")]
        speakers = list(dict.fromkeys(line["speaker"] for line in lines if line["speaker"]))
        if lines:
            return {"kind": "draft", "lines": lines, "speakers": speakers,
                    "language": data.get("language"), "file_name": candidate.name}

    if out_dir is not None and include_speakers:
        data = read_result_json(out_dir / f"{stem}.speakers.json")
        if data is not None:
            lines = [{"start": t["start"], "end": t["end"], "speaker": t["speaker"], "text": ""}
                     for t in data.get("turns", []) if is_line(t)]
            return {"kind": "turns", "lines": lines,
                    "speakers": relabel.current_speakers(out_dir, stem)}

    return empty


def read_live_transcript(job: Job, input_dir: Path) -> Optional[dict]:
    """Read the saved streaming draft before or after the worker moves it.

    Resolve only the job's expected flat filename under its input/output
    folder; never trust a path from the request.
    """
    stem = Path(job.source).stem
    if not stem:
        return None
    filename = f"{stem}.live.json"
    roots = [input_dir]
    if job.out_dir:
        roots.insert(0, Path(job.out_dir))

    candidates = [(root.resolve() / filename).resolve() for root in roots]
    if job.live_transcript_path:
        explicit = Path(job.live_transcript_path).resolve()
        allowed_parents = {input_dir.resolve()}
        if job.out_dir:
            allowed_parents.add(Path(job.out_dir).resolve())
        if explicit.parent in allowed_parents and explicit not in candidates:
            candidates.append(explicit)

    for target in candidates:
        data = read_result_json(target)
        if data is None or not isinstance(data.get("segments"), list):
            continue
        lines = []
        for segment in data["segments"]:
            if not is_line(segment) or not isinstance(segment.get("text"), str):
                continue
            text = segment["text"].strip()
            if not text:
                continue
            speaker = segment.get("speaker")
            lines.append({
                "start": segment["start"],
                "end": segment["end"],
                "speaker": speaker if isinstance(speaker, str) else None,
                "text": text,
            })
        result = {"kind": "live", "lines": lines, "speakers": []}
        if isinstance(data.get("language"), str):
            result["language"] = data["language"]
        if target.name != filename:
            result["file_name"] = target.name
        return result
    return None
