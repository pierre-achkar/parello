import json

from fastapi.testclient import TestClient

from parello.api import create_app
from parello.api.capabilities import preferred_models
from parello.api.stores import dictation_prefs, prefs
from parello.core import catalog


def test_beta_offers_one_model_for_every_speech_role():
    for role in catalog.SPEECH_ROLES:
        assert [entry["id"] for entry in catalog.ENTRIES if role in entry["roles"]] == [
            catalog.PARAKEET_ID
        ]
        assert catalog.resolve(role, "mlx:someone/old-model", "auto", {})["model"] == catalog.PARAKEET_ID


def test_upgrade_keeps_preferences_and_ignores_retired_speech_models(tmp_path):
    path = tmp_path / "dictation.json"
    path.write_text(json.dumps({
        "version": 1, "dictation_model": "old/speech-model", "stt_profile": "accurate",
        "history_enabled": False, "language": "de", "local_model": "llama3:8b",
    }))
    actual = dictation_prefs.DictationPrefs(path).get()
    assert not actual["history_enabled"]
    assert actual["language"] == "de" and actual["local_model"] == "llama3:8b"
    assert actual["dictation_model"] == "" and actual["stt_profile"] == "fast"
    assert prefs.clean({"final_model": "old/speech-model", "language": "de"})["language"] == "de"
    assert prefs.clean({"final_model": "old/speech-model"})["final_model"] == ""
    assert prefs.clean({"language": "ar"})["language"] == "auto"
    final = preferred_models("both")
    assert (final["asr_backend"], final["asr_model"]) == ("parakeet", catalog.PARAKEET_ID)
    speakers_only = preferred_models("diarize")
    assert speakers_only["asr_backend"] is None and speakers_only["asr_model"] is None


def test_api_exposes_one_shared_speech_download(tmp_path, monkeypatch):
    app = create_app(tmp_path / "in", tmp_path / "out")
    client = TestClient(app, base_url="http://127.0.0.1")
    monkeypatch.setattr("parello.core.asr.module_available", lambda _: True)
    monkeypatch.setattr(catalog, "is_ready", lambda *_: False)
    calls = []

    def start(family, *, role, model):
        calls.append((family, role, model))
        return {"model": model}

    monkeypatch.setattr(app.state.ctx.dictation_model_setup, "start", start)
    rows = client.get("/api/models?include_catalog=true").json()["roles"]
    for row in rows[:2]:
        assert [option["id"] for option in row["options"]] == [catalog.PARAKEET_ID]
        assert len(row["options"][0]["language_options"]) == 25
    assert rows[1]["live_info"]["model"] == catalog.PARAKEET_ID
    assert rows[2]["role"] == "local_ai"
    for role in catalog.SPEECH_ROLES:
        assert client.post(f"/api/models/{role}/download").status_code == 202
        assert client.put(f"/api/models/{role}", json={"model": "old/speech", "family": "mlx"}).status_code == 400
    assert calls == [("parakeet", role, catalog.PARAKEET_ID) for role in catalog.SPEECH_ROLES]
    assert client.put("/api/models/local_ai", json={"model": "llama3:8b"}).status_code == 200
    assert client.get("/api/settings").json()["llm_local_model"] == "llama3:8b"
    assert client.post("/api/dictation-preferences", json={"language": "ar"}).status_code == 400


def test_polishing_and_disk_warnings_remain_separate():
    assert catalog.recommend("polishing", "auto", {"memory_gb": 8})["low_memory"]
    assert not catalog.recommend("polishing", "auto", {"memory_gb": 16})["low_memory"]
    item = catalog.entry(catalog.PARAKEET_ID)
    assert catalog.disk_warning(item, {"free_disk_gb": 4})
    assert catalog.disk_warning(item, {"free_disk_gb": 5}) is None


def test_model_readiness_is_checked_once_for_all_speech_roles(tmp_path, monkeypatch):
    app = create_app(tmp_path / "in", tmp_path / "out")
    client = TestClient(app, base_url="http://127.0.0.1")
    monkeypatch.setattr("parello.core.asr.module_available", lambda _: True)
    probes = []

    def ready(family, model):
        probes.append((family, model))
        return len(probes) == 1

    monkeypatch.setattr(catalog, "is_ready", ready)
    rows = client.get("/api/models?include_catalog=true").json()["roles"]
    assert rows[0]["ready"] and rows[1]["ready"] and rows[1]["live_info"]["ready"]
    assert probes == [("parakeet", catalog.PARAKEET_ID)]


def test_compatible_legacy_model_update_keeps_english_german_switching(tmp_path):
    app = create_app(tmp_path / "in", tmp_path / "out")
    client = TestClient(app, base_url="http://127.0.0.1")
    assert client.post("/api/settings", json={"language": "en-de"}).json()["language"] == "en-de"
    response = client.put("/api/models/meeting?include_catalog=true", json={"model": catalog.PARAKEET_ID})
    assert response.status_code == 200
    assert response.json()["language_reset"] is False
    assert client.get("/api/settings").json()["language"] == "en-de"


def test_readiness_falls_back_from_incomplete_prepared_snapshot(tmp_path, monkeypatch):
    hub = tmp_path / "hub"
    monkeypatch.setenv("HF_HUB_CACHE", str(hub))
    monkeypatch.setattr("parello.core.asr.module_available", lambda module: module == "parakeet_mlx")
    repo = hub / "models--mlx-community--parakeet-tdt-0.6b-v3"
    refs = repo / "refs"
    refs.mkdir(parents=True)
    for ref, revision in (("parello-prepared", "a" * 40), ("main", "b" * 40)):
        (refs / ref).write_text(revision)
        snapshot = repo / "snapshots" / revision
        snapshot.mkdir(parents=True)
        (snapshot / "config.json").write_text("{}")
        if ref == "main":
            (snapshot / "model.safetensors").write_bytes(b"fixture")

    app = create_app(tmp_path / "in", tmp_path / "out")
    client = TestClient(app, base_url="http://127.0.0.1")
    assert client.get("/api/capabilities").json()["dictation_stt"]["profiles"][0]["cached"]
    assert client.get("/api/dictation-capabilities").json()["stt"]["cached"]
