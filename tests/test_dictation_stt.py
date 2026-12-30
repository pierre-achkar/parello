"""Resident local STT selection and per-utterance isolation."""

from __future__ import annotations

import os
import sys
from types import ModuleType

import numpy as np
import pytest

from parello.dictation import stt


class FakeParakeet:
    preprocessor_config = object()

    def __init__(self):
        self.utterances = []

    def generate(self, mel):
        self.utterances.append(mel)
        return [type("Result", (), {"text": f"utterance {len(self.utterances)}"})()]


def install_fake_mlx(monkeypatch):
    mlx = ModuleType("mlx")
    mlx.__path__ = []
    mlx_core = ModuleType("mlx.core")
    mlx_core.array = np.asarray
    mlx.core = mlx_core
    monkeypatch.setitem(sys.modules, "mlx", mlx)
    monkeypatch.setitem(sys.modules, "mlx.core", mlx_core)
    parakeet = ModuleType("parakeet_mlx")
    parakeet.__path__ = []
    audio = ModuleType("parakeet_mlx.audio")
    audio.get_logmel = lambda samples, _config: samples
    parakeet.audio = audio
    monkeypatch.setitem(sys.modules, "parakeet_mlx", parakeet)
    monkeypatch.setitem(sys.modules, "parakeet_mlx.audio", audio)


def ready_parakeet(monkeypatch, model=None, **kwargs):
    install_fake_mlx(monkeypatch)
    model = model or FakeParakeet()
    monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
    monkeypatch.setattr(stt.models, "resolve_cached_path", lambda *_a, **_kw: "/cached/parakeet")
    monkeypatch.setattr(stt, "_has_complete_weights", lambda *_a, **_kw: True)
    monkeypatch.setattr(stt, "_load_parakeet_model", lambda _path: model)
    kwargs.setdefault("idle_unload_seconds", 0)
    worker = stt.ResidentSTT(**kwargs)
    status = worker.prepare({"language": "en", "preference": "fast"})
    assert status["status"] == "ready"
    return worker, model


class TestSelectBackend:
    @pytest.mark.parametrize("language", ["auto", "mixed", "en-de", "detect"])
    def test_auto_and_mixed_modes_use_parakeet(self, language):
        assert stt.select_backend(language, {"parakeet"}, "fast") == "parakeet"
        assert stt.select_backend(language, {"parakeet"}, "accurate") == "parakeet"

    @pytest.mark.parametrize("language", ["en", "de", "el", "mt", "lv"])
    def test_supported_european_language_uses_parakeet(self, language):
        assert stt.select_backend(language, {"parakeet"}, "fast") == "parakeet"

    @pytest.mark.parametrize("language", ["de-DE", "fr-FR", "es-ES", "it-IT", "nl-NL", "en-CA"])
    def test_regional_language_tags_keep_their_base_language(self, language):
        assert stt.select_backend(language, {"parakeet"}, "fast") == "parakeet"

    @pytest.mark.parametrize("language", ["ar", "tr", "ja"])
    def test_unsupported_language_is_an_explicit_error(self, language):
        with pytest.raises(RuntimeError, match="does not support"):
            stt.select_backend(language, {"parakeet"}, "fast")

    def test_missing_parakeet_is_an_explicit_error(self):
        with pytest.raises(RuntimeError, match="Reinstall Parello"):
            stt.select_backend("en", set(), "fast")

    def test_prepare_reports_an_unsupported_language_without_loading_anything(self, monkeypatch):
        monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
        monkeypatch.setattr(stt, "_load_parakeet_model", lambda _path: pytest.fail("model loaded"))
        status = stt.ResidentSTT(idle_unload_seconds=0).prepare({"language": "ar", "preference": "fast"})
        assert status["status"] == "unsupported" and "does not support" in status["error"]

    def test_parakeet_cache_requires_config_and_nonempty_weights(self, tmp_path):
        (tmp_path / "config.json").write_bytes(b"valid fixture")
        (tmp_path / "model.safetensors").write_bytes(b"valid fixture")
        assert stt._has_complete_weights(tmp_path, "parakeet") is True
        (tmp_path / "model.safetensors").write_bytes(b"")
        assert stt._has_complete_weights(tmp_path, "parakeet") is False


class TestResidentParakeet:
    def test_finish_transcribes_the_whole_buffered_utterance_once(self, monkeypatch):
        worker, model = ready_parakeet(monkeypatch)

        for session_id, expected in (("first", "utterance 1"), ("second", "utterance 2")):
            worker.begin(session_id)
            assert worker.feed(session_id, np.full(160, 0.1, dtype=np.float32)) is None
            assert worker.feed(session_id, np.full(240, 0.1, dtype=np.float32)) is None
            result = worker.finish(session_id)
            assert result["raw_text"] == expected
            assert result["backend"] == "parakeet"
            assert len(model.utterances[-1]) == 400

    def test_tiny_final_chunk_does_not_raise(self, monkeypatch):
        worker, _model = ready_parakeet(monkeypatch)
        worker.begin("tiny")
        worker.feed("tiny", np.full(3, 0.1, dtype=np.float32))
        assert worker.finish("tiny")["raw_text"] == ""  # the model fails on less than 100 samples

    def test_cancel_discards_audio_before_the_next_session(self, monkeypatch):
        worker, model = ready_parakeet(monkeypatch)
        worker.begin("cancelled")
        worker.feed("cancelled", np.full(160, 0.2, dtype=np.float32))
        worker.cancel("cancelled")
        assert worker._session is None
        worker.begin("next")
        worker.feed("next", np.full(100, 0.3, dtype=np.float32))
        result = worker.finish("next")

        assert result["raw_text"] == "utterance 1"
        assert len(model.utterances[0]) == 100

    def test_language_profile_switch_reuses_the_same_resident_weights(self, monkeypatch):
        install_fake_mlx(monkeypatch)
        model = FakeParakeet()
        loads = []
        monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
        monkeypatch.setattr(stt.models, "resolve_cached_path", lambda *_a, **_kw: "/cached/parakeet")
        monkeypatch.setattr(stt, "_has_complete_weights", lambda *_a, **_kw: True)
        monkeypatch.setattr(stt, "_load_parakeet_model", lambda _path: loads.append(True) or model)
        worker = stt.ResidentSTT(idle_unload_seconds=0)

        assert worker.prepare({"language": "en", "preference": "fast"})["status"] == "ready"
        worker.begin("english")
        worker.feed("english", np.full(160, 0.1, dtype=np.float32))
        worker.finish("english")

        assert worker.prepare({"language": "de", "preference": "fast"})["status"] == "ready"
        worker.begin("german")
        worker.feed("german", np.full(160, 0.1, dtype=np.float32))
        result = worker.finish("german")

        assert result["language"] == "de"
        assert result["raw_text"] == "utterance 2"
        assert len(loads) == 1

    @pytest.mark.parametrize("sound", [np.zeros(1600), np.random.default_rng(0).normal(0, 0.0005, 16000)],
                             ids=["no sound at all", "a quiet room"])
    def test_silence_returns_empty_without_fabricating_partial_or_final_text(self, monkeypatch, sound):
        worker, model = ready_parakeet(monkeypatch)
        worker.begin("quiet")

        assert worker.feed("quiet", sound.astype(np.float32)) is None
        result = worker.finish("quiet")

        assert result["raw_text"] == ""
        assert not model.utterances

    def test_buffers_are_capped_and_failed_session_can_be_restarted(self, monkeypatch):
        worker, _model = ready_parakeet(monkeypatch, max_session_seconds=0.1)
        worker.begin("too-long")
        with pytest.raises(ValueError, match="120|limit|maximum"):
            worker.feed("too-long", np.full(1601, 0.1, dtype=np.float32))

        worker.begin("recovered")
        worker.feed("recovered", np.full(160, 0.1, dtype=np.float32))
        assert worker.finish("recovered")["raw_text"] == "utterance 1"

    def test_wrong_session_id_is_rejected(self, monkeypatch):
        worker, _model = ready_parakeet(monkeypatch)
        worker.begin("right")
        with pytest.raises(ValueError, match="session"):
            worker.feed("wrong", np.ones(10, dtype=np.float32))
        worker.cancel("right")

    def test_idle_unload_releases_weights_and_begin_reloads_the_profile(self, monkeypatch):
        install_fake_mlx(monkeypatch)
        model = FakeParakeet()
        loads = []
        monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
        monkeypatch.setattr(stt.models, "resolve_cached_path", lambda *_a, **_kw: "/cached/parakeet")
        monkeypatch.setattr(stt, "_has_complete_weights", lambda *_a, **_kw: True)
        monkeypatch.setattr(stt, "_load_parakeet_model", lambda _path: loads.append(True) or model)
        worker = stt.ResidentSTT(idle_unload_seconds=0)
        worker.prepare({"language": "en", "preference": "fast"})

        released = []
        monkeypatch.setattr(stt, "release_speech_cache", lambda: released.append(True))
        worker._unload_if_idle()
        assert worker._model is None
        assert released == [True]  # dropping the model alone returns no memory

        worker.begin("after-unload")
        worker.feed("after-unload", np.full(160, 0.1, dtype=np.float32))
        assert worker.finish("after-unload")["raw_text"] == "utterance 1"
        assert len(loads) == 2


class TestResidentParakeetFailures:
    def test_missing_cached_model_requires_explicit_preparation(self, monkeypatch):
        loads = []
        monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
        monkeypatch.setattr(stt.models, "resolve_cached_path", lambda *_a, **_kw: None)
        monkeypatch.setattr(stt, "_load_parakeet_model", lambda path: loads.append(path))
        worker = stt.ResidentSTT(idle_unload_seconds=0)

        status = worker.prepare({"language": "en", "preference": "fast"})

        assert status["status"] == "missing"
        assert "prepare" in status["error"].lower() or "download" in status["error"].lower()
        assert loads == []
        with pytest.raises(RuntimeError, match="needs its speech model"):
            worker.begin("unprepared")

    def test_failed_decode_clears_the_session_and_next_recording_recovers(self, monkeypatch):
        worker, _model = ready_parakeet(monkeypatch)
        attempts = iter([RuntimeError("decode failed"), "recovered"])

        def transcribe(_model, _samples):
            result = next(attempts)
            if isinstance(result, Exception):
                raise result
            return result

        monkeypatch.setattr(stt, "_transcribe_parakeet", transcribe)
        worker.begin("bad")
        worker.feed("bad", np.ones(100, dtype=np.float32))
        with pytest.raises(RuntimeError, match="decode failed"):
            worker.finish("bad")

        worker.begin("good")
        worker.feed("good", np.ones(100, dtype=np.float32))
        assert worker.finish("good")["raw_text"] == "recovered"


def test_prepare_does_not_change_process_wide_huggingface_flags(monkeypatch):
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    worker, _ = ready_parakeet(monkeypatch)
    assert os.environ["HF_HUB_OFFLINE"] == "0"
    assert os.environ["TRANSFORMERS_OFFLINE"] == "0"


def test_model_work_from_different_session_threads_runs_on_one_thread(monkeypatch):
    """MLX aborts if streams or lazy arrays cross threads, so every call must share one."""
    import threading

    seen = set()

    class ThreadRecordingParakeet(FakeParakeet):
        def generate(self, mel):
            seen.add(threading.get_ident())
            return super().generate(mel)

    loads = []
    model = ThreadRecordingParakeet()
    install_fake_mlx(monkeypatch)
    monkeypatch.setattr(stt, "_available_backends", lambda: {"parakeet"})
    monkeypatch.setattr(stt.models, "resolve_cached_path", lambda *_a, **_kw: "/cached/parakeet")
    monkeypatch.setattr(stt, "_has_complete_weights", lambda *_a, **_kw: True)
    monkeypatch.setattr(stt, "_load_parakeet_model", lambda _path: loads.append(threading.get_ident()) or model)
    worker = stt.ResidentSTT(idle_unload_seconds=0)

    def session(index):
        worker.prepare({"language": "en", "preference": "fast"})
        worker.begin(f"s{index}")
        worker.feed(f"s{index}", np.full(160, 0.1, dtype=np.float32))
        if index % 2:
            worker.finish(f"s{index}")
        else:
            worker.cancel(f"s{index}")

    for index in range(4):
        thread = threading.Thread(target=session, args=(index,))
        thread.start()
        thread.join()

    assert len(set(loads) | seen) == 1
    assert threading.get_ident() not in seen
    worker.close()
