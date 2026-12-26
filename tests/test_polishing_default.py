"""The polishing model is tiered by memory; saved preferences keep their model."""

from __future__ import annotations

import json

import pytest

from parello.api.stores.dictation_prefs import DictationPrefs
from parello.core import catalog


@pytest.mark.parametrize("memory, model, low", [
    (8, "qwen3.5:2b", True), (16, "qwen3.5:4b", False), (18, "qwen3.5:4b", False),
    (24, "gemma4:e4b", False), (64, "gemma4:e4b", False), (None, "qwen3.5:4b", False),
])
def test_recommendation_is_tiered_by_memory(memory, model, low):
    rec = catalog.recommend("polishing", None, {"memory_gb": memory})
    assert (rec["model"], rec["low_memory"]) == (model, low)


@pytest.mark.parametrize("memory, reason", [
    (8, "The lightest model we tested. It may run slowly on this Mac's 8 GB of memory; "
        "close other apps while using it."),
    (16, "Recommended for this Mac's 16 GB of memory. Gemma 4 E4B gives better results, but may run slowly here."),
    (18, "Recommended for this Mac's 18 GB of memory. Gemma 4 E4B gives better results, but may run slowly here."),
    (24, "Recommended for this Mac's 24 GB of memory: the best cleanup and briefs in our tests."),
    (64, "Recommended for this Mac's 64 GB of memory: the best cleanup and briefs in our tests."),
    (None, "Recommended: runs well on Macs with 16 GB of memory or more."),
])
def test_recommendation_reason_names_this_macs_memory(memory, reason):
    assert catalog.recommend("polishing", None, {"memory_gb": memory})["reason"] == reason


@pytest.mark.parametrize("memory, small, qwen, gemma", [
    (8, "fits", "tight", "too_large"), (16, "fits", "fits", "tight"), (18, "fits", "fits", "tight"),
    (24, "fits", "fits", "fits"), (None, "unknown", "unknown", "unknown"),
])
def test_built_in_models_memory_fit(memory, small, qwen, gemma):
    fits = [catalog.memory_fit(catalog.entry(m)["size_bytes"], memory)[1]
            for m in ("qwen3.5:2b", "qwen3.5:4b", "gemma4:e4b")]
    assert fits == [small, qwen, gemma]


@pytest.mark.parametrize("memory, model", [(8, "qwen3.5:2b"), (16, "qwen3.5:4b"), (24, "gemma4:e4b")])
def test_new_install_starts_on_the_recommended_model(tmp_path, monkeypatch, memory, model):
    monkeypatch.setattr(catalog, "total_memory_gb", lambda: memory)
    assert DictationPrefs(tmp_path / "p.json").get()["local_model"] == model


@pytest.mark.parametrize("saved", [{"version": 1, "local_model": "qwen3.5:4b"}, {"version": 1}])
def test_existing_install_keeps_qwen_on_a_large_mac(tmp_path, monkeypatch, saved):
    monkeypatch.setattr(catalog, "total_memory_gb", lambda: 32)
    path = tmp_path / "p.json"
    path.write_text(json.dumps(saved))
    assert DictationPrefs(path).get()["local_model"] == "qwen3.5:4b"


def test_models_row_offers_gemma_and_keeps_a_pinned_qwen_selected(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from parello.api import create_app
    from parello.api.routes import models as routes

    profile = catalog.machine_profile()
    monkeypatch.setattr(catalog, "machine_profile", lambda: {**profile, "memory_gb": 24})
    monkeypatch.setattr(catalog, "total_memory_gb", lambda: 24)
    monkeypatch.setattr(routes, "inspect_local_model", lambda model: {
        "status": "ready", "error": None, "runtime": "reachable", "model_status": "installed"})
    data = tmp_path / "in"
    data.mkdir()
    client = TestClient(create_app(data, tmp_path / "out"), base_url="http://127.0.0.1")
    client.app.state.ctx.dictation_prefs.update({"local_model": "qwen3.5:4b"})

    local = next(r for r in client.get("/api/models").json()["roles"] if r["role"] == "local_ai")
    assert local["recommended"]["model"] == "gemma4:e4b"
    assert local["selected"] == {"model": "qwen3.5:4b", "family": "ollama", "custom": False}
    assert [o["id"] for o in local["options"]] == ["qwen3.5:2b", "qwen3.5:4b", "gemma4:e4b"]
    sizes = {o["id"]: o["size_label"] for o in local["options"]}
    assert sizes == {"qwen3.5:2b": "3.2 GB", "qwen3.5:4b": "4 GB", "gemma4:e4b": "9.5 GB"}
    assert all(o["size_bytes"] > 0 for o in local["options"])
    assert [o["fit"] for o in local["options"]] == ["fits", "fits", "fits"]
    assert local["recommended"]["low_memory"] is False
    assert local["recommended"]["reason"] == (
        "Recommended for this Mac's 24 GB of memory: the best cleanup and briefs in our tests.")
    speech = next(r for r in client.get("/api/models").json()["roles"] if r["role"] == "dictation")
    assert [o["fit"] for o in speech["options"]] == [None]
