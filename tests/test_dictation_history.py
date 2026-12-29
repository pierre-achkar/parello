"""Durable history for local dictations, independent of file-transcription jobs."""

from __future__ import annotations

import struct
import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from parello.api.app import create_app
from parello.api.stores.dictation_history import DictationHistory


SESSION = "00000000-0000-4000-8000-000000000001"


def _command(session_id, seq, kind, payload=None):
    return {"version": 1, "session_id": session_id, "seq": seq,
            "type": kind, "payload": payload or {}}


def _frame(session_id=SESSION, sequence=1):
    samples = (0.25, -0.5, 0.125)
    return (uuid.UUID(session_id).bytes + struct.pack("<Q", sequence)
            + struct.pack("<3f", *samples))


def _complete_synthetic_session(client, session_id=SESSION):
    with client.websocket_connect("/api/dictation", headers={"host": "127.0.0.1"}) as ws:
        ws.send_json(_command(session_id, 0, "start", {"language": "en", "cleanup": True}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame(session_id))
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(session_id, 2, "stop"))
        terminal = None
        while terminal is None:
            event = ws.receive_json()
            if event["type"] in {"result", "cancelled", "error"}:
                terminal = event
        return terminal


def test_duplicate_session_is_not_duplicated(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")

    first = store.add(sample_dictation)
    second = store.add(sample_dictation)

    assert second == first
    assert len(store.list()["items"]) == 1
    assert store.list()["items"][0]["session_id"] == sample_dictation["session_id"]


def test_duplicate_session_does_not_replace_the_first_completed_result(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    record_id = store.add(sample_dictation)

    assert store.add({**sample_dictation, "final_text": "late duplicate"}) == record_id
    assert store.get(record_id)["final_text"] == sample_dictation["final_text"]


def test_cursor_pagination_is_stable_when_timestamps_match(tmp_path, sample_dictation):
    same_time = datetime(2026, 10, 20, tzinfo=timezone.utc)
    store = DictationHistory(tmp_path / "dictations.sqlite", clock=lambda: same_time)
    sessions = [f"00000000-0000-4000-8000-{number:012d}" for number in (1, 2, 3)]
    for session_id in sessions:
        store.add({**sample_dictation, "session_id": session_id})

    first = store.list(limit=2)
    second = store.list(before=first["next_cursor"], limit=2)

    seen = [item["session_id"] for item in first["items"] + second["items"]]
    assert len(seen) == len(set(seen)) == 3
    assert seen == sorted(sessions, reverse=True)
    assert second["next_cursor"] is None


def test_search_treats_unicode_and_sql_wildcards_as_literal_text(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    store.add({**sample_dictation, "raw_text": "Straße 100%_ready مرحبا"})
    store.add({**sample_dictation, "session_id": "00000000-0000-4000-8000-000000000002",
               "raw_text": "ordinary transcript"})

    assert len(store.list(query="STRASSE")["items"]) == 1
    assert len(store.list(query="100%_ready")["items"]) == 1
    assert len(store.list(query="مرحبا")["items"]) == 1
    assert store.list(query="%' OR 1=1 --")["items"] == []


def test_paste_acknowledgement_is_session_bound_and_one_shot(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    record_id = store.add(sample_dictation)

    assert not store.acknowledge_paste(record_id, "00000000-0000-4000-8000-000000000002", "verified", "insertedVerified")
    assert store.acknowledge_paste(record_id, sample_dictation["session_id"], "verified", "insertedVerified")
    assert not store.acknowledge_paste(record_id, sample_dictation["session_id"], "failed", "dispatchFailed")
    assert not store.acknowledge_paste("missing", sample_dictation["session_id"], "verified", "insertedVerified")

    item = store.list()["items"][0]
    assert item["paste_status"] == "verified"
    assert item["paste_reason"] == "insertedVerified"
    assert item["paste_at"]


def test_delete_removes_only_the_requested_history_record(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    first = store.add(sample_dictation)
    second = store.add({**sample_dictation, "session_id": "00000000-0000-4000-8000-000000000002"})

    assert store.delete(first)
    assert not store.delete(first)
    assert [item["id"] for item in store.list()["items"]] == [second]


def test_completed_socket_session_is_saved_before_result_and_survives_restart(
    persistent_dictation_client,
):
    client, app, state = persistent_dictation_client
    client.post("/api/dictation-preferences", json={"cleanup_enabled": True})

    result = _complete_synthetic_session(client)

    assert result["type"] == "result"
    assert result["payload"]["history_status"] == "saved"
    assert result["payload"]["history_id"]
    items = client.get("/api/dictation-history").json()["items"]
    assert len(items) == 1
    assert items[0]["raw_text"] == "hello world"
    assert items[0]["final_text"] == "HELLO WORLD"
    assert items[0]["backend"] == "parakeet"

    restarted = create_app(
        input_dir=app.state.ctx.input_dir,
        output_dir=app.state.ctx.output_dir,
        state_file=state / "jobs.json",
        settings_file=state / "settings.json",
        dictionary_file=state / "dictionary.json",
    )
    with TestClient(restarted, base_url="http://127.0.0.1") as after_restart:
        assert after_restart.get("/api/dictation-history").json()["items"] == items


def test_history_off_skips_persistence_and_result_says_so(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    response = client.post("/api/dictation-preferences", json={"history_enabled": False})
    assert response.status_code == 200

    result = _complete_synthetic_session(
        client, "00000000-0000-4000-8000-000000000002"
    )

    assert result["payload"]["history_status"] == "disabled"
    assert "history_id" not in result["payload"]
    assert client.get("/api/dictation-history").json()["items"] == []


def test_cancelled_socket_session_is_not_saved(persistent_dictation_client):
    client, _app, _state = persistent_dictation_client
    with client.websocket_connect("/api/dictation", headers={"host": "127.0.0.1"}) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": True}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "cancel"))
        assert ws.receive_json()["type"] == "cancelled"

    assert client.get("/api/dictation-history").json()["items"] == []
    assert list((_app.state.ctx.output_dir).glob("*.wav")) == []


def test_history_routes_filter_delete_and_acknowledge_once(persistent_dictation_client, sample_dictation):
    client, app, _state = persistent_dictation_client
    record_id = app.state.ctx.dictation_history.add(sample_dictation)

    listed = client.get("/api/dictation-history", params={"query": "100%"})
    assert listed.status_code == 200
    assert listed.json()["items"] == []
    assert len(client.get("/api/dictation-history").json()["items"]) == 1

    body = {"session_id": SESSION, "status": "dispatched", "reason": "insertedUnverified"}
    ack = client.post(f"/api/dictation-history/{record_id}/paste", json=body)
    assert ack.status_code == 200
    assert ack.json() == {"ok": True}
    assert client.post(f"/api/dictation-history/{record_id}/paste", json=body).status_code == 409
    assert client.delete(f"/api/dictation-history/{record_id}").status_code == 204
    assert client.delete(f"/api/dictation-history/{record_id}").status_code == 404


def test_cleanup_retry_uses_saved_raw_text_and_model_without_changing_paste_outcome(
    persistent_dictation_client, sample_dictation
):
    client, app, _state = persistent_dictation_client
    record_id = app.state.ctx.dictation_history.add(sample_dictation)
    app.state.ctx.dictation_prefs.update({"local_model": "mistral:7b"})
    app.state.ctx.dictation_history.acknowledge_paste(
        record_id, sample_dictation["session_id"], "verified", "insertedVerified"
    )
    before = app.state.ctx.dictation_history.get(record_id)

    response = client.post(f"/api/dictation-history/{record_id}/cleanup")

    assert response.status_code == 200
    updated = response.json()
    assert updated["raw_text"] == sample_dictation["raw_text"]
    assert updated["final_text"] == sample_dictation["raw_text"].upper()
    assert updated["cleanup_status"] == "completed"
    assert updated["cleanup_model"] == "mistral:7b"
    assert updated["paste_status"] == "verified"
    assert updated["paste_reason"] == "insertedVerified"
    assert updated["paste_at"] == before["paste_at"]
    assert app.state.ctx.inference.held is False


def test_cleanup_retry_reapplies_local_dictionary_replacements(persistent_dictation_client):
    client, app, _state = persistent_dictation_client
    app.state.ctx.dictionary.add("k8s", "Kubernetes")
    record_id = app.state.ctx.dictation_history.add({
        "session_id": SESSION,
        "raw_text": "I use k8s daily.",
        "final_text": "I use k8s daily.",
        "language": "en",
        "backend": "parakeet",
        "model_id": "local-test-model",
        "duration_s": 1.0,
        "timing_ms": {"transcription": 100, "cleanup": None, "total": 100},
        "cleanup_status": "skipped",
    })

    response = client.post(f"/api/dictation-history/{record_id}/cleanup")

    assert response.status_code == 200
    assert response.json()["raw_text"] == "I use k8s daily."
    assert response.json()["final_text"] == "I USE Kubernetes DAILY."


def test_cleanup_retry_failure_keeps_the_raw_transcript_recoverable(
    persistent_dictation_client, sample_dictation
):
    client, app, _state = persistent_dictation_client
    record_id = app.state.ctx.dictation_history.add(sample_dictation)
    app.state.ctx.dictation_cleanup = lambda *_args, **_kwargs: (_ for _ in ()).throw(RuntimeError())

    response = client.post(f"/api/dictation-history/{record_id}/cleanup")

    assert response.status_code == 200
    updated = response.json()
    assert updated["raw_text"] == sample_dictation["raw_text"]
    assert updated["final_text"] == sample_dictation["raw_text"]
    assert updated["cleanup_status"] == "failed"
    assert updated["cleanup_warning"]
    assert updated["paste_status"] is None
    assert app.state.ctx.inference.held is False


def test_desktop_auth_protects_history_and_retention_preferences(desktop_client):
    assert desktop_client.get("/api/dictation-history").status_code == 401
    assert desktop_client.get("/api/dictation-preferences").status_code == 401
    assert desktop_client.post("/api/dictation-preferences", json={"history_enabled": False}).status_code == 401
    assert desktop_client.post("/api/dictation-history/record/cleanup").status_code == 401


def test_failed_history_write_is_visible_without_repeating_inference(fake_service):
    from parello.dictation.service import DictationService

    def fail_to_save(_record):
        raise OSError("disk full")

    service = DictationService(
        stt=fake_service.stt,
        cleanup=fake_service.cleanup,
        coordinator=fake_service.coordinator,
        history_sink=fail_to_save,
        clock=fake_service.clock,
        emit=lambda event: fake_service.events.append(event),
    )
    service.start(SESSION, {"language": "en", "cleanup": True})
    service.feed(_frame())
    service.stop(SESSION)

    results = [event for event in fake_service.events if event["type"] == "result"]
    assert len(results) == 1
    assert results[0]["payload"]["history_status"] == "failed"
    assert results[0]["payload"]["history_warning"]
    assert len(fake_service.stt.method_thread_ids["finish"]) == 1


def test_pending_cleanup_is_stored_then_replaced_by_the_cleaned_copy(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    record_id = store.add({**sample_dictation, "cleanup_status": "pending"})
    assert store.get(record_id)["cleanup_status"] == "pending"

    updated = store.update_cleanup(
        record_id, final_text="Cleaned.", cleanup_status="completed",
        cleanup_model="m", cleanup_warning=None, cleanup_ms=5,
    )

    assert updated["cleanup_status"] == "completed" and updated["raw_text"] == sample_dictation["raw_text"]


def test_use_original_restores_raw_text_and_old_databases_migrate(tmp_path, sample_dictation):
    import sqlite3
    path = tmp_path / "dictations.sqlite"
    store = DictationHistory(path)
    record_id = store.add({**sample_dictation, "raw_text": "um hello", "final_text": "Hello.",
                           "cleanup_status": "completed", "cleanup_mode": "polished"})
    assert store.get(record_id)["cleanup_mode"] == "polished"

    restored = store.use_original(record_id)
    assert restored["final_text"] == "um hello" and restored["raw_text"] == "um hello"
    assert restored["cleanup_status"] == "skipped"
    assert store.use_original("missing") is None

    with sqlite3.connect(path) as connection:  # downgrade to schema 1
        connection.execute("ALTER TABLE dictations DROP COLUMN cleanup_mode")
        connection.execute("ALTER TABLE dictations DROP COLUMN cleaned_text")
        connection.execute("PRAGMA user_version = 1")
    assert DictationHistory(path).get(record_id)["cleanup_mode"] is None


def test_use_original_route(persistent_dictation_client):
    client, app, _ = persistent_dictation_client
    app.state.ctx.dictation_history.add({
        "session_id": "00000000-0000-4000-8000-0000000000aa", "raw_text": "um hi", "final_text": "Hi.",
        "duration_s": 1, "timing_ms": {}, "cleanup_status": "completed", "cleanup_mode": "polished"})
    record_id = client.get("/api/dictation-history").json()["items"][0]["id"]
    assert client.post(f"/api/dictation-history/{record_id}/use-original").json()["final_text"] == "um hi"
    assert client.post("/api/dictation-history/nope/use-original").status_code == 404


def test_original_and_cleaned_text_can_be_swapped_without_losing_either(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    record_id = store.add({**sample_dictation, "raw_text": "um hello", "final_text": "Hello.", "cleanup_status": "completed"})
    store.use_original(record_id)
    assert store.use_original(record_id)["cleaned_text"] == "Hello.", "a second press must not overwrite the cleaned text"
    back = store.use_cleaned(record_id)
    assert (back["final_text"], back["cleanup_status"], back["cleaned_text"]) == ("Hello.", "completed", None)
    assert store.use_cleaned(record_id)["final_text"] == "Hello."
    assert store.use_cleaned("missing") is None


def test_use_cleaned_route(persistent_dictation_client):
    client, app, _ = persistent_dictation_client
    app.state.ctx.dictation_history.add({
        "session_id": "00000000-0000-4000-8000-0000000000ab", "raw_text": "um hi", "final_text": "Hi.",
        "duration_s": 1, "timing_ms": {}, "cleanup_status": "completed", "cleanup_mode": "polished"})
    record_id = client.get("/api/dictation-history").json()["items"][0]["id"]
    client.post(f"/api/dictation-history/{record_id}/use-original")
    assert client.post(f"/api/dictation-history/{record_id}/use-cleaned").json()["final_text"] == "Hi."
    assert client.post("/api/dictation-history/nope/use-cleaned").status_code == 404


@pytest.mark.parametrize("found", [1, 2, 3])
def test_0_1_2_still_opens_a_history_this_version_has_used(tmp_path, sample_dictation, found):
    """0.1.2 does not start when the number is above 2, so a new column must not raise it. 3 came from builds before 0.2.0."""
    import sqlite3
    path = tmp_path / "dictations.sqlite"
    record_id = DictationHistory(path).add(sample_dictation)
    with sqlite3.connect(path) as connection:
        if found < 3:
            connection.execute("ALTER TABLE dictations DROP COLUMN cleaned_text")
        if found < 2:
            connection.execute("ALTER TABLE dictations DROP COLUMN cleanup_mode")
        connection.execute(f"PRAGMA user_version = {found}")
    assert DictationHistory(path).use_original(record_id)["cleaned_text"] == sample_dictation["final_text"]
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 2
    assert DictationHistory(path).get(record_id)["cleaned_text"] == sample_dictation["final_text"], "opening it again changes nothing"


def test_a_history_from_a_later_version_is_refused_and_left_alone(tmp_path):
    import sqlite3
    path = tmp_path / "dictations.sqlite"
    DictationHistory(path)
    with sqlite3.connect(path) as connection:
        connection.execute("PRAGMA user_version = 4")
    with pytest.raises(RuntimeError, match="newer Parello version"):
        DictationHistory(path)
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 4


def test_total_counts_everything_not_just_the_page(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    for n in range(1, 4):
        store.add({**sample_dictation, "session_id": f"00000000-0000-4000-8000-00000000000{n}"})
    assert store.list(limit=1)["total"] == 3


def test_only_a_successful_cleanup_drops_the_set_aside_text(tmp_path, sample_dictation):
    store = DictationHistory(tmp_path / "dictations.sqlite")
    record_id = store.add({**sample_dictation, "raw_text": "um hello", "final_text": "Hello.", "cleanup_status": "completed"})
    store.use_original(record_id)
    retry = {"cleanup_model": None, "cleanup_warning": None, "cleanup_ms": 1}
    for status in ("pending", "failed", "skipped"):
        assert store.update_cleanup(record_id, final_text="um hello", cleanup_status=status, **retry)["cleaned_text"] == "Hello."
    assert store.update_cleanup(record_id, final_text="Hi.", cleanup_status="completed", **retry)["cleaned_text"] is None
