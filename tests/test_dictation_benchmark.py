import json
from pathlib import Path
from types import SimpleNamespace

import pytest

import scripts.benchmark_dictation as benchmark
from scripts.benchmark_dictation import load_corpus, percentile, run_case


CORPUS_PATH = Path(__file__).parent / "fixtures/dictation/corpus.json"


def test_run_case_records_elapsed_time_and_runner_result():
    ticks = iter([10.0, 10.25])

    result = run_case(
        {"id": "synthetic-en"},
        lambda _case: {"text": "hello"},
        clock=lambda: next(ticks),
    )

    assert result["id"] == "synthetic-en"
    assert result["status"] == "ok"
    assert result["elapsed_s"] == pytest.approx(0.25)
    assert result["result"] == {"text": "hello"}
    assert result["peak_rss_bytes"] > 0


def test_run_case_reports_runner_failure_as_unavailable():
    ticks = iter([3.0, 3.5])

    def fail(_case):
        raise RuntimeError("local model is not installed")

    result = run_case({"id": "missing-model"}, fail, clock=lambda: next(ticks))

    assert result["id"] == "missing-model"
    assert result["status"] == "unavailable"
    assert result["elapsed_s"] == pytest.approx(0.5)
    assert "not installed" in result["error"]


def test_percentile_uses_nearest_rank_for_latency_samples():
    assert percentile([1, 2, 3, 4, 5], 0.50) == 3
    assert percentile([1, 2, 3, 4, 5], 0.95) == 5
    assert percentile([], 0.95) is None


def test_synthetic_corpus_has_unique_ids_and_expected_language_coverage():
    corpus = load_corpus(CORPUS_PATH)

    ids = [case["id"] for case in corpus]
    assert len(ids) == len(set(ids))
    assert {"en", "de", "ar", "en-de", "und"} <= {case["language"] for case in corpus}
    assert {"silence", "en-technical-number", "en-long-120s"} <= set(ids)
    assert {case["duration_s"] for case in corpus if case["id"] in {"en-short", "de-short", "ar-short"}} == {10}


def test_corpus_rejects_duplicate_ids_and_missing_fields(tmp_path):
    bad = tmp_path / "corpus.json"
    bad.write_text(json.dumps({"version": 1, "corpus": [{"id": "same"}, {"id": "same"}]}))

    with pytest.raises(ValueError, match="duplicate|missing"):
        load_corpus(bad)


def test_bounded_ollama_completion_caps_output_and_request_time(monkeypatch):
    import io
    import urllib.request

    from parello.llm import ollama

    captured = {}

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["payload"] = json.loads(request.data)
        captured["timeout"] = timeout
        return io.BytesIO(
            b'{"message":{"content":"cleaned"},"prompt_eval_count":12,"eval_count":8}'
        )

    monkeypatch.setattr(ollama, "model_context_length", lambda *_: 8192)
    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    result = benchmark.bounded_ollama_complete(
        "Correct punctuation only.",
        "The local service is ready.",
        model="qwen3.5:4b",
        base_url="http://127.0.0.1:11434",
        max_output_tokens=128,
        timeout_seconds=180,
    )

    assert captured["url"] == "http://127.0.0.1:11434/api/chat"
    assert captured["payload"]["stream"] is False
    assert captured["payload"]["think"] is False
    assert captured["payload"]["options"]["num_predict"] == 128
    assert captured["payload"]["options"]["num_ctx"] <= 8192
    assert captured["timeout"] == 180
    assert result == {
        "text": "cleaned",
        "prompt_tokens": 12,
        "completion_tokens": 8,
        "done_reason": None,
    }


def test_cleanup_transcript_uses_distinct_sentences_to_scale_input():
    source = "Nadia checked the local backup. The service remains offline. The archive contains forty two files."

    result = benchmark.cleanup_transcript(source, target_words=7)

    assert result == "Nadia checked the local backup. The service remains offline."


def test_ollama_process_parser_keeps_size_and_processor_columns_intact():
    parsed = benchmark.parse_ollama_ps(
        "NAME ID SIZE PROCESSOR CONTEXT UNTIL\n"
        "qwen3.5:4b 2a654d98e6fb 3.3 GB 100% GPU 8192 Less than a second from now\n"
    )

    assert parsed == [{
        "name": "qwen3.5:4b",
        "id": "2a654d98e6fb",
        "size": "3.3 GB",
        "processor": "100% GPU",
        "context": "8192",
        "until": "Less than a second from now",
    }]


def test_cleanup_quality_checks_only_critical_terms_present_in_input():
    assert benchmark.cleanup_critical_terms("She said not to restart the backup.") == ["not"]
    assert benchmark.cleanup_critical_terms("The app uses a local network service.") == ["network service"]


def test_critical_term_matching_does_not_count_substrings_inside_other_words():
    assert not benchmark.critical_term_present("Keep the notes local.", "not")
    assert benchmark.critical_term_present("Do not restart it.", "not")
    assert not benchmark.critical_term_present("network services", "network service")
    assert benchmark.critical_term_present("network service", "network service")


def test_long_speech_is_spoken_at_a_rate_that_fits_before_padding(monkeypatch, tmp_path):
    case = next(item for item in load_corpus(CORPUS_PATH) if item["id"] == "en-long-120s")
    called = {}

    def fake_say(text, voice, destination, *, rate=None):
        called.update(text=text, voice=voice, rate=rate)
        destination.write_text("synthetic audio placeholder")

    def fake_ffmpeg(inputs, output, duration_s, *, silence=False):
        called.update(inputs=inputs, output=output, duration_s=duration_s, silence=silence)

    monkeypatch.setattr(benchmark, "_say", fake_say)
    monkeypatch.setattr(benchmark, "_audio_duration", lambda _path: 113.5)
    monkeypatch.setattr(benchmark, "_ffmpeg", fake_ffmpeg)

    benchmark.synthesize_case(case, tmp_path / "long.wav", tmp_path)

    assert called["text"] == case["speech_text"]
    assert called["rate"] == benchmark.LONG_SPEECH_RATE
    assert called["duration_s"] == 120
    assert called["silence"] is False


def test_long_speech_that_exceeds_target_is_rejected_instead_of_truncated(monkeypatch, tmp_path):
    case = next(item for item in load_corpus(CORPUS_PATH) if item["id"] == "en-long-120s")
    monkeypatch.setattr(benchmark, "_say", lambda _text, _voice, destination, *, rate=None: destination.write_text("audio"))
    monkeypatch.setattr(benchmark, "_audio_duration", lambda _path: 121.0)
    monkeypatch.setattr(benchmark, "_ffmpeg", lambda *_args, **_kwargs: pytest.fail("must not truncate speech"))

    with pytest.raises(RuntimeError, match="exceeds target duration"):
        benchmark.synthesize_case(case, tmp_path / "long.wav", tmp_path)


def test_parakeet_benchmark_reuses_one_loaded_model_for_warm_calls(monkeypatch, tmp_path):
    calls = {"loads": 0, "transcribes": 0}

    class FakeParakeet:
        def transcribe(self, source, chunk_duration=None, overlap_duration=None):
            calls["transcribes"] += 1
            return SimpleNamespace(sentences=[SimpleNamespace(text="synthetic transcript")])

    def load_model(name):
        calls["loads"] += 1
        assert name == "parakeet-model"
        return FakeParakeet()

    monkeypatch.setattr(benchmark, "_load_parakeet_model", load_model)
    options = SimpleNamespace(model="parakeet-model", chunk_duration=30, overlap_duration=2)
    cache = {}

    first, _ = benchmark.run_parakeet_cached(tmp_path / "one.wav", options, "en", cache)
    warm, _ = benchmark.run_parakeet_cached(tmp_path / "two.wav", options, "en", cache)

    assert calls == {"loads": 1, "transcribes": 2}
    assert first == warm == [{"text": "synthetic transcript"}]


def test_ollama_local_model_verification_rejects_cloud_names_before_request(monkeypatch):
    import urllib.request

    def unexpected_request(*_args, **_kwargs):
        pytest.fail("cloud model must be rejected before contacting Ollama")

    monkeypatch.setattr(urllib.request, "urlopen", unexpected_request)

    info, reason = benchmark.local_ollama_model_info(
        "qwen3-coder:480b-cloud", "http://127.0.0.1:11434"
    )

    assert info is None
    assert "cloud" in reason


@pytest.mark.parametrize(
    "model_record,reason_fragment",
    [
        ({"name": "qwen3.5:4b", "size": 100, "digest": "abc", "remote_host": "https://ollama.com"}, "remote"),
        ({"name": "qwen3.5:4b", "size": 0, "digest": "abc"}, "local weights"),
        ({"name": "qwen3.5:4b", "size": 100}, "local weights"),
    ],
)
def test_ollama_local_model_verification_rejects_remote_or_unverifiable_entries(
    monkeypatch, model_record, reason_fragment
):
    import io
    import urllib.request

    def fake_urlopen(request, timeout):
        assert request.full_url == "http://127.0.0.1:11434/api/tags"
        assert timeout == benchmark.OLLAMA_METADATA_TIMEOUT_SECONDS
        return io.BytesIO(json.dumps({"models": [model_record]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    info, reason = benchmark.local_ollama_model_info("qwen3.5:4b", "http://127.0.0.1:11434")

    assert info is None
    assert reason_fragment in reason


def test_ollama_local_model_verification_requires_the_chat_endpoint_to_be_loopback(monkeypatch):
    import urllib.request

    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda *_args, **_kwargs: pytest.fail("remote endpoint must be rejected before request"),
    )

    info, reason = benchmark.local_ollama_model_info("qwen3.5:4b", "https://ollama.com")

    assert info is None
    assert "loopback" in reason


def test_ollama_local_model_verification_accepts_positive_weights_from_chat_daemon(monkeypatch):
    import io
    import urllib.request

    record = {"name": "qwen3.5:4b", "size": 1234, "digest": "abc123", "details": {"format": "gguf"}}

    def fake_urlopen(request, timeout):
        assert request.full_url == "http://127.0.0.1:11434/api/tags"
        return io.BytesIO(json.dumps({"models": [record]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    info, reason = benchmark.local_ollama_model_info("qwen3.5:4b", "http://127.0.0.1:11434")

    assert info == {"name": "qwen3.5:4b", "size_bytes": 1234, "digest": "abc123"}
    assert reason == "verified local model weights"


def test_cleanup_skips_unverified_ollama_models_without_sending_transcripts(monkeypatch):
    monkeypatch.setattr(benchmark, "local_ollama_model_info", lambda *_args: (None, "remote model rejected"))
    monkeypatch.setattr(
        benchmark,
        "bounded_ollama_complete",
        lambda *_args, **_kwargs: pytest.fail("must not send an unverified transcript"),
    )
    rows = []

    benchmark._cleanup_cases(rows, load_corpus(CORPUS_PATH), "qwen:cloud", "http://127.0.0.1:11434")

    assert len(rows) == 1
    assert rows[0]["status"] == "skipped"
    assert rows[0]["reason"] == "remote model rejected"


def test_cleanup_marks_negation_missing_when_notes_remain(monkeypatch):
    monkeypatch.setattr(
        benchmark,
        "local_ollama_model_info",
        lambda model, _url: ({"name": model, "size_bytes": 1234, "digest": "abc123"}, "verified"),
    )
    monkeypatch.setattr(
        benchmark,
        "bounded_ollama_complete",
        lambda *_args, **_kwargs: {
            "text": "Nadia reviewed the local dictation notes before the migration began.",
            "prompt_tokens": 12,
            "completion_tokens": 10,
            "done_reason": "stop",
        },
    )
    rows = []

    benchmark._cleanup_cases(rows, load_corpus(CORPUS_PATH), "qwen3.5:4b", "http://127.0.0.1:11434", repeats=1)

    assert "not" in rows[0]["result"]["critical_terms_missing"]


def test_cleanup_summary_reports_percentiles_separately_for_each_duration():
    summaries = benchmark._summarize([
        {"status": "ok", "backend": "ollama", "model": "qwen", "measurement": "cleanup", "language": "en", "target_audio_duration_s": 10, "elapsed_s": 1, "peak_rss_bytes": 100},
        {"status": "ok", "backend": "ollama", "model": "qwen", "measurement": "cleanup", "language": "en", "target_audio_duration_s": 10, "elapsed_s": 3, "peak_rss_bytes": 100},
        {"status": "ok", "backend": "ollama", "model": "qwen", "measurement": "cleanup", "language": "en", "target_audio_duration_s": 30, "elapsed_s": 9, "peak_rss_bytes": 100},
    ])

    assert [(item["target_audio_duration_s"], item["count"]) for item in summaries] == [(10, 2), (30, 1)]
    assert summaries[0]["p50_s"] == 2
    assert summaries[0]["p95_s"] == 3


def test_cleanup_cases_repeat_each_target_duration(monkeypatch):
    monkeypatch.setattr(
        benchmark,
        "local_ollama_model_info",
        lambda model, _url: ({"name": model, "size_bytes": 1234, "digest": "abc123"}, "verified"),
    )
    monkeypatch.setattr(
        benchmark,
        "bounded_ollama_complete",
        lambda _system, user, **_kwargs: {
            "text": user,
            "prompt_tokens": 10,
            "completion_tokens": 10,
            "done_reason": "stop",
        },
    )
    rows = []

    benchmark._cleanup_cases(rows, load_corpus(CORPUS_PATH), "qwen3.5:4b", "http://127.0.0.1:11434", repeats=2)

    assert len(rows) == 7
    assert {duration: sum(row["target_audio_duration_s"] == duration for row in rows) for duration in (10, 30, 120)} == {
        10: 3,
        30: 2,
        120: 2,
    }
    assert sum(row["measurement"] == "cleanup_first_load" for row in rows) == 1
    assert sum(row["measurement"] == "cleanup" for row in rows) == 6
    summaries = benchmark._summarize(rows)
    assert {(item["measurement"], item.get("target_audio_duration_s"), item["count"]) for item in summaries} == {
        ("cleanup_first_load", 10, 1), ("cleanup", 10, 2),
        ("cleanup", 30, 2), ("cleanup", 120, 2),
    }
