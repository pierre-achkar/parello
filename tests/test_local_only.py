"""Release-gate checks for the local desktop inference boundary."""

import socket
import io
import json
from urllib.parse import urlsplit


def test_synthetic_dictation_runner_stays_local_when_network_is_denied(
    monkeypatch, fake_service, local_dictation_runner
):
    from parello.dictation.cleanup import cleanup_text

    requested_urls = []

    class LocalOnlyOpener:
        def open(self, request, timeout):
            url = request.full_url
            requested_urls.append(url)
            parsed = urlsplit(url)
            assert parsed.scheme == "http"
            assert parsed.hostname == "127.0.0.1"
            assert parsed.port == 11434
            responses = {
                "/api/tags": {"models": [{"name": "local-test-cleanup", "size": 100, "digest": "a" * 64}]},
                "/api/show": {"model_info": {"test.context_length": 8192}},
                "/api/chat": {
                    "model": "local-test-cleanup",
                    "message": {"content": "Nadia, do not restart the local service. The backup begins at six fifteen."},
                    "done": True,
                    "done_reason": "stop",
                    "eval_count": 20,
                },
            }
            return io.BytesIO(json.dumps(responses[parsed.path]).encode("utf-8"))

    monkeypatch.setattr("urllib.request.build_opener", lambda *_handlers: LocalOnlyOpener())

    def reject_network(*_args, **_kwargs):
        raise AssertionError("desktop dictation attempted network access")

    monkeypatch.setattr(socket.socket, "connect", reject_network)
    monkeypatch.setattr(socket.socket, "connect_ex", reject_network)
    fake_service.service.cleanup = cleanup_text

    result = local_dictation_runner.run_fixture("en-short", cleanup=True)

    assert result["backend"] == "parakeet"
    assert result["model"] == "local-test-model"
    assert result["final_text"] == result["text"]
    assert result["cleanup_status"] == "completed"
    assert requested_urls == [
        "http://127.0.0.1:11434/api/tags",
        "http://127.0.0.1:11434/api/show",
        "http://127.0.0.1:11434/api/chat",
    ]
    assert set(result["timing_ms"]) == {"transcription", "cleanup", "total"}


def test_diarization_disables_pyannote_metrics_and_loads_cached_pipeline_from_disk(monkeypatch, tmp_path):
    """No usage metrics, and a cached speaker model never re-checks huggingface.co."""
    import os
    import sys
    import types

    from parello.core import diarization

    assert os.environ["PYANNOTE_METRICS_ENABLED"] == "false"

    loaded = []

    class FakePipeline:
        @staticmethod
        def from_pretrained(checkpoint, token=None):
            loaded.append(checkpoint)
            return types.SimpleNamespace(to=lambda device: None)

    monkeypatch.setitem(sys.modules, "pyannote.audio", types.SimpleNamespace(Pipeline=FakePipeline))
    monkeypatch.setattr(diarization.models, "resolve_cached_path", lambda name, required_files=(): tmp_path)
    diarization.load_pipeline(diarization.DEFAULT_MODEL, "hf_test", "cpu")
    assert loaded == [str(tmp_path)]


def test_progress_hook_releases_the_gpu_cache(monkeypatch):
    """Without this PyTorch kept 8 GB of freed GPU memory on a 10-minute recording."""
    from parello.core import diarization

    calls = []
    monkeypatch.setattr(diarization, "release_gpu_cache", lambda: calls.append(1))
    hook = diarization.ProgressLogger()
    hook("segmentation", None)
    hook("segmentation", None, total=4, completed=1)
    assert len(calls) == 2


def test_speaker_windows_start_every_one_and_a_half_seconds():
    from types import SimpleNamespace

    from parello.core import diarization

    pipeline = SimpleNamespace(_segmentation=SimpleNamespace(step=1.0, duration=10.0), segmentation_step=0.1)
    diarization.widen_window_step(pipeline)
    assert pipeline._segmentation.step == 1.5
    assert round(pipeline.segmentation_step, 6) == 0.15

    unknown = SimpleNamespace()
    diarization.widen_window_step(unknown)  # an unmeasured pipeline keeps its default
    assert not hasattr(unknown, "segmentation_step")
