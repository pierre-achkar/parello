import queue
import sys
from types import SimpleNamespace

import pytest

from parello.core import asr, live, models
from parello.core.pipeline import TranscribeOptions
from parello.dictation import stt
from parello.dictation.stt import MODEL_IDS, _required_files

BACKEND = "parakeet"


def stand_in_runtime(monkeypatch, from_pretrained, calls):
    core = SimpleNamespace(set_cache_limit=lambda limit: calls.append(("limit", limit)))
    monkeypatch.setitem(sys.modules, "mlx", SimpleNamespace(core=core))
    monkeypatch.setitem(sys.modules, "mlx.core", core)
    monkeypatch.setitem(sys.modules, "parakeet_mlx", SimpleNamespace(from_pretrained=from_pretrained))
    monkeypatch.setitem(sys.modules, "parakeet_mlx.audio", SimpleNamespace(get_logmel=None))


def test_missing_cache_refuses_remote_loader(monkeypatch, tmp_path):
    def unavailable(*_args, **_kwargs):
        raise RuntimeError("Prepare this model in Settings before transcription.")

    def forbidden(*_args, **_kwargs):
        pytest.fail("missing model reached network-capable runtime loader")

    monkeypatch.setattr(models, "resolve_inference_model", unavailable, raising=False)
    monkeypatch.setitem(sys.modules, "parakeet_mlx", SimpleNamespace(from_pretrained=forbidden))
    opts = TranscribeOptions(backend=BACKEND, model=MODEL_IDS[BACKEND])
    source = tmp_path / "synthetic.wav"
    source.write_bytes(b"synthetic")

    with pytest.raises(RuntimeError, match="[Pp]repar"):
        asr.run_parakeet(source, opts, "de")


def test_complete_local_model_path_is_admitted_without_preparation_manifest(tmp_path, caplog):
    caplog.set_level("INFO")
    model_path = tmp_path / BACKEND
    model_path.mkdir()
    for name in _required_files(BACKEND):
        (model_path / name).write_bytes(b"config or model bytes")

    resolved = models.resolve_inference_model(BACKEND, str(model_path))

    assert resolved == model_path.resolve()
    assert "unverified" in caplog.text.lower()


def test_incomplete_local_model_path_requires_explicit_preparation(tmp_path):
    model_path = tmp_path / "partial"
    model_path.mkdir()
    (model_path / "config.json").write_text("{}", encoding="utf-8")
    (model_path / "model.safetensors").write_bytes(b"")

    with pytest.raises(RuntimeError, match="speech model"):
        models.resolve_inference_model(BACKEND, str(model_path))


def test_stale_partial_blob_does_not_block_a_complete_local_snapshot(monkeypatch, tmp_path):
    cache = tmp_path / "hub"
    repo_cache = cache / f"models--{MODEL_IDS[BACKEND].replace('/', '--')}"
    (repo_cache / "blobs").mkdir(parents=True)
    (repo_cache / "blobs" / "stale.incomplete").write_bytes(b"partial transfer")
    snapshot = tmp_path / "complete-snapshot"
    snapshot.mkdir()
    for name in _required_files(BACKEND):
        (snapshot / name).write_bytes(b"complete model artifact")
    calls = []

    def local_snapshot_download(repo_id, *, cache_dir, local_files_only):
        calls.append((repo_id, cache_dir, local_files_only))
        return str(snapshot)

    import huggingface_hub
    monkeypatch.setattr(models, "hub_cache_dir", lambda: cache)
    monkeypatch.setattr(huggingface_hub, "snapshot_download", local_snapshot_download)

    resolved = models.resolve_inference_model(BACKEND, MODEL_IDS[BACKEND])

    assert resolved == snapshot.resolve()
    assert calls == [(MODEL_IDS[BACKEND], str(cache), True)]


def test_unknown_remote_model_is_rejected_without_hub_lookup(monkeypatch):
    import huggingface_hub

    def forbidden(*_args, **_kwargs):
        pytest.fail("unregistered remote model reached the Hub resolver")

    monkeypatch.setattr(huggingface_hub, "snapshot_download", forbidden)

    with pytest.raises(RuntimeError, match="speech model"):
        models.resolve_inference_model(BACKEND, "unregistered/model")


def test_whisper_backends_are_no_longer_registered():
    for backend in ("mlx", "faster"):
        with pytest.raises(RuntimeError, match="needs its speech model"):
            models.resolve_inference_model(backend, "any/model")


def test_runner_passes_only_the_resolved_local_path_to_runtime_loader(monkeypatch, tmp_path):
    observed = {}
    local_path = tmp_path / "prepared-snapshot"
    monkeypatch.setattr(
        models, "resolve_inference_model",
        lambda selected_backend, model: observed.update(
            backend=selected_backend, model=model
        ) or local_path,
    )

    class Model:
        def transcribe(self, _source, **_kwargs):
            return SimpleNamespace(sentences=[])

    def from_pretrained(path):
        observed["path"] = path
        return Model()

    stand_in_runtime(monkeypatch, from_pretrained, [])
    opts = TranscribeOptions(backend=BACKEND, model=MODEL_IDS[BACKEND])
    source = tmp_path / "synthetic.wav"
    source.write_bytes(b"synthetic")

    asr.run_parakeet(source, opts, "de")

    assert observed["backend"] == BACKEND
    assert observed["model"] == MODEL_IDS[BACKEND]
    assert observed["path"] == str(local_path)


@pytest.mark.parametrize("use", ["file", "pieces", "live text", "dictation"])
def test_the_speech_model_never_loads_without_a_limit_on_kept_memory(monkeypatch, tmp_path, use):
    """MLX keeps freed memory for a sound of the same length, and no two are: 15 minutes of speech took 11 GB."""
    calls = []

    def from_pretrained(_path):
        calls.append("load")
        raise LookupError("far enough")

    stand_in_runtime(monkeypatch, from_pretrained, calls)
    monkeypatch.setattr(models, "resolve_inference_model", lambda *_args: tmp_path)
    opts = TranscribeOptions(backend=BACKEND, model=MODEL_IDS[BACKEND])
    try:
        {
            "file": lambda: asr.run_parakeet(tmp_path / "synthetic.wav", opts, None),
            "pieces": lambda: asr.run_parakeet_at_pauses([0.0] * 16_000, opts, None),
            "live text": lambda: live._run_child({"model": opts.model}, queue.Queue(), queue.Queue()),
            "dictation": lambda: stt._load_parakeet_model(tmp_path),
        }[use]()
    except LookupError:
        pass

    assert calls == [("limit", 250_000_000), "load"]


def test_pipeline_admission_happens_before_audio_decode(monkeypatch, tmp_path):
    def unavailable(*_args, **_kwargs):
        raise RuntimeError("Prepare this model in Settings before transcription.")

    monkeypatch.setattr(models, "resolve_inference_model", unavailable, raising=False)
    from parello.core import pipeline
    monkeypatch.setattr(
        pipeline.audio, "probe_duration",
        lambda *_args: pytest.fail("audio was decoded before model admission"),
    )

    with pytest.raises(RuntimeError, match="[Pp]repar"):
        pipeline.run_transcription(
            tmp_path / "missing.wav", tmp_path / "out",
            TranscribeOptions(backend=BACKEND, model=MODEL_IDS[BACKEND]),
        )
