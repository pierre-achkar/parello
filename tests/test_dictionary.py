"""Personal dictionary persistence, API validation and exact dictation expansion."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from parello.api.app import create_app
from parello.api.stores.dictionary import DictionaryPersistenceError, DictionaryStore


@pytest.fixture
def dictionary_client(tmp_path, monkeypatch):
    from parello.core import inference

    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(
        input_dir=tmp_path / "in",
        output_dir=tmp_path / "out",
        state_file=tmp_path / "state.json",
        settings_file=tmp_path / "settings.json",
        dictionary_file=tmp_path / "dictionary.json",
    )
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client


def test_legacy_entries_keep_ids_and_default_to_unstarred(tmp_path):
    path = tmp_path / "dictionary.json"
    path.write_text('[{"id":"legacy-id","term":"Parello","expansion":null}]', encoding="utf-8")

    store = DictionaryStore(path)

    assert store.list() == [{
        "id": "legacy-id", "term": "Parello", "expansion": None, "starred": False,
    }]


def test_add_rejects_unicode_casefold_duplicate_and_does_not_write(tmp_path):
    path = tmp_path / "dictionary.json"
    store = DictionaryStore(path)
    store.add("Straße", "Street")
    original = path.read_bytes()

    with pytest.raises(ValueError, match="already exists"):
        store.add("STRASSE", "Road")

    assert path.read_bytes() == original
    assert [entry["term"] for entry in store.list()] == ["Straße"]


def test_update_persists_expansion_and_star_without_changing_id(tmp_path):
    path = tmp_path / "dictionary.json"
    store = DictionaryStore(path)
    original = store.add("k8s", None)

    updated = store.update(original["id"], "K8s", "Kubernetes", True)
    restarted = DictionaryStore(path)

    assert updated == {
        "id": original["id"], "term": "K8s", "expansion": "Kubernetes", "starred": True,
    }
    assert restarted.list() == [updated]


def test_failed_duplicate_edit_keeps_memory_and_saved_file_unchanged(tmp_path):
    path = tmp_path / "dictionary.json"
    store = DictionaryStore(path)
    first = store.add("Parello", None)
    store.add("Wispr", None)
    before_entries = store.list()
    before_file = path.read_bytes()

    with pytest.raises(ValueError, match="already exists"):
        store.update(first["id"], "Wispr", "A different name", True)

    assert store.list() == before_entries
    assert path.read_bytes() == before_file


@pytest.mark.parametrize("operation", ["add", "update", "remove"])
def test_failed_atomic_save_keeps_memory_and_saved_file_unchanged(
    tmp_path, monkeypatch, operation
):
    path = tmp_path / "dictionary.json"
    store = DictionaryStore(path)
    entry = store.add("Parello", "Transcription")
    before_entries = store.list()
    before_file = path.read_bytes()

    def fail_replace(self, target):
        raise OSError("simulated disk failure")

    monkeypatch.setattr(type(path), "replace", fail_replace)
    with pytest.raises(DictionaryPersistenceError):
        if operation == "add":
            store.add("Wispr", "Flow")
        elif operation == "update":
            store.update(entry["id"], "Parello", "Updated", True)
        else:
            store.remove(entry["id"])

    assert store.list() == before_entries
    assert path.read_bytes() == before_file
    assert not list(tmp_path.glob("dictionary.json.tmp"))


def test_empty_edit_keeps_saved_entry_unchanged(tmp_path):
    path = tmp_path / "dictionary.json"
    store = DictionaryStore(path)
    entry = store.add("Parello", "Local transcription")
    before_file = path.read_bytes()

    with pytest.raises(ValueError, match="required"):
        store.update(entry["id"], "   ", "Changed", True)

    assert store.list() == [entry]
    assert path.read_bytes() == before_file


def test_expand_text_is_exact_case_insensitive_and_single_pass(tmp_path):
    store = DictionaryStore(tmp_path / "dictionary.json")
    store.add("k8s", "Kubernetes")
    store.add("kub", "k8s")

    assert store.expand_text("K8S and kube, but not kubectl") == "Kubernetes and kube, but not kubectl"
    assert store.expand_text("kub") == "k8s"


def test_expand_text_uses_full_unicode_casefold_boundaries(tmp_path):
    store = DictionaryStore(tmp_path / "dictionary.json")
    store.add("i", "one")

    assert store.expand_text("I") == "one"
    # Unicode regex IGNORECASE treats dotted capital I as equivalent to i,
    # while casefolding produces an extra combining dot. Do not partially
    # match one original character or look up a replacement under a different key.
    assert store.expand_text("İ") == "İ"


def test_casefold_expansion_cannot_match_inside_an_original_character(tmp_path):
    store = DictionaryStore(tmp_path / "dictionary.json")
    store.add("s", "letter")

    assert store.expand_text("ß") == "ß"


def test_combining_mark_keeps_base_letter_inside_the_same_word(tmp_path):
    store = DictionaryStore(tmp_path / "dictionary.json")
    store.add("a", "letter A")

    assert store.expand_text("a\u0301") == "a\u0301"


def test_put_updates_starred_entry_and_delete_remains_local(dictionary_client):
    added = dictionary_client.post("/api/dictionary", json={"term": "Kubernetes"})
    assert added.status_code == 201

    updated = dictionary_client.put(f"/api/dictionary/{added.json()['id']}", json={
        "term": "Kubernetes", "expansion": "K8s", "starred": True,
    })

    assert updated.status_code == 200
    assert updated.json()["starred"] is True
    assert dictionary_client.get("/api/dictionary").json()["entries"] == [updated.json()]
    assert dictionary_client.delete(f"/api/dictionary/{added.json()['id']}").status_code == 200
    assert dictionary_client.get("/api/dictionary").json()["entries"] == []


def test_api_rejects_duplicate_and_unknown_update(dictionary_client):
    first = dictionary_client.post("/api/dictionary", json={"term": "Straße"})
    duplicate = dictionary_client.post("/api/dictionary", json={"term": "STRASSE"})
    unknown = dictionary_client.put("/api/dictionary/missing", json={
        "term": "Parello", "starred": False,
    })

    assert first.status_code == 201
    assert duplicate.status_code == 400
    assert unknown.status_code == 404
    assert len(dictionary_client.get("/api/dictionary").json()["entries"]) == 1


@pytest.mark.parametrize("operation", ["add", "update", "delete"])
def test_api_reports_persistence_failure_without_claiming_mutation(
    dictionary_client, monkeypatch, operation
):
    store = dictionary_client.app.state.ctx.dictionary
    existing = store.add("Parello", "Transcription")

    def fail_save(entries):
        raise DictionaryPersistenceError("Could not save dictionary.")

    monkeypatch.setattr(store, "_save", fail_save)
    if operation == "add":
        response = dictionary_client.post("/api/dictionary", json={"term": "Wispr"})
    elif operation == "update":
        response = dictionary_client.put(f"/api/dictionary/{existing['id']}", json={
            "term": "Parello", "expansion": "Updated", "starred": True,
        })
    else:
        response = dictionary_client.delete(f"/api/dictionary/{existing['id']}")

    assert response.status_code == 503
    assert dictionary_client.get("/api/dictionary").json()["entries"] == [existing]


def test_persisted_dictionary_expansions_are_available_to_local_finalization(tmp_path):
    path = tmp_path / "dictionary.json"
    path.write_text(json.dumps([{
        "id": "legacy-id", "term": "k8s", "expansion": "Kubernetes",
    }]), encoding="utf-8")
    store = DictionaryStore(path)

    assert store.expand_text("I use K8S daily.") == "I use Kubernetes daily."
