"""Local snippet persistence, deterministic matching, and CRUD API."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from parello.api.app import create_app
from parello.api.stores.snippets import SnippetPersistenceError, SnippetStore
from parello.dictation.expansions import expand_exact_utterance


@pytest.fixture
def snippet_client(tmp_path, monkeypatch):
    from parello.core import inference

    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(
        input_dir=tmp_path / "in",
        output_dir=tmp_path / "out",
        state_file=tmp_path / "state.json",
        settings_file=tmp_path / "settings.json",
        dictionary_file=tmp_path / "dictionary.json",
        snippets_file=tmp_path / "snippets.json",
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client


def test_add_and_restart_preserves_trigger_and_multiline_body(tmp_path):
    path = tmp_path / "snippets.json"
    body = "Hello,\n\nVisit https://example.invalid/a?b=1\n\nRegards,\nA."
    store = SnippetStore(path)

    added = store.add("My email.", body)
    restarted = SnippetStore(path)

    assert added["trigger"] == "My email."
    assert added["body"] == body
    assert added["created_at"] == added["updated_at"]
    assert restarted.list() == [added]


def test_app_defaults_snippet_file_to_the_local_state_directory(tmp_path, monkeypatch):
    from parello.core import inference

    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(
        input_dir=tmp_path / "in",
        output_dir=tmp_path / "out",
        state_file=tmp_path / "state" / "jobs.json",
    )

    assert app.state.ctx.snippets.path == tmp_path / "state" / "snippets.json"
    saved = app.state.ctx.snippets.add("My email", "address@example.invalid")
    assert SnippetStore(tmp_path / "state" / "snippets.json").list() == [saved]


def test_update_preserves_id_and_creation_time(tmp_path):
    store = SnippetStore(tmp_path / "snippets.json")
    added = store.add("My email", "old")

    updated = store.update(added["id"], "My work email", "new\nbody")

    assert updated["id"] == added["id"]
    assert updated["created_at"] == added["created_at"]
    assert updated["updated_at"] >= added["updated_at"]
    assert SnippetStore(store.path).list() == [updated]


def test_duplicate_detection_uses_nfkc_casefold_and_edge_punctuation(tmp_path):
    store = SnippetStore(tmp_path / "snippets.json")
    store.add("Straße!", "first")

    with pytest.raises(ValueError, match="already exists"):
        store.add("STRASSE", "second")

    assert len(store.list()) == 1


@pytest.mark.parametrize("trigger", ["", "   ", "?!…", " , ! "])
def test_rejects_empty_normalized_triggers(tmp_path, trigger):
    store = SnippetStore(tmp_path / "snippets.json")

    with pytest.raises(ValueError, match="needs a phrase"):
        store.add(trigger, "body")


def test_body_limit_is_measured_in_characters_and_body_is_not_trimmed(tmp_path):
    store = SnippetStore(tmp_path / "snippets.json")
    body = "x" * 16_000 + "\n"

    with pytest.raises(ValueError, match="16,000"):
        store.add("Long body", body)

    exact_limit = "\n" + "x" * 15_999
    assert store.add("Allowed body", exact_limit)["body"] == exact_limit


@pytest.mark.parametrize("operation", ["add", "update", "remove"])
def test_failed_atomic_save_keeps_memory_and_file_unchanged(tmp_path, monkeypatch, operation):
    path = tmp_path / "snippets.json"
    store = SnippetStore(path)
    entry = store.add("My email", "address@example.invalid")
    before_entries = store.list()
    before_file = path.read_bytes()

    def fail_replace(self, target):
        raise OSError("simulated disk failure")

    monkeypatch.setattr(type(path), "replace", fail_replace)
    with pytest.raises(SnippetPersistenceError):
        if operation == "add":
            store.add("My work email", "changed")
        elif operation == "update":
            store.update(entry["id"], "My email", "changed")
        else:
            store.remove(entry["id"])

    assert store.list() == before_entries
    assert path.read_bytes() == before_file
    assert not list(tmp_path.glob("snippets.json.tmp"))


def test_delete_persists_across_restart(tmp_path):
    path = tmp_path / "snippets.json"
    store = SnippetStore(path)
    entry = store.add("My email", "address@example.invalid")

    assert store.remove(entry["id"]) is True
    assert SnippetStore(path).list() == []
    assert store.remove(entry["id"]) is False


def test_exact_utterance_expansion_ignores_case_edge_punctuation_and_spacing():
    body = "Hello,\n\nhttps://example.invalid\n"
    snippets = [{"trigger": "My email", "body": body}]

    assert expand_exact_utterance("  ‘MY   EMAIL’!  ", snippets) == body


def test_expansion_rejects_in_sentence_matches_and_never_recurses():
    snippets = [
        {"trigger": "my email", "body": "work email"},
        {"trigger": "work email", "body": "recursive result"},
    ]

    assert expand_exact_utterance("Please use my email tomorrow.", snippets) is None
    assert expand_exact_utterance("My email.", snippets) == "work email"


def test_api_supports_crud_duplicate_validation_and_persistence(snippet_client):
    added = snippet_client.post("/api/snippets", json={
        "trigger": "My email.", "body": "address@example.invalid\nRegards",
    })
    duplicate = snippet_client.post("/api/snippets", json={
        "trigger": "MY EMAIL", "body": "another body",
    })
    updated = snippet_client.put(f"/api/snippets/{added.json()['id']}", json={
        "trigger": "My new email", "body": "new\nbody",
    })
    missing = snippet_client.put("/api/snippets/missing", json={
        "trigger": "Missing", "body": "body",
    })

    assert added.status_code == 201
    assert duplicate.status_code == 400
    assert updated.status_code == 200
    assert missing.status_code == 404
    assert updated.json()["id"] == added.json()["id"]
    assert updated.json()["body"] == "new\nbody"
    assert snippet_client.get("/api/snippets").json() == {"snippets": [updated.json()]}
    assert snippet_client.delete(f"/api/snippets/{added.json()['id']}").status_code == 200
    assert snippet_client.get("/api/snippets").json() == {"snippets": []}


@pytest.mark.parametrize("operation", ["add", "update", "delete"])
def test_api_reports_persistence_failure_without_claiming_mutation(
    snippet_client, monkeypatch, operation
):
    store = snippet_client.app.state.ctx.snippets
    existing = store.add("My email", "address@example.invalid")

    def fail_save(entries):
        raise SnippetPersistenceError("Could not save snippets. Please try again.")

    monkeypatch.setattr(store, "_save", fail_save)
    if operation == "add":
        response = snippet_client.post("/api/snippets", json={
            "trigger": "My work email", "body": "new address",
        })
    elif operation == "update":
        response = snippet_client.put(f"/api/snippets/{existing['id']}", json={
            "trigger": existing["trigger"], "body": "new address",
        })
    else:
        response = snippet_client.delete(f"/api/snippets/{existing['id']}")

    assert response.status_code == 503
    assert store.list() == [existing]
