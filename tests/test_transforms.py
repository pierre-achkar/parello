"""Persistent local Transform presets and validated CRUD API."""

from parello.api.app import create_app
from parello.api.stores.transforms import TransformStore


def test_transform_store_returns_copies(transform_store):
    draft = transform_store.get("minimal-cleanup")
    draft["prompt"] = "unsaved edit"

    assert transform_store.get("minimal-cleanup")["prompt"] != "unsaved edit"


def test_transform_api_starts_with_built_in_local_presets(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client

    response = client.get("/api/transforms")

    assert response.status_code == 200
    transforms = response.json()["transforms"]
    assert [item["id"] for item in transforms] == ["minimal-cleanup", "concise-rewrite"]
    assert all(item["is_builtin"] and item["prompt"].strip() for item in transforms)


def test_dictation_capabilities_report_local_profile_independent_of_brief_provider(
    persistent_dictation_client, monkeypatch
):
    import parello.api.capabilities as capability_module

    client, _app, _state = persistent_dictation_client
    profiles = [
        {"backend": "parakeet", "model": "parakeet-local", "available": True,
         "cached": True, "partials": True, "languages": ["de", "en"]},
    ]

    class LocalModel:
        def __init__(self, model):
            self.model = model

        def inspect(self):
            return {"status": "ready", "model": self.model, "size_bytes": 3_300_000_000,
                    "context_length": 8192, "error": None}

    monkeypatch.setattr(capability_module, "dictation_stt_profiles", lambda: profiles)
    monkeypatch.setattr(capability_module, "LocalOllamaClient", LocalModel)
    client.post("/api/dictation-preferences", json={
        "language": "de", "stt_profile": "fast", "local_model": "qwen3.5:4b",
    })

    response = client.get("/api/dictation-capabilities")

    assert response.status_code == 200
    data = response.json()
    assert data["stt"] == {
        "status": "ready", "backend": "parakeet", "model": "parakeet-local",
        "cached": True, "profile": "fast", "language": "de",
        "language_compatible": True, "partials": True, "error": None,
    }
    assert data["cleanup"]["model"] == "qwen3.5:4b"
    assert data["cleanup"]["size_bytes"] == 3_300_000_000
    assert data["cleanup"]["latency_profile"]["p95_ms"]["10_second_utterance"] == 893
    assert data["cleanup"]["memory_profile"]["combined_rss"] == "4.38 GiB at the STT snapshot"


def test_selected_transform_is_returned_as_a_stable_copy(persistent_dictation_client):
    client, app, _state = persistent_dictation_client
    custom = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()

    selected = app.state.ctx.transforms.get_selected()
    assert selected == custom
    selected["prompt"] = "later mutation"
    assert app.state.ctx.transforms.get(custom["id"])["prompt"] == custom["prompt"]
    assert app.state.ctx.transforms.remove(custom["id"], "minimal-cleanup")
    assert selected["id"] == custom["id"]
    assert app.state.ctx.transforms.get("minimal-cleanup")["id"] == "minimal-cleanup"


def test_custom_transform_round_trips_and_survives_app_restart(persistent_dictation_client):
    client, _app, state = persistent_dictation_client
    prompt = "  Preserve the writer's voice.\nKeep every number.  "

    created = client.post("/api/transforms", json={"name": "Careful edit", "prompt": prompt})

    assert created.status_code == 201
    transform = created.json()
    assert transform["name"] == "Careful edit"
    assert transform["prompt"] == prompt
    assert transform["is_builtin"] is False

    app = create_app(
        input_dir=state.parent / "input",
        output_dir=state.parent / "output",
        state_file=state / "jobs.json",
        settings_file=state / "settings.json",
        dictionary_file=state / "dictionary.json",
    )
    assert app.state.ctx.transforms.get(transform["id"]) == transform


def test_creating_transform_selects_it_in_the_same_persistent_write(persistent_dictation_client):
    client, app, state = persistent_dictation_client

    created = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    })

    assert created.status_code == 201
    transform = created.json()
    assert app.state.ctx.transforms.selected_transform_id == transform["id"]
    assert client.get("/api/transforms").json()["selected_transform_id"] == transform["id"]

    restarted = create_app(
        input_dir=state.parent / "input",
        output_dir=state.parent / "output",
        state_file=state / "jobs.json",
        settings_file=state / "settings.json",
        dictionary_file=state / "dictionary.json",
    )
    assert restarted.state.ctx.transforms.selected_transform_id == transform["id"]


def test_selected_transform_is_valid_and_survives_restart(persistent_dictation_client):
    client, _app, state = persistent_dictation_client
    custom = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()

    saved = client.put("/api/transforms/selection", json={"transform_id": custom["id"]})
    invalid = client.put("/api/transforms/selection", json={"transform_id": "missing"})

    assert saved.status_code == 200
    assert saved.json()["selected_transform_id"] == custom["id"]
    assert invalid.status_code == 404

    app = create_app(
        input_dir=state.parent / "input",
        output_dir=state.parent / "output",
        state_file=state / "jobs.json",
        settings_file=state / "settings.json",
        dictionary_file=state / "dictionary.json",
    )
    assert app.state.ctx.transforms.selected_transform_id == custom["id"]


def test_selected_custom_transform_needs_valid_replacement_before_delete(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    custom = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()
    client.put("/api/transforms/selection", json={"transform_id": custom["id"]})

    blocked = client.delete(f"/api/transforms/{custom['id']}")
    bad_replacement = client.delete(
        f"/api/transforms/{custom['id']}?replacement_id=missing",
    )
    self_replacement = client.delete(
        f"/api/transforms/{custom['id']}?replacement_id={custom['id']}",
    )

    assert blocked.status_code == 409
    assert bad_replacement.status_code == 404
    assert self_replacement.status_code == 400
    assert client.get("/api/transforms").json()["selected_transform_id"] == custom["id"]

    removed = client.delete(
        f"/api/transforms/{custom['id']}?replacement_id=concise-rewrite",
    )
    assert removed.status_code == 200
    assert client.get("/api/transforms").json()["selected_transform_id"] == "concise-rewrite"


def test_custom_prompt_validation_keeps_existing_transform_unchanged(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    created = client.post("/api/transforms", json={"name": "Careful edit", "prompt": "Keep the meaning."})
    transform = created.json()

    empty = client.put(
        f"/api/transforms/{transform['id']}",
        json={"name": "Careful edit", "prompt": "  "},
    )
    oversized = client.put(
        f"/api/transforms/{transform['id']}",
        json={"name": "Careful edit", "prompt": "x" * 2001},
    )

    assert empty.status_code == 400
    assert oversized.status_code == 400
    assert client.get("/api/transforms").json()["transforms"][-1] == transform


def test_reset_builtin_restores_its_default_without_changing_custom_prompt(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    defaults = client.get("/api/transforms").json()["transforms"]
    original = defaults[0]
    custom = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()
    changed = client.put(f"/api/transforms/{original['id']}", json={
        "name": original["name"], "prompt": "Temporary preset edit.",
    })

    assert changed.status_code == 200
    reset = client.post(f"/api/transforms/{original['id']}/reset")

    assert reset.status_code == 200
    assert reset.json() == original
    assert client.get("/api/transforms").json()["transforms"][-1] == custom


def test_delete_removes_custom_transform_but_keeps_builtins(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    custom = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()
    client.put("/api/transforms/selection", json={"transform_id": "minimal-cleanup"})

    deleted = client.delete(f"/api/transforms/{custom['id']}")
    protected = client.delete("/api/transforms/minimal-cleanup")

    assert deleted.status_code == 200
    assert protected.status_code == 400
    assert [item["id"] for item in client.get("/api/transforms").json()["transforms"]] == [
        "minimal-cleanup", "concise-rewrite",
    ]


def test_failed_transform_save_keeps_old_prompt_and_file(persistent_dictation_client, monkeypatch):
    from pathlib import Path

    client, app, _state = persistent_dictation_client
    created = client.post("/api/transforms", json={
        "name": "Careful edit", "prompt": "Keep the writer's voice.",
    }).json()
    transforms = app.state.ctx.transforms
    before_file = transforms.path.read_bytes()
    original_replace = Path.replace

    def fail_transform_replace(path, target):
        if path == transforms.path.with_suffix(transforms.path.suffix + ".tmp"):
            raise OSError("disk unavailable")
        return original_replace(path, target)

    monkeypatch.setattr(Path, "replace", fail_transform_replace)
    failed = client.put(f"/api/transforms/{created['id']}", json={
        "name": "Careful edit", "prompt": "A new prompt.",
    })

    assert failed.status_code == 503
    assert client.get("/api/transforms").json()["transforms"][-1] == created
    assert transforms.path.read_bytes() == before_file
    assert not transforms.path.with_suffix(transforms.path.suffix + ".tmp").exists()


def test_only_an_edited_builtin_is_listed_as_edited(tmp_path):
    store = TransformStore(tmp_path / "transforms.json")
    assert not any("edited" in item for item in store.list())
    store.update("minimal-cleanup", "Minimal cleanup", "My own wording.")
    assert [item["id"] for item in store.list() if item.get("edited")] == ["minimal-cleanup"]
    store.reset("minimal-cleanup")
    assert not any("edited" in item for item in store.list())
