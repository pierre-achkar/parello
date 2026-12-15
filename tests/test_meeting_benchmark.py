"""Tests for privacy-safe meeting benchmark manifest validation and scoring."""

from __future__ import annotations

import json
import hashlib
import subprocess
import sys
from pathlib import Path

import pytest

from scripts import benchmark_meetings as benchmark
from scripts.benchmark_meetings import (
    load_manifest,
    run_benchmark,
    score_text,
    validate_launch_corpus,
)


def _meeting(tmp_path: Path, *, meeting_id: str = "meeting-01", **overrides):
    audio = tmp_path / f"{meeting_id}.wav"
    audio.write_bytes(b"synthetic placeholder; benchmark tests do not decode it")
    annotation = tmp_path / f"{meeting_id}.json"
    annotation.write_text(json.dumps({
        "version": 1,
        "segments": [
            {"start": 0.0, "end": 1.0, "speaker": "speaker-a", "text": "Guten Morgen."},
        ],
        "critical_facts": ["Guten Morgen"],
    }), encoding="utf-8")
    meeting = {
        "id": meeting_id,
        "audio_path": audio.name,
        "audio_sha256": hashlib.sha256(audio.read_bytes()).hexdigest(),
        "annotation_path": annotation.name,
        "annotation_sha256": hashlib.sha256(annotation.read_bytes()).hexdigest(),
        "language": "de",
        "split": "held_out",
        "duration_s": 60,
        "annotated_duration_s": 30,
        "speaker_count": 2,
        "speaker_ids": ["speaker-a", "speaker-b"],
        "consented": True,
        "license": "explicit participant consent",
        "scenarios": ["room", "remote", "overlap", "interruptions"],
    }
    meeting.update(overrides)
    return meeting


def _write_manifest(path: Path, meetings: list[dict]) -> Path:
    path.write_text(json.dumps({"version": 1, "meetings": meetings}), encoding="utf-8")
    return path


def test_power_state_label_cannot_misreport_macos_battery_as_ac(monkeypatch):
    monkeypatch.setattr(benchmark.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(
        benchmark.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(
            args[0], 0, stdout="Now drawing from 'Battery Power'\n", stderr=""
        ),
    )

    with pytest.raises(ValueError, match="does not match detected macOS power state 'battery'"):
        benchmark._resolve_power_state("ac")


def test_unknown_power_state_uses_detected_macos_source(monkeypatch):
    monkeypatch.setattr(benchmark.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(
        benchmark.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(
            args[0], 0, stdout="Now drawing from 'Battery Power'\n", stderr=""
        ),
    )

    assert benchmark._resolve_power_state("unknown") == "battery"


def test_cli_rejects_macos_power_mismatch_before_reading_manifest(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(benchmark.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(
        benchmark.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(
            args[0], 0, stdout="Now drawing from 'Battery Power'\n", stderr=""
        ),
    )

    with pytest.raises(SystemExit) as exit_info:
        benchmark.main([
            "--manifest", str(tmp_path / "missing.json"),
            "--output", str(tmp_path / "report.json"),
            "--backend", "parakeet",
            "--model", "cached-model",
            "--power-state", "ac",
        ])

    assert exit_info.value.code == 2
    assert "does not match detected macOS power state 'battery'" in capsys.readouterr().err


def test_explicit_power_state_fails_closed_when_macos_source_is_unknown(monkeypatch):
    monkeypatch.setattr(benchmark.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(
        benchmark.subprocess,
        "run",
        lambda *args, **kwargs: subprocess.CompletedProcess(
            args[0], 0, stdout="", stderr=""
        ),
    )

    with pytest.raises(ValueError, match="cannot verify --power-state ac"):
        benchmark._resolve_power_state("ac")


def test_load_manifest_resolves_local_assets_without_exposing_them(tmp_path):
    manifest = _write_manifest(tmp_path / "manifest.json", [_meeting(tmp_path)])

    loaded = load_manifest(manifest)

    assert loaded[0]["audio_file"] == (tmp_path / "meeting-01.wav").resolve()
    assert loaded[0]["annotation"]["segments"][0]["text"] == "Guten Morgen."


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"language": "fr"}, "language must be one of"),
        ({"consented": False}, "must be explicitly consented"),
        ({"license": ""}, "license must be a nonempty string"),
        ({"speaker_count": 1}, "speaker_count must be between 2 and 6"),
        ({"annotated_duration_s": 61}, "cannot exceed duration_s"),
        ({"duration_s": 10**1000}, "must be a finite number"),
        ({"scenarios": ["person-name"]}, "unsupported labels"),
    ],
)
def test_load_manifest_rejects_invalid_meeting_metadata(tmp_path, override, message):
    key, value = next(iter(override.items()))
    manifest = _write_manifest(tmp_path / "manifest.json", [_meeting(tmp_path, **{key: value})])

    with pytest.raises(ValueError, match=message):
        load_manifest(manifest)


def test_load_manifest_rejects_duplicate_ids_and_missing_assets(tmp_path):
    first = _meeting(tmp_path, meeting_id="duplicate")
    manifest = _write_manifest(tmp_path / "manifest.json", [first, first])

    with pytest.raises(ValueError, match="duplicate meeting id"):
        load_manifest(manifest)

    first["id"] = "missing-audio"
    first["audio_path"] = "absent.wav"
    manifest = _write_manifest(tmp_path / "manifest.json", [first])
    with pytest.raises(ValueError, match="audio file does not exist"):
        load_manifest(manifest)


def test_load_manifest_rejects_asset_checksum_mismatch(tmp_path):
    meeting = _meeting(tmp_path)
    (tmp_path / meeting["audio_path"]).write_bytes(b"changed")
    manifest = _write_manifest(tmp_path / "manifest.json", [meeting])

    with pytest.raises(ValueError, match="audio checksum does not match"):
        load_manifest(manifest)


def test_load_manifest_rejects_invalid_annotation_timestamps(tmp_path):
    meeting = _meeting(tmp_path)
    annotation_path = tmp_path / meeting["annotation_path"]
    annotation_path.write_text(json.dumps({"version": 1, "segments": [
        {"start": 5, "end": 4, "speaker": "speaker-a", "text": "invalid"},
    ]}), encoding="utf-8")
    meeting["annotation_sha256"] = hashlib.sha256(annotation_path.read_bytes()).hexdigest()
    manifest = _write_manifest(tmp_path / "manifest.json", [meeting])

    with pytest.raises(ValueError, match="segment end must be greater than start"):
        load_manifest(manifest)


def test_load_manifest_rejects_annotation_speakers_outside_the_meeting(tmp_path):
    meeting = _meeting(tmp_path)
    annotation_path = tmp_path / meeting["annotation_path"]
    annotation_path.write_text(json.dumps({"version": 1, "segments": [
        {"start": 0, "end": 1, "speaker": "unknown-speaker", "text": "Hallo Welt"},
    ]}), encoding="utf-8")
    meeting["annotation_sha256"] = hashlib.sha256(annotation_path.read_bytes()).hexdigest()
    manifest = _write_manifest(tmp_path / "manifest.json", [meeting])

    with pytest.raises(ValueError, match="annotation speaker is missing from speaker_ids"):
        load_manifest(manifest)


def test_score_text_normalizes_case_and_punctuation_and_counts_word_errors():
    exact = score_text("Guten Morgen, Welt!", "guten morgen welt")
    assert exact["wer"] == 0
    assert exact["word_errors"] == 0
    assert exact["reference_words"] == 3

    changed = score_text("one two three four", "one two five four")
    assert changed["word_errors"] == 1
    assert changed["reference_words"] == 4
    assert changed["wer"] == pytest.approx(0.25)
    assert changed["cer"] > 0


def test_score_text_handles_full_meeting_transcript_lengths():
    program = """
import json
from scripts.benchmark_meetings import score_text
words = [\"transcription\"] * 10000
hypothesis = words.copy()
hypothesis[len(hypothesis) // 2] = \"transcriptiom\"
scores = score_text(\" \".join(words), \" \".join(hypothesis))
print(json.dumps(scores))
"""
    completed = subprocess.run(
        [sys.executable, "-c", program],
        cwd=Path(__file__).parents[1],
        capture_output=True,
        text=True,
        timeout=15,
        check=True,
    )
    scores = json.loads(completed.stdout)
    assert scores["word_errors"] == 1
    assert scores["reference_words"] == 10000
    assert scores["character_errors"] == 1


def test_run_benchmark_writes_aggregate_report_without_local_paths_or_transcripts(tmp_path):
    private_id = "private-participant-name"
    manifest = _write_manifest(tmp_path / "manifest.json", [_meeting(tmp_path, meeting_id=private_id)])
    meetings = load_manifest(manifest)
    output = tmp_path / "report.json"

    report = run_benchmark(
        meetings,
        backend="test-backend",
        model="/private/models/private-model-name",
        transcribe=lambda _meeting: {
            "text": "Guten Morgen!",
            "segments": [{"start": 0, "end": 1, "text": "Guten Morgen!", "words": []}],
            "elapsed_s": 2.0,
            "segment_count": 1,
            "detected_language": "de",
        },
        environment={"machine": "arm64"},
        model_revision="revision-123",
        output_path=output,
    )

    serialized = output.read_text(encoding="utf-8")
    readable_report = output.with_suffix(".md").read_text(encoding="utf-8")
    assert report["schema"] == "meeting-benchmark/v1"
    assert report["results"][0]["wer"] == 0
    assert report["results"][0]["id"].startswith("m-")
    assert report["summary_by_language"][0]["latency_p50_s"] == 2
    assert report["summary_by_scenario"][0]["scenario"] == "interruptions"
    assert report["summary_by_scenario"][0]["meeting_count"] == 1
    assert report["corpus_qualification"]["status"] == "blocked"
    assert report["corpus_qualification"]["eligible_held_out_human_meeting_count"] == 1
    assert "git_head" in report["configuration"]["harness_revision"]
    assert "working_tree_dirty" in report["configuration"]["harness_revision"]
    assert str(tmp_path) not in serialized
    assert "Guten Morgen" not in serialized
    assert private_id not in serialized
    assert "private-model-name" in serialized
    assert "Meeting transcription benchmark report" in readable_report
    assert "Corpus qualification: **blocked**" in readable_report
    assert "1 eligible held-out human" in readable_report
    assert "WER" in readable_report
    assert str(tmp_path) not in readable_report
    assert "/private/models/private-model-name" not in readable_report
    assert "Guten Morgen" not in readable_report
    assert private_id not in readable_report


def test_run_benchmark_redacts_transcriber_error_details(tmp_path):
    manifest = _write_manifest(tmp_path / "manifest.json", [_meeting(tmp_path)])
    meetings = load_manifest(manifest)
    output = tmp_path / "report.json"

    def failed_transcription(_meeting):
        raise RuntimeError("private transcript /Users/person/meeting.wav")

    report = run_benchmark(
        meetings,
        backend="test-backend",
        model="test-model",
        transcribe=failed_transcription,
        environment={},
        model_revision="test-revision",
        output_path=output,
    )

    assert report["results"][0] == {
        "id": report["results"][0]["id"],
        "language": "de",
        "split": "held_out",
        "scenarios": ["room", "remote", "overlap", "interruptions"],
        "duration_s": 60,
        "annotated_duration_s": 30,
        "status": "error",
        "error_type": "RuntimeError",
    }
    assert "private transcript" not in output.read_text(encoding="utf-8")
    assert "/Users/person" not in output.read_text(encoding="utf-8")
    readable_report = output.with_suffix(".md").read_text(encoding="utf-8")
    assert "RuntimeError" in readable_report
    assert "private transcript" not in readable_report
    assert "/Users/person" not in readable_report


def test_replay_live_chunks_paces_audio_and_measures_worker_lag():
    replay = getattr(benchmark, "replay_live_chunks", None)
    assert callable(replay), "the benchmark needs an opt-in real-time replay path"

    class Clock:
        now = 0.0

        def monotonic(self):
            return self.now

        def sleep(self, seconds):
            self.now += seconds

    clock = Clock()

    class Session:
        def __init__(self):
            self.sequence = 0
            self.processed_s = 0.0
            self.pending = []
            self.feed_times = []

        def start(self):
            return {"backend": "parakeet", "model": "fixture"}

        def feed(self, chunk):
            self.feed_times.append(clock.now)
            self.sequence += 1
            self.processed_s += len(chunk) / 16_000
            clock.now += 0.2
            self.pending.append(("partial", {
                "chunk_sequence": self.sequence,
                "audio_processed_s": self.processed_s,
                "emitted_monotonic_s": clock.now,
            }))

        def poll(self):
            pending, self.pending = self.pending, []
            return pending

        def stop(self):
            clock.now += 0.1
            return {"text": "Guten Morgen", "segments": []}

    session = Session()
    result = replay(
        session,
        ([0.0] * 16_000 for _ in range(2)),
        monotonic=clock.monotonic,
        sleep=clock.sleep,
    )

    assert session.feed_times == pytest.approx([1.0, 2.0])
    assert result["audio_duration_s"] == pytest.approx(2.0)
    assert result["processing_lag_p50_s"] == pytest.approx(0.2)
    assert result["processing_lag_p95_s"] == pytest.approx(0.2)
    assert result["peak_backlog_chunks"] == 1
    assert result["partial_updates"] == 2
    assert result["stop_finalization_s"] == pytest.approx(0.1)
    assert result["text"] == "Guten Morgen"


def test_replay_live_chunks_does_not_count_completed_work_before_next_feed():
    class Clock:
        now = 0.0

        def monotonic(self):
            return self.now

        def sleep(self, seconds):
            self.now += seconds

    clock = Clock()

    class AsyncSession:
        def __init__(self):
            self.pending = []
            self.sequence = 0
            self.processed_s = 0.0

        def start(self):
            return {"backend": "parakeet", "model": "fixture"}

        def feed(self, chunk):
            self.sequence += 1
            self.processed_s += len(chunk) / 16_000
            # Inference completes during the next real-time pacing sleep.
            self.pending.append((clock.now + 0.2, {
                "chunk_sequence": self.sequence,
                "audio_processed_s": self.processed_s,
            }))

        def poll(self):
            ready = [item for item in self.pending if item[0] <= clock.now]
            self.pending = [item for item in self.pending if item[0] > clock.now]
            return [(
                "partial",
                {**payload, "emitted_monotonic_s": completed_at},
            ) for completed_at, payload in ready]

        def stop(self):
            return {"text": "two chunks", "segments": []}

    result = benchmark.replay_live_chunks(
        AsyncSession(),
        ([0.0] * 16_000 for _ in range(2)),
        monotonic=clock.monotonic,
        sleep=clock.sleep,
    )

    assert result["peak_backlog_chunks"] == 1


def test_run_benchmark_scores_partial_annotations_only_within_timed_windows(tmp_path):
    meeting = _meeting(tmp_path, meeting_id="partially-annotated")
    meetings = load_manifest(_write_manifest(tmp_path / "manifest.json", [meeting]))
    meetings[0]["annotation"]["segments"] = [
        {"start": 0, "end": 2, "speaker": "speaker-a", "text": "one two"},
    ]
    output = tmp_path / "report.json"

    report = run_benchmark(
        meetings,
        backend="test-backend",
        model="test-model",
        transcribe=lambda _meeting: {
            "text": "one two correctly-recognized-unannotated-speech",
            "segments": [{
                "start": 0,
                "end": 31,
                "text": "one two correctly-recognized-unannotated-speech",
                "words": [
                    {"start": 0.1, "end": 0.4, "word": "one"},
                    {"start": 0.5, "end": 0.9, "word": "two"},
                    {"start": 30.1, "end": 30.8, "word": "correctly-recognized-unannotated-speech"},
                ],
            }],
            "elapsed_s": 1.0,
        },
        environment={},
        model_revision="test-revision",
        output_path=output,
    )

    assert report["results"][0]["status"] == "ok"
    assert report["results"][0]["wer"] == 0
    assert report["results"][0]["word_errors"] == 0


def test_untimed_hypothesis_segment_can_span_adjacent_reference_segments():
    hypothesis = benchmark._hypothesis_for_annotation(
        reference_segments=[
            {"start": 0, "end": 1, "text": "one"},
            {"start": 1, "end": 2, "text": "two"},
        ],
        hypothesis_text="one two",
        hypothesis_segments=[{"start": 0, "end": 2, "text": "one two", "words": []}],
        duration_s=10,
        annotated_duration_s=2,
    )

    assert hypothesis == "one two"


def test_partial_annotation_rejects_untimed_segment_that_crosses_unannotated_audio():
    with pytest.raises(ValueError, match="partly overlaps an annotation window"):
        benchmark._hypothesis_for_annotation(
            reference_segments=[
                {"start": 0, "end": 1, "text": "one"},
                {"start": 2, "end": 3, "text": "two"},
            ],
            hypothesis_text="one words in gap two",
            hypothesis_segments=[{
                "start": 0,
                "end": 3,
                "text": "one words in gap two",
                "words": [],
            }],
            duration_s=10,
            annotated_duration_s=2,
        )


def test_live_benchmark_scores_partial_annotation_by_timed_words(tmp_path):
    meeting = _meeting(tmp_path, meeting_id="partial-live")
    meetings = load_manifest(_write_manifest(tmp_path / "manifest.json", [meeting]))
    meetings[0]["annotation"]["segments"] = [
        {"start": 0, "end": 2, "speaker": "speaker-a", "text": "one two"},
    ]

    report = benchmark.run_live_benchmark(meetings, replay=lambda _meeting: {
        "text": "one two correctly-recognized-unannotated-speech",
        "segments": [{"start": 0, "end": 31, "text": "one two correctly-recognized-unannotated-speech", "words": [
            {"start": 0.1, "end": 0.4, "word": "one"},
            {"start": 0.5, "end": 0.9, "word": "two"},
            {"start": 30.1, "end": 30.8, "word": "correctly-recognized-unannotated-speech"},
        ]}],
        "audio_duration_s": 60.0,
        "model_ready_s": 1.5,
        "processing_lag_p50_s": 0.2,
        "processing_lag_p95_s": 0.3,
        "processing_lag_max_s": 0.4,
        "replay_pacing_lag_p95_s": 0.0,
        "peak_backlog_chunks": 1,
        "partial_updates": 60,
        "stop_finalization_s": 0.1,
        "replay_rtf": 1.02,
        "segment_count": 1,
        "worker_peak_rss_bytes": 1234,
        "parent_peak_rss_bytes": 2345,
    })

    assert report["results"][0]["status"] == "ok"
    assert report["results"][0]["wer"] == 0


def test_live_benchmark_scores_final_text_without_serializing_it_or_local_paths(tmp_path):
    run_live_benchmark = getattr(benchmark, "run_live_benchmark", None)
    assert callable(run_live_benchmark), "live replay results need a privacy-safe report"

    meeting = _meeting(tmp_path, meeting_id="private-meeting-id")
    meetings = load_manifest(_write_manifest(tmp_path / "manifest.json", [meeting]))
    report = run_live_benchmark(meetings, replay=lambda _meeting: {
        "text": "guten morgen",
        "segments": [{"start": 0, "end": 1, "text": "guten morgen", "words": []}],
        "audio_duration_s": 60.0,
        "model_ready_s": 1.5,
        "processing_lag_p50_s": 0.2,
        "processing_lag_p95_s": 0.3,
        "processing_lag_max_s": 0.4,
        "replay_pacing_lag_p95_s": 0.0,
        "peak_backlog_chunks": 1,
        "partial_updates": 60,
        "stop_finalization_s": 0.1,
        "replay_rtf": 1.02,
        "segment_count": 1,
        "worker_peak_rss_bytes": 1234,
        "parent_peak_rss_bytes": 2345,
    })

    serialized = json.dumps(report)
    assert report["status"] == "measured"
    assert report["results"][0]["wer"] == 0
    assert report["results"][0]["processing_lag_p95_s"] == pytest.approx(0.3)
    assert "capture" in report["reason"] and "render" in report["reason"]
    assert "Guten Morgen" not in serialized
    assert "private-meeting-id" not in serialized
    assert str(tmp_path) not in serialized


def test_live_language_summary_names_meeting_percentile_aggregation():
    summary = benchmark._summarize_live([
        {
            "language": "en",
            "status": "ok",
            "reference_words": 10,
            "word_errors": 1,
            "processing_lag_p50_s": 1.0,
            "processing_lag_p95_s": 2.0,
            "peak_backlog_chunks": 1,
            "worker_peak_rss_bytes": 100,
            "parent_peak_rss_bytes": 50,
            "replay_rtf": 1.0,
        },
        {
            "language": "en",
            "status": "ok",
            "reference_words": 10,
            "word_errors": 2,
            "processing_lag_p50_s": 3.0,
            "processing_lag_p95_s": 10.0,
            "peak_backlog_chunks": 2,
            "worker_peak_rss_bytes": 200,
            "parent_peak_rss_bytes": 60,
            "replay_rtf": 1.2,
        },
    ])[0]

    assert summary["median_of_meeting_p50_processing_lag_s"] == 2.0
    assert summary["p95_of_meeting_p95_processing_lag_s"] == 10.0


def test_offline_report_can_include_paced_live_replay_results(tmp_path):
    meeting = _meeting(tmp_path)
    meetings = load_manifest(_write_manifest(tmp_path / "manifest.json", [meeting]))
    output = tmp_path / "report.json"

    report = run_benchmark(
        meetings,
        backend="test-backend",
        model="test-model",
        transcribe=lambda _meeting: {
            "text": "Guten Morgen",
            "segments": [{"start": 0, "end": 1, "text": "Guten Morgen", "words": []}],
            "elapsed_s": 2.0,
            "segment_count": 1,
        },
        environment={},
        model_revision="test-revision",
        output_path=output,
        live_replayer=lambda _meeting: {
            "text": "Guten Morgen",
            "segments": [{"start": 0, "end": 1, "text": "Guten Morgen", "words": []}],
            "audio_duration_s": 60.0,
            "model_ready_s": 1.5,
            "processing_lag_p50_s": 0.2,
            "processing_lag_p95_s": 0.3,
            "processing_lag_max_s": 0.4,
            "replay_pacing_lag_p95_s": 0.0,
            "peak_backlog_chunks": 1,
            "partial_updates": 60,
            "stop_finalization_s": 0.1,
            "replay_rtf": 1.02,
            "segment_count": 1,
            "worker_peak_rss_bytes": 1234,
            "parent_peak_rss_bytes": 2345,
        },
    )

    serialized = output.read_text(encoding="utf-8")
    markdown = output.with_suffix(".md").read_text(encoding="utf-8")
    assert report["live_replay"]["status"] == "measured"
    assert report["live_replay"]["results"][0]["processing_lag_p95_s"] == pytest.approx(0.3)
    assert "Guten Morgen" not in serialized
    assert "Paced file replay" in markdown
    assert "processing lag" in markdown


def test_launch_corpus_gate_reports_language_duration_annotation_and_speaker_gaps():
    meetings = [
        {
            "id": f"{language}-{index}",
            "language": language,
            "duration_s": 1800,
            "annotated_duration_s": 500,
            "split": "development" if index == 1 else "held_out",
            "speaker_ids": [f"{language}-{index}-a", f"{language}-{index}-b"],
                "scenarios": (
                    ["room", "remote", "overlap", "interruptions", "code-switch"]
                    if language == "en-de"
                    else ["room", "remote", "overlap", "interruptions"]
                ),
        }
        for language in ("en", "de", "en-de")
        for index in range(1, 6)
    ]
    meetings[1]["duration_s"] = 7200
    meetings[1]["annotated_duration_s"] = 5400

    assert validate_launch_corpus(meetings) == []

    for meeting in meetings:
        if "code-switch" in meeting["scenarios"]:
            meeting["scenarios"].remove("code-switch")
    issues = validate_launch_corpus(meetings)
    assert "missing required held_out scenario: code-switch" in issues

    meetings[0]["speaker_ids"] = meetings[1]["speaker_ids"]
    issues = validate_launch_corpus(meetings)
    assert any("speaker appears in both development and held_out splits" in issue for issue in issues)


def test_development_and_synthetic_meetings_cannot_qualify_held_out_corpus():
    meetings = []
    for language in ("en", "de", "en-de"):
        for index in range(4):
            meetings.append({
                "id": f"synthetic-{language}-{index}",
                "language": language,
                "duration_s": 7200,
                "annotated_duration_s": 5400,
                "split": "development" if index == 0 else "held_out",
                "speaker_ids": [f"synthetic-{language}-{index}-a"],
                "scenarios": ["room", "remote", "overlap", "interruptions", "code-switch", "synthetic"],
            })

    issues = validate_launch_corpus(meetings)

    assert any("12 eligible held_out human meetings" in issue for issue in issues)
    assert all(
        any(f"need at least 4 {language} held_out meetings" in issue for issue in issues)
        for language in ("en", "de", "en-de")
    )
