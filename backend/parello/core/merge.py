"""Assign speakers to transcript words and regroup them into utterances.

Words rather than segments: labelling whole ASR segments smears a fast
back-and-forth exchange onto one speaker, because a single ASR segment
routinely spans a turn boundary.
"""

from __future__ import annotations

import bisect
import logging
import math
from typing import Optional

from . import formats

log = logging.getLogger(__name__)


def transcript_units(segments: list[dict]) -> tuple[list[dict], bool]:
    """Flatten to the finest available unit: words if present, else segments."""
    units: list[dict] = []
    word_level = False

    for seg_index, seg in enumerate(segments):
        live_ids = [value for value in (seg.get("live_segment_ids") or [])
                    if isinstance(value, (str, int)) and not isinstance(value, bool)]
        words = [w for w in (seg.get("words") or [])
                 if w.get("start") is not None and w.get("end") is not None]
        if words:
            word_level = True
            for word in words:
                units.append({"start": float(word["start"]), "end": float(word["end"]),
                              "text": str(word.get("word", "")).strip(), "segment": seg_index,
                              "live_segment_ids": live_ids})
        elif seg.get("text"):
            units.append({"start": float(seg.get("start", 0.0)), "end": float(seg.get("end", 0.0)),
                          "text": str(seg["text"]).strip(), "segment": seg_index,
                          "live_segment_ids": live_ids})
    return units, word_level


def link_live_segments(final_segments: list[dict], live_segments: list[dict]) -> list[dict]:
    """Link final transcript segments to overlapping live draft evidence."""
    linked = []
    for final in final_segments:
        start, end = final.get("start"), final.get("end")
        row = dict(final)
        valid_final = (
            isinstance(start, (int, float)) and not isinstance(start, bool)
            and isinstance(end, (int, float)) and not isinstance(end, bool)
            and math.isfinite(start) and math.isfinite(end) and end > start
        )
        source_ids = []
        if valid_final:
            for live in live_segments:
                if not isinstance(live, dict):
                    continue
                live_start, live_end, live_id = live.get("start"), live.get("end"), live.get("id")
                valid_live = (
                    isinstance(live_start, (int, float)) and not isinstance(live_start, bool)
                    and isinstance(live_end, (int, float)) and not isinstance(live_end, bool)
                    and math.isfinite(live_start) and math.isfinite(live_end)
                    and live_end > live_start
                    and isinstance(live_id, (str, int)) and not isinstance(live_id, bool)
                )
                if (valid_live and min(end, live_end) > max(start, live_start)
                        and live_id not in source_ids):
                    source_ids.append(live_id)
        if source_ids:
            row["live_segment_ids"] = source_ids
        linked.append(row)
    return linked


class TurnIndex:
    """Sorted turn lookup: binary search plus a bounded backward scan.

    A linear scan per word is O(words x turns), which on a two-hour meeting is
    tens of millions of comparisons. `prefix_max_end` lets the backward scan
    stop as soon as no earlier turn can still reach the word.
    """

    def __init__(self, turns: list[dict]):
        self.turns = turns
        self.starts = [t["start"] for t in turns]
        self.prefix_max_end: list[float] = []
        running = float("-inf")
        for turn in turns:
            running = max(running, turn["end"])
            self.prefix_max_end.append(running)

    def assign(self, unit: dict, max_gap: float) -> Optional[str]:
        """Pick the turn with the most temporal overlap; else the nearest one."""
        best_speaker, best_overlap = None, 0.0
        nearest_speaker, nearest_gap = None, float("inf")
        floor = unit["start"] - max_gap

        hi = bisect.bisect_left(self.starts, unit["end"])
        for i in range(hi - 1, -1, -1):
            if self.prefix_max_end[i] < floor:
                break
            turn = self.turns[i]
            overlap = min(unit["end"], turn["end"]) - max(unit["start"], turn["start"])
            if overlap > best_overlap:
                best_speaker, best_overlap = turn["speaker"], overlap
            elif best_speaker is None:
                gap = max(turn["start"] - unit["end"], unit["start"] - turn["end"], 0.0)
                if gap < nearest_gap:
                    nearest_speaker, nearest_gap = turn["speaker"], gap

        if best_speaker is None and hi < len(self.turns):
            # Turns are sorted by start, so the first one starting after the
            # word is the closest of everything that follows.
            turn = self.turns[hi]
            gap = max(turn["start"] - unit["end"], 0.0)
            if gap < nearest_gap:
                nearest_speaker, nearest_gap = turn["speaker"], gap

        if best_speaker is not None:
            return best_speaker
        return nearest_speaker if nearest_gap <= max_gap else None


def names_by_time(rows: list[dict], earlier: list[dict]) -> dict[str, str]:
    """The name each voice in `rows` had for the longest time in an earlier transcript of the same audio.

    A line that somebody gave to another person says who spoke it, not whose voice it is. It counts
    a tenth, so that it decides only for a voice that has no other lines.
    """
    # ponytail: every line against every earlier line, about a second for a four-hour meeting.
    earlier = [r for r in earlier if isinstance(r.get("start"), (int, float)) and isinstance(r.get("end"), (int, float))]
    seconds: dict[str, dict[str, float]] = {}
    for row in rows:
        for old in earlier:
            shared = min(row["end"], old["end"]) - max(row["start"], old["start"])
            if shared > 0:
                names = seconds.setdefault(row["speaker"], {})
                names[old["speaker"]] = names.get(old["speaker"], 0.0) + shared * (0.1 if old.get("corrected") else 1)
    return {voice: max(names, key=names.get) for voice, names in seconds.items()}


def smooth(units: list[dict]) -> int:
    """Flip lone one-unit speaker islands back to their neighbours.

    Word-level assignment flickers around turn boundaries: a single short word
    lands in the adjacent speaker's turn. If the units on both sides agree and
    disagree with this one, the island is noise.
    """
    flipped = 0
    for i in range(1, len(units) - 1):
        prev, cur, nxt = units[i - 1], units[i], units[i + 1]
        if (cur["speaker"] != prev["speaker"]
                and prev["speaker"] == nxt["speaker"]
                and prev["speaker"] is not None
                and cur["end"] - cur["start"] < 1.0):
            cur["speaker"] = prev["speaker"]
            flipped += 1
    return flipped


def fill_unknown(units: list[dict]) -> None:
    """Units outside every turn inherit from the nearest labelled neighbour."""
    last: Optional[str] = None
    for unit in units:
        if unit["speaker"] is None:
            unit["speaker"] = last
        else:
            last = unit["speaker"]

    following: Optional[str] = None
    for unit in reversed(units):
        if unit["speaker"] is None:
            unit["speaker"] = following
        else:
            following = unit["speaker"]


def build_utterances(units: list[dict], split_gap: float) -> list[dict]:
    grouped: list[dict] = []
    for unit in units:
        speaker = unit["speaker"] or "SPEAKER_UNKNOWN"
        if grouped:
            last = grouped[-1]
            if last["speaker"] == speaker and unit["start"] - last["end"] <= split_gap:
                last["pieces"].append(unit["text"])
                last["end"] = max(last["end"], unit["end"])
                last["live_segment_ids"].extend(
                    value for value in unit.get("live_segment_ids", [])
                    if value not in last["live_segment_ids"]
                )
                continue
        grouped.append({"speaker": speaker, "start": unit["start"],
                        "end": unit["end"], "pieces": [unit["text"]],
                        "live_segment_ids": list(unit.get("live_segment_ids", []))})

    utterances = []
    for utt in grouped:
        text = formats.join_words(utt["pieces"])
        if not formats.has_content(text):
            continue
        row = {"speaker": utt["speaker"], "start": round(utt["start"], 3),
               "end": round(utt["end"], 3), "text": text}
        if utt["live_segment_ids"]:
            row["live_segment_ids"] = utt["live_segment_ids"]
        utterances.append(row)
    return utterances


def merge(transcript: dict, turns: list[dict], max_gap: float = 2.0,
          split_gap: float = 1.5, smoothing: bool = True) -> list[dict]:
    units, word_level = transcript_units(transcript["segments"])
    if not units:
        raise RuntimeError("The transcript has no usable segments to label.")

    log.info("Merging %d %s against %d speaker turns",
             len(units), "words" if word_level else "segments", len(turns))
    if not word_level:
        log.warning("Transcript has no word timestamps; speaker boundaries will be segment-coarse.")

    index = TurnIndex(turns)
    for unit in units:
        unit["speaker"] = index.assign(unit, max_gap)

    unlabelled = sum(1 for u in units if u["speaker"] is None)
    if unlabelled:
        log.info("%d unit(s) fell outside every speaker turn; inheriting from neighbours", unlabelled)

    if word_level and smoothing:
        flipped = smooth(units)
        if flipped:
            log.info("Smoothed %d single-word speaker flicker(s)", flipped)

    fill_unknown(units)
    return build_utterances(units, split_gap)
