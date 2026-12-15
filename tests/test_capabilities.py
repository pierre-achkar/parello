from pathlib import Path

from parello.api import capabilities as capabilities_module
from parello.core.catalog import PARAKEET_ID


def test_model_readiness_uses_the_same_local_resolver_as_inference(monkeypatch):
    def resolve(backend, model):
        if (backend, model) == ("parakeet", "final-model"):
            return Path("/prepared/final-model")
        raise RuntimeError("Prepare this model in Settings before transcription.")

    monkeypatch.setattr(capabilities_module.models, "resolve_inference_model", resolve)

    assert capabilities_module._model_is_ready("parakeet", "final-model")
    assert not capabilities_module._model_is_ready("parakeet", "live-model")
    assert not capabilities_module._model_is_ready(None, None)


def test_capabilities_share_one_local_readiness_result(monkeypatch):
    attempts = []

    def resolve(backend, model):
        attempts.append((backend, model))
        return Path("/prepared/parakeet")

    monkeypatch.setattr(capabilities_module.live, "available", lambda: True)
    monkeypatch.setattr(capabilities_module.models, "resolve_inference_model", resolve)
    caps = capabilities_module.capabilities()

    assert attempts == [("parakeet", PARAKEET_ID)]
    assert caps["asr_cached"] and caps["live"]["cached"]
    assert caps["dictation_stt"]["profiles"][0]["cached"]
