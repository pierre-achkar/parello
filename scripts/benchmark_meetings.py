"""Validate and score a locally held, consented meeting benchmark corpus.

Audio and reference annotations stay outside Git. The runner never downloads a
model and writes only aggregate metrics and pseudonymous meeting IDs.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import importlib.metadata
import json
import math
import os
import platform
import re
import resource
import statistics
import subprocess
import tempfile
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable


LANGUAGES = {"en", "de", "en-de"}
SPLITS = {"development", "held_out"}
REQUIRED_SCENARIOS = {"room", "remote", "overlap", "interruptions", "code-switch"}
ALLOWED_SCENARIOS = REQUIRED_SCENARIOS | {"noise", "synthetic", "technical"}
_NON_WORD = re.compile(r"[^\w']+", flags=re.UNICODE)
LIVE_DRAIN_TIMEOUT_S = 60.0
LIVE_POLL_INTERVAL_S = 0.05


def _reject_json_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON number is not allowed: {value}")


def _read_json(path: Path, description: str) -> Any:
    try:
        return json.loads(
            path.read_text(encoding="utf-8"),
            parse_constant=_reject_json_constant,
        )
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"could not read {description}: {type(exc).__name__}") from exc


def _finite_number(value: object, field: str, meeting_id: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{meeting_id}: {field} must be a finite number")
    try:
        number = float(value)
    except (OverflowError, ValueError) as exc:
        raise ValueError(f"{meeting_id}: {field} must be a finite number") from exc
    if not math.isfinite(number):
        raise ValueError(f"{meeting_id}: {field} must be a finite number")
    return number


def _peak_rss_bytes() -> int:
    peak = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return peak if platform.system() == "Darwin" else peak * 1024


def _harness_revision() -> dict[str, str | bool | None]:
    """Record the source commit and whether local edits were present at run time."""
    repo_root = Path(__file__).resolve().parents[1]
    try:
        head = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout.strip()
        status = subprocess.run(
            ["git", "status", "--porcelain"],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return {"git_head": None, "working_tree_dirty": None}
    return {"git_head": head, "working_tree_dirty": bool(status.strip())}


def _sysctl_value(name: str) -> str | None:
    if platform.system() != "Darwin":
        return None
    try:
        result = subprocess.run(
            ["sysctl", "-n", name], check=True, capture_output=True, text=True, timeout=2,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    value = result.stdout.strip()
    return value or None


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _public_meeting_id(identifier: str) -> str:
    return f"m-{hashlib.sha256(identifier.encode('utf-8')).hexdigest()[:16]}"


def _tokens(text: str) -> list[str]:
    normalized = unicodedata.normalize("NFKC", text).casefold()
    return [token for token in _NON_WORD.sub(" ", normalized).split() if token]


def _edit_distance(left: list[str], right: list[str]) -> int:
    """Return exact Levenshtein distance with the optimized RapidFuzz kernel."""
    try:
        from rapidfuzz.distance import Levenshtein
    except ImportError as exc:
        raise RuntimeError(
            "meeting benchmark scoring requires RapidFuzz; install with `pip install -e '.[benchmark]'`"
        ) from exc
    return int(Levenshtein.distance(left, right))


def score_text(reference: str, hypothesis: str) -> dict[str, int | float | None]:
    """Return case/punctuation-normalized WER and CER counts for one meeting."""
    reference_words, hypothesis_words = _tokens(reference), _tokens(hypothesis)
    reference_chars = list(" ".join(reference_words))
    hypothesis_chars = list(" ".join(hypothesis_words))
    word_errors = _edit_distance(reference_words, hypothesis_words)
    char_errors = _edit_distance(reference_chars, hypothesis_chars)
    return {
        "wer": word_errors / len(reference_words) if reference_words else None,
        "cer": char_errors / len(reference_chars) if reference_chars else None,
        "word_errors": word_errors,
        "reference_words": len(reference_words),
        "character_errors": char_errors,
        "reference_characters": len(reference_chars),
    }


def _hypothesis_for_annotation(
    *,
    reference_segments: list[dict[str, Any]],
    hypothesis_text: str,
    hypothesis_segments: object,
    duration_s: float,
    annotated_duration_s: float,
) -> str:
    """Exclude recognized speech outside a meeting's annotated time windows."""
    if annotated_duration_s >= duration_s:
        return hypothesis_text
    if not isinstance(hypothesis_segments, list):
        raise ValueError("partial annotation scoring requires timed hypothesis segments")

    intervals = sorted(
        (float(segment["start"]), float(segment["end"]))
        for segment in reference_segments
    )
    merged_intervals: list[tuple[float, float]] = []
    for start, end in intervals:
        if merged_intervals and start <= merged_intervals[-1][1]:
            previous_start, previous_end = merged_intervals[-1]
            merged_intervals[-1] = (previous_start, max(previous_end, end))
        else:
            merged_intervals.append((start, end))
    selected: list[tuple[float, str]] = []
    for segment in hypothesis_segments:
        if not isinstance(segment, dict):
            raise ValueError("hypothesis segments must be timed objects")
        words = segment.get("words")
        if isinstance(words, list) and words:
            for word in words:
                if not isinstance(word, dict):
                    raise ValueError("hypothesis words must be timed objects")
                text = word.get("word", word.get("text"))
                if not isinstance(text, str) or not text.strip():
                    continue
                start = _finite_number(word.get("start"), "hypothesis word start", "benchmark")
                end = _finite_number(word.get("end"), "hypothesis word end", "benchmark")
                if end <= start:
                    raise ValueError("hypothesis word end must follow its start")
                midpoint = (start + end) / 2
                if any(left <= midpoint <= right for left, right in merged_intervals):
                    selected.append((start, text.strip()))
            continue

        text = segment.get("text")
        if not isinstance(text, str) or not text.strip():
            continue
        start = _finite_number(segment.get("start"), "hypothesis segment start", "benchmark")
        end = _finite_number(segment.get("end"), "hypothesis segment end", "benchmark")
        if end <= start:
            raise ValueError("hypothesis segment end must follow its start")
        if any(start >= left and end <= right for left, right in merged_intervals):
            selected.append((start, text.strip()))
        elif any(start < right and end > left for left, right in merged_intervals):
            raise ValueError(
                "partial annotation scoring cannot safely score a hypothesis segment that partly overlaps an annotation window without timed words"
            )

    if not selected and hypothesis_text.strip() and not hypothesis_segments:
        raise ValueError("partial annotation scoring requires timed hypothesis segments")
    return " ".join(text for _, text in sorted(selected, key=lambda item: item[0]))


def _annotation(path: Path, duration_s: float, meeting_id: str) -> dict[str, Any]:
    raw = _read_json(path, f"{meeting_id} annotation")
    if (
        not isinstance(raw, dict)
        or not isinstance(raw.get("version"), int)
        or isinstance(raw.get("version"), bool)
        or raw["version"] != 1
        or not isinstance(raw.get("segments"), list)
    ):
        raise ValueError(f"{meeting_id}: annotation must be a v1 object with a segments list")
    segments = raw["segments"]
    if not segments:
        raise ValueError(f"{meeting_id}: annotation must contain at least one segment")
    previous_start = -1.0
    for segment in segments:
        if not isinstance(segment, dict) or not {"start", "end", "speaker", "text"} <= segment.keys():
            raise ValueError(
                f"{meeting_id}: each annotation segment needs start, end, speaker and text"
            )
        start = _finite_number(segment["start"], "segment start", meeting_id)
        end = _finite_number(segment["end"], "segment end", meeting_id)
        if start < 0 or end <= start:
            raise ValueError(
                f"{meeting_id}: segment end must be greater than start and start cannot be negative"
            )
        if start < previous_start:
            raise ValueError(f"{meeting_id}: annotation segments must be ordered by start time")
        previous_start = start
        if end > duration_s + 0.5:
            raise ValueError(f"{meeting_id}: annotation segment exceeds meeting duration")
        if not isinstance(segment["speaker"], str) or not segment["speaker"].strip():
            raise ValueError(f"{meeting_id}: segment speaker must be a pseudonymous nonempty string")
        if not isinstance(segment["text"], str) or not _tokens(segment["text"]):
            raise ValueError(f"{meeting_id}: segment text must contain at least one word")
    facts = raw.get("critical_facts", [])
    if not isinstance(facts, list) or not all(
        isinstance(fact, str) and _tokens(fact) for fact in facts
    ):
        raise ValueError(f"{meeting_id}: critical_facts must be a list of nonempty phrases")
    return {"segments": segments, "critical_facts": facts}


def load_manifest(path: Path) -> list[dict[str, Any]]:
    """Load a local manifest and its annotation files; never read audio bytes."""
    manifest = _read_json(path, "meeting manifest")
    version = manifest.get("version") if isinstance(manifest, dict) else None
    meetings = (
        manifest.get("meetings")
        if isinstance(version, int) and not isinstance(version, bool) and version == 1
        else None
    )
    if not isinstance(meetings, list) or not meetings:
        raise ValueError("manifest must be a nonempty v1 object with a meetings list")

    seen: set[str] = set()
    loaded: list[dict[str, Any]] = []
    required = {
        "id", "audio_path", "audio_sha256", "annotation_path", "annotation_sha256",
        "language", "split", "duration_s",
        "annotated_duration_s", "speaker_count", "speaker_ids", "consented", "license",
        "scenarios",
    }
    for meeting in meetings:
        if not isinstance(meeting, dict) or not required <= meeting.keys():
            raise ValueError("each meeting is missing required metadata fields")
        meeting_id = meeting["id"]
        if not isinstance(meeting_id, str) or not meeting_id.strip():
            raise ValueError("meeting id must be a nonempty pseudonymous string")
        if meeting_id in seen:
            raise ValueError(f"duplicate meeting id: {meeting_id}")
        seen.add(meeting_id)
        if not isinstance(meeting["language"], str) or meeting["language"] not in LANGUAGES:
            raise ValueError(f"{meeting_id}: language must be one of {sorted(LANGUAGES)}")
        if not isinstance(meeting["split"], str) or meeting["split"] not in SPLITS:
            raise ValueError(f"{meeting_id}: split must be one of {sorted(SPLITS)}")
        duration = _finite_number(meeting["duration_s"], "duration_s", meeting_id)
        annotation_duration = _finite_number(
            meeting["annotated_duration_s"], "annotated_duration_s", meeting_id
        )
        if duration <= 0:
            raise ValueError(f"{meeting_id}: duration_s must be positive")
        if annotation_duration < 0 or annotation_duration > duration:
            raise ValueError(
                f"{meeting_id}: annotated_duration_s cannot exceed duration_s or be negative"
            )
        speaker_count = meeting["speaker_count"]
        if (
            isinstance(speaker_count, bool)
            or not isinstance(speaker_count, int)
            or not 2 <= speaker_count <= 6
        ):
            raise ValueError(f"{meeting_id}: speaker_count must be between 2 and 6")
        speaker_ids = meeting["speaker_ids"]
        if (not isinstance(speaker_ids, list) or len(speaker_ids) != speaker_count
                or not all(isinstance(item, str) and item.strip() for item in speaker_ids)
                or len(set(speaker_ids)) != len(speaker_ids)):
            raise ValueError(f"{meeting_id}: speaker_ids must contain one unique pseudonym per speaker")
        if meeting["consented"] is not True:
            raise ValueError(f"{meeting_id}: recording must be explicitly consented")
        if not isinstance(meeting["license"], str) or not meeting["license"].strip():
            raise ValueError(f"{meeting_id}: license must be a nonempty string")
        if not isinstance(meeting["scenarios"], list) or not all(
            isinstance(item, str) and item.strip() for item in meeting["scenarios"]
        ):
            raise ValueError(f"{meeting_id}: scenarios must be a list of nonempty strings")
        if set(meeting["scenarios"]) - ALLOWED_SCENARIOS:
            raise ValueError(f"{meeting_id}: scenarios contain unsupported labels")
        for field in ("audio_path", "annotation_path"):
            if not isinstance(meeting[field], str) or not meeting[field].strip():
                raise ValueError(f"{meeting_id}: {field} must be a nonempty local path")
        for field in ("audio_sha256", "annotation_sha256"):
            checksum = meeting[field]
            if not isinstance(checksum, str) or re.fullmatch(r"[0-9a-f]{64}", checksum) is None:
                raise ValueError(f"{meeting_id}: {field} must be a lowercase SHA-256 checksum")
        audio_file = Path(meeting["audio_path"]).expanduser()
        annotation_file = Path(meeting["annotation_path"]).expanduser()
        if not audio_file.is_absolute():
            audio_file = path.parent / audio_file
        if not annotation_file.is_absolute():
            annotation_file = path.parent / annotation_file
        audio_file, annotation_file = audio_file.resolve(), annotation_file.resolve()
        if not audio_file.is_file():
            raise ValueError(f"{meeting_id}: audio file does not exist")
        if not annotation_file.is_file():
            raise ValueError(f"{meeting_id}: annotation file does not exist")
        if _sha256(audio_file) != meeting["audio_sha256"]:
            raise ValueError(f"{meeting_id}: audio checksum does not match")
        if _sha256(annotation_file) != meeting["annotation_sha256"]:
            raise ValueError(f"{meeting_id}: annotation checksum does not match")
        annotation = _annotation(annotation_file, duration, meeting_id)
        known_speakers = set(speaker_ids)
        if any(segment["speaker"] not in known_speakers for segment in annotation["segments"]):
            raise ValueError(f"{meeting_id}: annotation speaker is missing from speaker_ids")
        loaded.append({
            **meeting,
            "audio_file": audio_file,
            "annotation": annotation,
        })
    return loaded


def validate_launch_corpus(meetings: list[dict[str, Any]]) -> list[str]:
    """Report corpus-level release gaps; a partial dataset is never a pass."""
    issues: list[str] = []
    human_meetings = [item for item in meetings if "synthetic" not in item.get("scenarios", [])]
    held_out = [item for item in human_meetings if item.get("split") == "held_out"]
    if len(held_out) < 12:
        issues.append(f"need at least 12 eligible held_out human meetings; found {len(held_out)}")
    counts = {
        language: sum(item.get("language") == language for item in held_out)
        for language in sorted(LANGUAGES)
    }
    for language, count in counts.items():
        if count < 4:
            issues.append(f"need at least 4 {language} held_out meetings; found {count}")
    total_duration = sum(float(item.get("duration_s", 0)) for item in held_out)
    if total_duration < 6 * 60 * 60:
        issues.append(f"need at least 6 hours of eligible held_out audio; found {total_duration / 3600:.2f} hours")
    annotated_duration = sum(float(item.get("annotated_duration_s", 0)) for item in held_out)
    if annotated_duration < 90 * 60:
        issues.append(f"need at least 90 eligible held_out annotated minutes; found {annotated_duration / 60:.1f} minutes")
    if max((float(item.get("duration_s", 0)) for item in held_out), default=0) < 2 * 60 * 60:
        issues.append("need one continuous 2-hour eligible held_out recording")
    all_scenarios = {scenario for item in held_out for scenario in item.get("scenarios", [])}
    for scenario in sorted(REQUIRED_SCENARIOS - all_scenarios):
        issues.append(f"missing required held_out scenario: {scenario}")
    speaker_splits: dict[str, set[str]] = {split: set() for split in SPLITS}
    for item in human_meetings:
        speaker_splits.setdefault(item.get("split"), set()).update(item.get("speaker_ids", []))
    if not speaker_splits["development"] or not speaker_splits["held_out"]:
        issues.append("need both development and held_out human speaker splits")
    elif speaker_splits["development"] & speaker_splits["held_out"]:
        issues.append("speaker appears in both development and held_out splits")
    return issues


def _fact_retention(facts: list[str], hypothesis: str) -> dict[str, int | float | None]:
    hypothesis_tokens = _tokens(hypothesis)
    found = 0
    for fact in facts:
        phrase = _tokens(fact)
        if any(hypothesis_tokens[index:index + len(phrase)] == phrase
               for index in range(len(hypothesis_tokens) - len(phrase) + 1)):
            found += 1
    return {
        "retained": found,
        "total": len(facts),
        "rate": found / len(facts) if facts else None,
    }


def _percentile(values: list[float], quantile: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return ordered[max(0, math.ceil(quantile * len(ordered)) - 1)]


def replay_live_chunks(
    session: Any,
    pcm_chunks: Iterable[Any],
    *,
    monotonic: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
    drain_timeout_s: float = LIVE_DRAIN_TIMEOUT_S,
    start_timeout_s: float | None = None,
) -> dict[str, Any]:
    """Replay mono 16 kHz PCM at source pace and measure worker backlog."""
    from parello.core.audio import SAMPLE_RATE

    startup_started = monotonic()
    if start_timeout_s is None:
        session.start()
    else:
        session.start(timeout=start_timeout_s)
    model_ready_s = max(0.0, monotonic() - startup_started)
    replay_started = monotonic()
    total_samples = 0
    chunks_fed = 0
    chunks_processed = 0
    chunk_end_offsets: list[float] = []
    processing_lags: list[float] = []
    pacing_lags: list[float] = []
    work_events: list[tuple[float, int]] = []

    def collect(messages: list[tuple[str, Any]]) -> None:
        nonlocal chunks_processed
        for kind, payload in messages:
            if kind == "error":
                raise RuntimeError("live worker failed during replay")
            if kind != "partial":
                continue
            sequence = payload.get("chunk_sequence")
            if isinstance(sequence, bool) or not isinstance(sequence, int):
                raise ValueError("live worker timing sequence is invalid")
            if sequence != chunks_processed + 1 or sequence > chunks_fed:
                raise ValueError("live worker timing sequence is out of order")
            processed_audio_s = _finite_number(
                payload.get("audio_processed_s"), "audio_processed_s", "live replay"
            )
            emitted_at = _finite_number(
                payload.get("emitted_monotonic_s"), "emitted_monotonic_s", "live replay"
            )
            expected_audio_s = chunk_end_offsets[sequence - 1]
            if abs(processed_audio_s - expected_audio_s) > 1 / SAMPLE_RATE:
                raise ValueError("live worker audio position does not match the replay")
            lag = emitted_at - (replay_started + expected_audio_s)
            if lag < -0.05:
                raise ValueError("live worker timestamp precedes the replayed audio")
            processing_lags.append(max(0.0, lag))
            chunks_processed = sequence
            work_events.append((emitted_at, -1))

    for chunk in pcm_chunks:
        sample_count = len(chunk)
        if sample_count <= 0:
            raise ValueError("live replay chunks must contain audio samples")
        total_samples += sample_count
        audio_end_s = total_samples / SAMPLE_RATE
        chunk_end_offsets.append(audio_end_s)
        deadline = replay_started + audio_end_s
        remaining = deadline - monotonic()
        if remaining > 0:
            sleep(remaining)
        work_events.append((monotonic(), 1))
        session.feed(chunk)
        chunks_fed += 1
        pacing_lags.append(max(0.0, monotonic() - deadline))
        collect(session.poll())

    if total_samples <= 0:
        raise ValueError("live replay audio is empty")

    drain_deadline = monotonic() + drain_timeout_s
    while chunks_processed < chunks_fed:
        messages = session.poll()
        if messages:
            collect(messages)
            continue
        remaining = drain_deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("live worker did not catch up before the replay drain deadline")
        sleep(min(LIVE_POLL_INTERVAL_S, remaining))

    stop_started = monotonic()
    final = session.stop()
    stop_finalization_s = max(0.0, monotonic() - stop_started)
    if not isinstance(final, dict) or not isinstance(final.get("text"), str):
        raise ValueError("live worker returned no final transcript")
    peak_backlog = 0
    pending = 0
    # Count work by event time, not by when the parent happened to poll the
    # output queue. A feed at the same instant as completion is ordered first.
    for _, change in sorted(work_events, key=lambda event: (event[0], -event[1])):
        pending += change
        if pending < 0:
            raise ValueError("live worker completion preceded its audio chunk")
        peak_backlog = max(peak_backlog, pending)

    audio_duration_s = total_samples / SAMPLE_RATE
    replay_wall_s = max(0.0, monotonic() - replay_started)
    return {
        "text": final["text"],
        "segments": final.get("segments") or [],
        "audio_duration_s": audio_duration_s,
        "model_ready_s": model_ready_s,
        "processing_lag_p50_s": statistics.median(processing_lags),
        "processing_lag_p95_s": _percentile(processing_lags, 0.95),
        "processing_lag_max_s": max(processing_lags),
        "replay_pacing_lag_p95_s": _percentile(pacing_lags, 0.95),
        "peak_backlog_chunks": peak_backlog,
        "partial_updates": len(processing_lags),
        "stop_finalization_s": stop_finalization_s,
        "replay_rtf": replay_wall_s / audio_duration_s,
        "segment_count": len(final.get("segments") or []),
        "worker_peak_rss_bytes": final.get("worker_peak_rss_bytes"),
        "parent_peak_rss_bytes": _peak_rss_bytes(),
    }


def _summarize_live(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in results:
        groups.setdefault(row["language"], []).append(row)
    summary = []
    for language, rows in sorted(groups.items()):
        successful = [row for row in rows if row["status"] == "ok"]
        reference_words = sum(row["reference_words"] for row in successful)
        word_errors = sum(row["word_errors"] for row in successful)
        p50_values = [row["processing_lag_p50_s"] for row in successful]
        p95_values = [row["processing_lag_p95_s"] for row in successful]
        summary.append({
            "language": language,
            "meeting_count": len(rows),
            "successful_count": len(successful),
            "wer": word_errors / reference_words if reference_words else None,
            "median_of_meeting_p50_processing_lag_s": (
                statistics.median(p50_values) if p50_values else None
            ),
            "p95_of_meeting_p95_processing_lag_s": _percentile(p95_values, 0.95),
            "peak_backlog_chunks": max(
                (row["peak_backlog_chunks"] for row in successful), default=None
            ),
            "worker_peak_rss_bytes": max(
                (row["worker_peak_rss_bytes"] for row in successful), default=None
            ),
            "parent_peak_rss_bytes": max(
                (row["parent_peak_rss_bytes"] for row in successful), default=None
            ),
            "replay_rtf_p50": statistics.median(
                row["replay_rtf"] for row in successful
            ) if successful else None,
        })
    return summary


def run_live_benchmark(
    meetings: list[dict[str, Any]],
    *,
    replay: Callable[[dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    """Score final live-session output and keep timing evidence transcript-free."""
    results: list[dict[str, Any]] = []
    for meeting in meetings:
        reference_segments = meeting["annotation"]["segments"]
        reference = " ".join(segment["text"].strip() for segment in reference_segments)
        row = {
            "id": _public_meeting_id(meeting["id"]),
            "language": meeting["language"],
            "scenarios": meeting["scenarios"],
            "duration_s": meeting["duration_s"],
        }
        try:
            outcome = replay(meeting)
            text = outcome.get("text")
            if not isinstance(text, str):
                raise ValueError("live replay must return final text")
            scored_text = _hypothesis_for_annotation(
                reference_segments=reference_segments,
                hypothesis_text=text,
                hypothesis_segments=outcome.get("segments"),
                duration_s=float(meeting["duration_s"]),
                annotated_duration_s=float(meeting["annotated_duration_s"]),
            )
            score = score_text(reference, scored_text)
            facts = _fact_retention(meeting["annotation"]["critical_facts"], scored_text)
            numeric_fields = (
                "audio_duration_s",
                "model_ready_s",
                "processing_lag_p50_s",
                "processing_lag_p95_s",
                "processing_lag_max_s",
                "replay_pacing_lag_p95_s",
                "stop_finalization_s",
                "replay_rtf",
            )
            metrics = {
                field: _finite_number(outcome.get(field), field, meeting["id"])
                for field in numeric_fields
            }
            integer_fields = (
                "peak_backlog_chunks",
                "partial_updates",
                "segment_count",
                "worker_peak_rss_bytes",
                "parent_peak_rss_bytes",
            )
            for field in integer_fields:
                value = outcome.get(field)
                if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                    raise ValueError(f"{field} must be a nonnegative integer")
                metrics[field] = value
            row.update({
                "status": "ok",
                **score,
                "critical_facts_retained": facts["retained"],
                "critical_facts_total": facts["total"],
                "critical_fact_retention": facts["rate"],
                **metrics,
            })
        except Exception as exc:
            row.update({"status": "error", "error_type": type(exc).__name__})
        results.append(row)

    successful = sum(row["status"] == "ok" for row in results)
    status = "measured" if successful == len(results) and results else (
        "partial" if successful else "failed"
    )
    return {
        "status": status,
        "reason": (
            "Paced file replay measures ASR processing lag and backlog. "
            "Physical capture and frontend rendering latency are not measured."
        ),
        "results": results,
        "summary_by_language": _summarize_live(results),
    }


def _prepare_live_replayer(backend: str, model: str) -> Callable[[dict[str, Any]], dict[str, Any]]:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from parello.core import audio, live, models

    if backend != "parakeet":
        raise ValueError("live replay currently supports Parello's Parakeet streaming engine only")
    model_path = models.resolve_cached_path(model)
    if model_path is None:
        raise ValueError(
            "selected live model is not already available locally; benchmark does not download models"
        )

    def replay(meeting: dict[str, Any]) -> dict[str, Any]:
        samples = audio.decode(meeting["audio_file"])
        if getattr(samples, "ndim", 1) != 1:
            raise ValueError("live replay decoder must return mono audio")
        options = live.LiveOptions(model=str(model_path), benchmark_timing=True)
        session = live.LiveSession(options)
        chunk_samples = max(1, round(options.chunk_seconds * audio.SAMPLE_RATE))
        chunks = (
            samples[start : start + chunk_samples]
            for start in range(0, len(samples), chunk_samples)
        )
        try:
            return replay_live_chunks(session, chunks, start_timeout_s=live.START_TIMEOUT)
        except BaseException:
            session.cancel()
            raise

    return replay


def _summarize(results: list[dict[str, Any]], *, dimension: str) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for row in results:
        values = row.get(dimension, []) if dimension == "scenarios" else [row.get(dimension)]
        for value in values:
            if isinstance(value, str):
                groups.setdefault(value, []).append(row)
    summary = []
    for category, rows in sorted(groups.items()):
        successful = [row for row in rows if row.get("status") == "ok"]
        words = sum(int(row["reference_words"]) for row in successful)
        chars = sum(int(row["reference_characters"]) for row in successful)
        latencies = [float(row["elapsed_s"]) for row in successful]
        peak_memory = [int(row["peak_rss_bytes"]) for row in successful if row.get("peak_rss_bytes") is not None]
        facts = sum(int(row["critical_facts_total"]) for row in successful)
        retained_facts = sum(int(row["critical_facts_retained"]) for row in successful)
        summary.append({
            dimension[:-1] if dimension.endswith("s") else dimension: category,
            "meeting_count": len(rows),
            "successful_count": len(successful),
            "word_errors": sum(int(row["word_errors"]) for row in successful),
            "reference_words": words,
            "wer": sum(int(row["word_errors"]) for row in successful) / words if words else None,
            "character_errors": sum(int(row["character_errors"]) for row in successful),
            "reference_characters": chars,
            "cer": sum(int(row["character_errors"]) for row in successful) / chars if chars else None,
            "critical_facts_retained": retained_facts,
            "critical_facts_total": facts,
            "critical_fact_retention": retained_facts / facts if facts else None,
            "latency_p50_s": statistics.median(latencies) if latencies else None,
            "latency_p95_s": _percentile(latencies, 0.95),
            "rtf_p50": statistics.median(row["rtf"] for row in successful) if successful else None,
            "process_peak_rss_bytes": max(peak_memory) if peak_memory else None,
        })
    return summary


def _markdown_cell(value: Any) -> str:
    if value is None:
        return "—"
    if isinstance(value, float):
        return f"{value:.4g}"
    return str(value).replace("|", "\\|").replace("\n", " ")


def _markdown_summary(rows: list[dict[str, Any]], label: str) -> list[str]:
    columns = [
        label,
        "Meetings",
        "Succeeded",
        "Failed",
        "WER",
        "CER",
        "Critical facts",
        "p50 latency (s)",
        "p95 latency (s)",
        "p50 RTF",
        "Peak RSS (bytes)",
    ]
    lines = [
        "| " + " | ".join(columns) + " |",
        "| " + " | ".join("---" for _ in columns) + " |",
    ]
    for row in rows:
        meeting_count = int(row["meeting_count"])
        successful_count = int(row["successful_count"])
        values = [
            row.get(label.lower()),
            meeting_count,
            successful_count,
            meeting_count - successful_count,
            row.get("wer"),
            row.get("cer"),
            row.get("critical_fact_retention"),
            row.get("latency_p50_s"),
            row.get("latency_p95_s"),
            row.get("rtf_p50"),
            row.get("process_peak_rss_bytes"),
        ]
        lines.append("| " + " | ".join(_markdown_cell(value) for value in values) + " |")
    if not rows:
        lines.append("| No results | — | — | — | — | — | — | — | — | — | — |")
    return lines


def render_markdown_report(report: dict[str, Any]) -> str:
    """Render aggregate benchmark evidence without paths or transcript text."""
    configuration = report["configuration"]
    corpus = report["corpus_qualification"]
    lines = [
        "# Meeting transcription benchmark report",
        "",
        f"- Offline result status: **{report['offline_result_status']}**",
        f"- Corpus qualification: **{corpus['status']}** ({corpus['meeting_count']} total; "
        f"{corpus['eligible_held_out_human_meeting_count']} eligible held-out human)",
        f"- Generated: {_markdown_cell(report['created_at'])}",
        f"- Backend: {_markdown_cell(configuration['backend'])}",
        f"- Model: {_markdown_cell(configuration['model'])}",
        f"- Model revision: {_markdown_cell(configuration['model_revision'])}",
        "",
        "## Corpus gate",
        "",
    ]
    if corpus["issues"]:
        lines.extend(f"- {_markdown_cell(issue)}" for issue in corpus["issues"])
    else:
        lines.append("- All configured corpus requirements passed.")

    lines.extend(["", "## Environment", ""])
    for name, value in report["environment"].items():
        lines.append(f"- {_markdown_cell(name)}: {_markdown_cell(value)}")

    lines.extend(["", "## By language", ""])
    lines.extend(_markdown_summary(report["summary_by_language"], "Language"))
    lines.extend(["", "## By scenario", ""])
    lines.extend(_markdown_summary(report["summary_by_scenario"], "Scenario"))
    lines.extend(["", "## By split", ""])
    lines.extend(_markdown_summary(report["summary_by_split"], "Split"))

    failures = [row for row in report["results"] if row["status"] != "ok"]
    lines.extend(["", "## Failed cases", ""])
    if failures:
        lines.extend([
            "| Meeting | Language | Split | Error type |",
            "| --- | --- | --- | --- |",
        ])
        for row in failures:
            values = [row["id"], row["language"], row["split"], row["error_type"]]
            lines.append("| " + " | ".join(_markdown_cell(value) for value in values) + " |")
    else:
        lines.append("- No failed cases.")

    lines.extend(["", "## Limits", ""])
    lines.extend(f"- Not measured: {_markdown_cell(item)}" for item in report["not_measured"])
    live = report["live_replay"]
    lines.append(f"- Live replay: **{_markdown_cell(live['status'])}** — {_markdown_cell(live['reason'])}")
    if live.get("summary_by_language"):
        lines.extend([
            "",
            "### Live replay by language",
            "",
            "| Language | Meetings | Succeeded | WER | Median of meeting lag p50s (s) | p95 of meeting lag p95s (s) | Peak pending chunks | Worker peak RSS (bytes) | Parent peak RSS (bytes) | Replay RTF p50 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ])
        for row in live["summary_by_language"]:
            values = [
                row["language"],
                row["meeting_count"],
                row["successful_count"],
                row["wer"],
                row["median_of_meeting_p50_processing_lag_s"],
                row["p95_of_meeting_p95_processing_lag_s"],
                row["peak_backlog_chunks"],
                row["worker_peak_rss_bytes"],
                row["parent_peak_rss_bytes"],
                row["replay_rtf_p50"],
            ]
            lines.append("| " + " | ".join(_markdown_cell(value) for value in values) + " |")
    if report["offline_result_status"] == "blocked":
        lines.extend([
            "",
            "This run is incomplete and cannot select a model. Resolve the listed corpus or run issues, "
            "then repeat offline and live measurements on the qualified corpus.",
        ])
    return "\n".join(lines) + "\n"


def run_benchmark(
    meetings: list[dict[str, Any]],
    *,
    backend: str,
    model: str,
    transcribe: Callable[[dict[str, Any]], dict[str, Any]],
    environment: dict[str, Any],
    model_revision: str | None,
    output_path: Path,
    live_replayer: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    for meeting in meetings:
        annotation = meeting["annotation"]
        reference = " ".join(segment["text"].strip() for segment in annotation["segments"])
        row: dict[str, Any] = {
            "id": _public_meeting_id(meeting["id"]),
            "language": meeting["language"],
            "split": meeting["split"],
            "scenarios": meeting["scenarios"],
            "duration_s": meeting["duration_s"],
            "annotated_duration_s": meeting["annotated_duration_s"],
        }
        try:
            outcome = transcribe(meeting)
            hypothesis = outcome["text"]
            elapsed = _finite_number(outcome["elapsed_s"], "elapsed_s", meeting["id"])
            if not isinstance(hypothesis, str) or elapsed < 0:
                raise ValueError("transcriber must return text and nonnegative elapsed_s")
            peak_rss = outcome.get("peak_rss_bytes")
            if peak_rss is not None and (
                isinstance(peak_rss, bool) or not isinstance(peak_rss, int) or peak_rss < 0
            ):
                raise ValueError("peak_rss_bytes must be a nonnegative integer")
            segment_count = outcome.get("segment_count")
            if segment_count is not None and (
                isinstance(segment_count, bool) or not isinstance(segment_count, int) or segment_count < 0
            ):
                raise ValueError("segment_count must be a nonnegative integer")
            detected_language = outcome.get("detected_language")
            if detected_language is not None and not isinstance(detected_language, str):
                raise ValueError("detected_language must be a string or null")
            scored_hypothesis = _hypothesis_for_annotation(
                reference_segments=annotation["segments"],
                hypothesis_text=hypothesis,
                hypothesis_segments=outcome.get("segments"),
                duration_s=float(meeting["duration_s"]),
                annotated_duration_s=float(meeting["annotated_duration_s"]),
            )
            scores = score_text(reference, scored_hypothesis)
            facts = _fact_retention(annotation["critical_facts"], scored_hypothesis)
            row.update({
                "status": "ok",
                **scores,
                "critical_facts_retained": facts["retained"],
                "critical_facts_total": facts["total"],
                "critical_fact_retention": facts["rate"],
                "elapsed_s": elapsed,
                "rtf": elapsed / meeting["duration_s"],
                "segment_count": segment_count,
                "detected_language": detected_language,
                "peak_rss_bytes": peak_rss,
            })
        except Exception as exc:
            # The report intentionally excludes exception messages, which can
            # contain a path, transcript fragment or other local data.
            row.update({"status": "error", "error_type": type(exc).__name__})
        results.append(row)

    corpus_issues = validate_launch_corpus(meetings)
    live_report = (
        run_live_benchmark(meetings, replay=live_replayer)
        if live_replayer is not None
        else {
            "status": "not_measured",
            "reason": "Pass --live-replay to run a paced replay through Parello's live engine.",
            "results": [],
            "summary_by_language": [],
        }
    )
    local_model_path = Path(model).expanduser()
    model_label = local_model_path.name if local_model_path.is_absolute() or local_model_path.exists() else model
    report = {
        "schema": "meeting-benchmark/v1",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "environment": environment,
        "configuration": {
            "offline_only": True,
            "harness_revision": _harness_revision(),
            "backend": backend,
            "model": model_label,
            "model_revision": model_revision,
            "transcription_options": {
                "language": "per meeting: en, de or auto for en-de",
                "chunk_duration_s": 120,
                "overlap_duration_s": 15,
            },
            "scoring_normalization": "Unicode NFKC, casefold, punctuation separated, whitespace tokenization",
        },
        "corpus_qualification": {
            "status": "qualified" if not corpus_issues else "blocked",
            "meeting_count": len(meetings),
            "eligible_held_out_human_meeting_count": sum(
                item.get("split") == "held_out"
                and "synthetic" not in item.get("scenarios", [])
                for item in meetings
            ),
            "issues": corpus_issues,
        },
        "results": results,
        "summary_by_language": _summarize(results, dimension="language"),
        "summary_by_scenario": _summarize(results, dimension="scenarios"),
        "summary_by_split": _summarize(results, dimension="split"),
        "offline_result_status": (
            "blocked"
            if corpus_issues or any(row["status"] != "ok" for row in results)
            else "measured_offline_only"
        ),
        "not_measured": [
            "first/stable word latency",
            "word timestamp error",
            "speaker DER",
            "physical capture latency",
            "frontend rendering latency",
        ],
        "live_replay": live_report,
        "memory_note": (
            "Peak RSS is process high-water memory, not per-case allocation delta; it may not "
            "include all Metal unified-memory allocations."
        ),
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = output_path.with_suffix(output_path.suffix + ".tmp")
    temporary.write_text(
        json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )
    temporary.replace(output_path)
    markdown_path = output_path.with_suffix(".md")
    markdown_temporary = markdown_path.with_suffix(markdown_path.suffix + ".tmp")
    markdown_temporary.write_text(render_markdown_report(report), encoding="utf-8")
    markdown_temporary.replace(markdown_path)
    return report


def _runtime_version(module_name: str) -> str | None:
    try:
        module = importlib.import_module(module_name)
    except ImportError:
        return None
    version = getattr(module, "__version__", None)
    if version:
        return str(version)
    for distribution in importlib.metadata.packages_distributions().get(module_name, []):
        try:
            return importlib.metadata.version(distribution)
        except importlib.metadata.PackageNotFoundError:
            continue
    return None


def _prepare_transcriber(
    backend: str, model: str
) -> tuple[Callable[[dict[str, Any]], dict[str, Any]], str, dict[str, Any]]:
    # Set offline mode before importing inference libraries. Resolve the model
    # with local_files_only and pass its concrete snapshot path to the pipeline.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from parello.core import models
    from parello.core.pipeline import TranscribeOptions, run_transcription

    if backend != "parakeet":
        raise ValueError("the meeting benchmark supports the parakeet backend only")
    model_path = models.resolve_cached_path(model)
    if model_path is None:
        raise ValueError(
            "selected model is not already available locally; benchmark does not download models"
        )

    def transcribe(meeting: dict[str, Any]) -> dict[str, Any]:
        language = meeting["language"] if meeting["language"] in {"en", "de"} else "auto"
        options = TranscribeOptions(
            backend=backend,
            model=str(model_path),
            language=language,
            formats=(),
        )
        with tempfile.TemporaryDirectory(prefix="parello-meeting-benchmark-") as temporary:
            result = run_transcription(meeting["audio_file"], Path(temporary), options)
        segments = result.payload["segments"]
        return {
            "text": " ".join(
                segment["text"].strip()
                for segment in segments
                if segment.get("text", "").strip()
            ),
            "segments": segments,
            "elapsed_s": result.elapsed,
            "segment_count": len(segments),
            "detected_language": result.payload.get("language"),
            "peak_rss_bytes": _peak_rss_bytes(),
        }

    memory_total = _sysctl_value("hw.memsize")
    return transcribe, model_path.name, {
        "os": platform.system(),
        "os_version": platform.mac_ver()[0] or platform.release(),
        "machine": platform.machine(),
        "cpu_brand": _sysctl_value("machdep.cpu.brand_string"),
        "memory_total_bytes": int(memory_total) if memory_total and memory_total.isdigit() else None,
        "python_version": platform.python_version(),
        "backend_runtime_version": _runtime_version("parakeet_mlx"),
    }


def _detect_macos_power_state() -> str | None:
    if platform.system() != "Darwin":
        return None
    try:
        output = subprocess.run(
            ["pmset", "-g", "ps"],
            check=True,
            capture_output=True,
            text=True,
            timeout=2,
        ).stdout.casefold()
    except (OSError, subprocess.SubprocessError):
        return None
    if "now drawing from 'battery power'" in output:
        return "battery"
    if "now drawing from 'ac power'" in output:
        return "ac"
    return None


def _resolve_power_state(requested: str) -> str:
    """Use macOS's observed power source so benchmark labels cannot be guessed."""
    if platform.system() != "Darwin":
        return requested
    detected = _detect_macos_power_state()
    if requested == "unknown":
        return detected or "unknown"
    if detected is None:
        raise ValueError(
            f"cannot verify --power-state {requested}; macOS power source could not be detected with pmset"
        )
    if requested != detected:
        raise ValueError(
            f"--power-state {requested} does not match detected macOS power state '{detected}'"
        )
    return detected


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True, help="local, consented meeting manifest")
    parser.add_argument("--output", type=Path, required=True, help="privacy-safe JSON report destination")
    parser.add_argument("--backend", help="ASR backend to test; required unless --validate-only")
    parser.add_argument("--model", help="already-cached local model path or Hugging Face model ID")
    parser.add_argument(
        "--power-state",
        choices=("ac", "battery", "unknown"),
        default="unknown",
        help="expected power source; macOS detects it and rejects a mismatch",
    )
    parser.add_argument("--thermal-state", choices=("nominal", "hot", "unknown"), default="unknown")
    parser.add_argument("--cache-state", choices=("cold", "warm", "unknown"), default="unknown")
    parser.add_argument(
        "--live-replay",
        action="store_true",
        help="also replay every meeting at real time through Parello's Parakeet live engine",
    )
    parser.add_argument(
        "--validate-only",
        action="store_true",
        help="validate assets and corpus gates without running ASR",
    )
    args = parser.parse_args(argv)
    try:
        args.power_state = _resolve_power_state(args.power_state)
    except ValueError as exc:
        parser.error(str(exc))

    try:
        meetings = load_manifest(args.manifest)
    except ValueError as exc:
        parser.error(str(exc))
    corpus_issues = validate_launch_corpus(meetings)
    if args.validate_only:
        if args.live_replay:
            parser.error("--live-replay cannot be combined with --validate-only")
        print(json.dumps({
            "manifest_valid": True,
            "meeting_count": len(meetings),
            "corpus_qualification": "qualified" if not corpus_issues else "blocked",
            "issues": corpus_issues,
        }, ensure_ascii=False, indent=2))
        return 0
    if not args.backend or not args.model:
        parser.error("--backend and --model are required unless --validate-only is used")
    try:
        transcribe, model_revision, environment = _prepare_transcriber(args.backend, args.model)
        live_replayer = (
            _prepare_live_replayer(args.backend, args.model)
            if args.live_replay
            else None
        )
        environment.update({
            "power_state": args.power_state,
            "thermal_state": args.thermal_state,
            "cache_state": args.cache_state,
        })
        report = run_benchmark(
            meetings,
            backend=args.backend,
            model=args.model,
            transcribe=transcribe,
            environment=environment,
            model_revision=model_revision,
            output_path=args.output,
            live_replayer=live_replayer,
        )
    except (ImportError, RuntimeError, ValueError) as exc:
        parser.error(str(exc))
    print(json.dumps({
        "output": str(args.output),
        "corpus_qualification": report["corpus_qualification"]["status"],
        "summary_by_language": report["summary_by_language"],
        "live_replay_status": report["live_replay"]["status"],
        "live_replay_summary_by_language": report["live_replay"]["summary_by_language"],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
