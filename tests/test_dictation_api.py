"""The dictation socket preserves the shared v1 protocol and session owner."""

from __future__ import annotations

import json
import struct
import threading
import uuid

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from parello.api.app import create_app


SESSION = "00000000-0000-4000-8000-000000000001"
HOST = {"host": "127.0.0.1"}


def _observe_route_cancel(monkeypatch):
    from parello.dictation.service import DictationService

    services = []
    entered = threading.Event()
    original_cancel = DictationService.cancel

    def observe_cancel(service, session_id):
        services.append(service)
        entered.set()
        return original_cancel(service, session_id)

    monkeypatch.setattr(DictationService, "cancel", observe_cancel)
    return services, entered


@pytest.fixture
def dictation_client(tmp_path, fake_service):
    app = create_app(tmp_path / "input", tmp_path / "output")
    ctx = app.state.ctx
    ctx.dictation_stt = fake_service.stt
    ctx.dictation_cleanup = fake_service.cleanup
    ctx.dictation_history_sink = fake_service.history.append
    ctx.inference = fake_service.coordinator
    ctx.dictation_prefs.update({"cleanup_enabled": False})
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client


def _command(session_id, seq, kind, payload=None):
    return {"version": 1, "session_id": session_id, "seq": seq,
            "type": kind, "payload": payload or {}}


def _frame(session_id=SESSION, sequence=1):
    samples = (0.25, -0.5, 0.125)
    return (uuid.UUID(session_id).bytes + struct.pack("<Q", sequence)
            + struct.pack("<3f", *samples))


def test_socket_streams_one_local_result_with_monotonic_server_events(dictation_client):
    with dictation_client.websocket_connect(
        "/api/dictation", headers={**HOST, "origin": "http://127.0.0.1"}
    ) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        events = [ws.receive_json(), ws.receive_json()]
        ws.send_bytes(_frame())
        events.append(ws.receive_json())
        ws.send_json(_command(SESSION, 2, "stop"))
        events.extend((ws.receive_json(), ws.receive_json()))

    assert [event["type"] for event in events] == [
        "loading", "ready", "partial", "transcribing", "result",
    ]
    assert [event["seq"] for event in events] == list(range(5))
    assert events[-1]["payload"]["raw_text"] == "hello world"
    assert events[-1]["payload"]["final_text"] == "hello world"
    assert events[-1]["payload"]["cleanup_status"] == "skipped"


def test_dictionary_expansions_run_once_after_cleanup_without_changing_raw_text(
    dictation_client, fake_service
):
    ctx = dictation_client.app.state.ctx
    ctx.dictionary.add("k8s", "Kubernetes")
    ctx.transforms.select(ctx.transforms.add("Careful edit", "Keep the writer's voice.")["id"])
    dictation_client.post("/api/dictation-preferences", json={"cleanup_enabled": True})
    fake_service.deliver_stt_result("I use k8s daily.")

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": True}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "stop"))
        assert ws.receive_json()["type"] == "transcribing"
        assert ws.receive_json()["type"] == "cleaning"
        result = ws.receive_json()["payload"]

    assert result["raw_text"] == "I use k8s daily."
    assert result["final_text"] == "I USE Kubernetes DAILY."
    assert fake_service.history[-1]["raw_text"] == "I use k8s daily."
    assert fake_service.history[-1]["final_text"] == "I USE Kubernetes DAILY."
    assert fake_service.stt.prepare_profiles[-1]["initial_prompt"] == "k8s (Kubernetes)"


def test_exact_snippet_returns_saved_body_without_cleanup_or_dictionary_changes(
    dictation_client, fake_service
):
    ctx = dictation_client.app.state.ctx
    body = "Hi, k8s team.\n\nVisit https://example.invalid\n"
    ctx.snippets.add("my email", body)
    ctx.dictionary.add("k8s", "Kubernetes")
    ctx.dictation_prefs.update({"cleanup_enabled": True})
    cleanup_calls = []

    def cleanup(raw_text, *_args, **_kwargs):
        cleanup_calls.append(raw_text)
        return type("Result", (), {"text": "cleaned", "applied": True})()

    ctx.dictation_cleanup = cleanup
    fake_service.deliver_stt_result("My email.")

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": True}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "stop"))
        assert ws.receive_json()["type"] == "transcribing"
        result = ws.receive_json()

    assert result["type"] == "result"
    assert result["payload"]["raw_text"] == "My email."
    assert result["payload"]["final_text"] == body
    assert result["payload"]["cleanup_status"] == "skipped"
    assert cleanup_calls == []
    assert fake_service.history[-1]["final_text"] == body


def test_saved_dictation_preferences_override_socket_defaults(dictation_client, fake_service, monkeypatch):
    from parello.dictation import cleanup as cleanup_module

    selected_models = []

    class LocalCleanupClient:
        def __init__(self, model):
            self.model = model
            selected_models.append(model)

        def chat(self, **_kwargs):
            return {
                "model": self.model,
                "message": {"content": "HELLO WORLD"},
                "done": True,
                "done_reason": "stop",
                "eval_count": 3,
            }

    default_client = LocalCleanupClient(cleanup_module.DEFAULT_CLEANUP_MODEL)
    selected_models.clear()
    monkeypatch.setattr(cleanup_module, "LocalOllamaClient", LocalCleanupClient)
    monkeypatch.setattr(cleanup_module, "_DEFAULT_LOCAL_CLIENT", default_client)
    dictation_client.app.state.ctx.dictation_cleanup = cleanup_module.cleanup_text

    ctx = dictation_client.app.state.ctx
    ctx.transforms.select(ctx.transforms.add("Careful edit", "Keep the writer's voice.")["id"])
    saved = dictation_client.post("/api/dictation-preferences", json={
        "language": "fr",
        "stt_profile": "accurate",
        "cleanup_enabled": True,
        "local_model": "mistral:7b",
    })
    assert saved.status_code == 200

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {
            "language": "en", "preference": "fast", "cleanup": False,
        }))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "stop"))
        assert ws.receive_json()["type"] == "transcribing"
        assert ws.receive_json()["type"] == "cleaning"
        result = ws.receive_json()

    profile = fake_service.stt.prepare_profiles[-1]
    assert profile["language"] == "fr"
    assert profile["preference"] == "fast"
    assert profile["backend"] == "parakeet"
    assert profile["cleanup"] is True
    assert profile["local_model"] == "mistral:7b"
    assert selected_models == ["mistral:7b"]
    assert result["payload"]["cleanup_status"] == "completed"
    assert fake_service.history[-1]["cleanup_model"] == "mistral:7b"


@pytest.mark.parametrize("selected_id", ["custom", "minimal-cleanup"])
def test_selected_transform_is_applied_only_when_auto_cleanup_is_enabled(
    dictation_client, fake_service, selected_id
):
    from types import SimpleNamespace

    ctx = dictation_client.app.state.ctx
    prompt = "Keep the writer's voice." if selected_id == "custom" else "Edited minimal cleanup prompt."
    if selected_id == "custom":
        custom = ctx.transforms.add("Careful edit", prompt)
        selected_transform_id = custom["id"]
    else:
        ctx.transforms.update("minimal-cleanup", "Minimal cleanup", prompt)
        selected_transform_id = "minimal-cleanup"
    ctx.transforms.select(selected_transform_id)
    prompts = []
    preserve_number_checks = []

    def cleanup(_raw_text, _language, prompt, **_kwargs):
        prompts.append(prompt)
        preserve_number_checks.append(_kwargs.get("preserve_numbers", False))
        return SimpleNamespace(text="transformed", applied=True, warning=None, model="local")

    ctx.dictation_cleanup = cleanup
    updates, updated = [], threading.Event()
    ctx.dictation_history_sink = lambda record: "history-1"
    ctx.dictation_history_update = lambda history_id, **fields: (updates.append((history_id, fields)), updated.set())
    fake_service.deliver_stt_result("hello world")

    ctx.dictation_prefs.update({"cleanup_enabled": False})
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en"}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "stop"))
        assert ws.receive_json()["type"] == "transcribing"
        disabled_result = ws.receive_json()["payload"]

    enabled_session = "00000000-0000-4000-8000-000000000002"
    fake_service.deliver_stt_result("hello world")
    ctx.dictation_prefs.update({"cleanup_enabled": True})
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(enabled_session, 0, "start", {"language": "en"}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame(enabled_session))
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(enabled_session, 2, "stop"))
        assert ws.receive_json()["type"] == "transcribing"
        if selected_id == "custom":
            assert ws.receive_json()["type"] == "cleaning"
        enabled_result = ws.receive_json()["payload"]

    assert disabled_result["final_text"] == "hello world"
    if selected_id == "custom":
        assert enabled_result["final_text"] == "transformed"
    else:
        # Built-in Minimal cleanup runs after insertion, in the background.
        assert enabled_result["final_text"] == "hello world"
        assert enabled_result["cleanup_status"] == "pending"
        assert updated.wait(2)
        assert updates[0][1]["final_text"] == "transformed"
    assert prompts == [prompt]
    assert preserve_number_checks == [selected_id == "minimal-cleanup"]


def test_duplicate_stop_does_not_send_a_second_result(dictation_client):
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        ws.receive_json()
        ws.receive_json()
        ws.send_bytes(_frame())
        ws.receive_json()
        ws.send_json(_command(SESSION, 2, "stop"))
        ws.send_json(_command(SESSION, 3, "stop"))
        first = ws.receive_json()
        second = ws.receive_json()
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()

    assert first["type"] == "transcribing"
    assert second["type"] == "result"


def test_cancel_control_returns_cancelled_without_a_result(dictation_client):
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "cancel"))
        terminal = ws.receive_json()

    assert terminal["type"] == "cancelled"


def test_disconnect_cancels_the_owned_session_without_saving_a_result(dictation_client, fake_service):
    reconnected_session = "00000000-0000-4000-8000-000000000002"
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        assert fake_service.coordinator.held is True
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.close()
        # TestClient cancels the ASGI task on context exit; observe server cleanup first.
        assert fake_service.stt.cancel_finished.wait(2)
        assert fake_service.coordinator.lease_released.wait(2)

    assert fake_service.stt.cancel_calls == [SESSION]
    assert fake_service.history == []
    assert fake_service.coordinator.held is False
    assert fake_service.coordinator.release_count == 1
    stt_threads = fake_service.stt.method_thread_ids
    assert (
        stt_threads["prepare"][0]
        == stt_threads["begin"][0]
        == stt_threads["feed"][0]
        == stt_threads["cancel"][0]
    )

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(reconnected_session, 0, "start", {"language": "en", "cleanup": False}))
        events = [ws.receive_json(), ws.receive_json()]
        ws.send_bytes(_frame(reconnected_session, sequence=1))
        events.append(ws.receive_json())
        ws.send_json(_command(reconnected_session, 2, "stop"))
        events.extend((ws.receive_json(), ws.receive_json()))
        assert fake_service.coordinator.lease_released.wait(2)

    assert [event["type"] for event in events] == ["loading", "ready", "partial", "transcribing", "result"]
    assert all(event["session_id"] == reconnected_session for event in events)
    assert fake_service.stt.cancel_calls == [SESSION]
    assert [record["session_id"] for record in fake_service.history] == [reconnected_session]
    assert fake_service.coordinator.held is False
    assert fake_service.coordinator.release_count == 2
    assert (
        stt_threads["prepare"][1]
        == stt_threads["begin"][1]
        == stt_threads["feed"][1]
        == stt_threads["finish"][0]
    )


def test_disconnect_during_stt_feed_waits_for_worker_cleanup(dictation_client, fake_service, monkeypatch):
    fake_service.stt.feed_gate = threading.Event()
    route_services, cancel_entered = _observe_route_cancel(monkeypatch)

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        try:
            assert fake_service.stt.feed_entered.wait(2)
            ws.close()
            assert cancel_entered.wait(2)
            assert route_services[0]._find(SESSION).cancel_event.wait(2)
            assert fake_service.coordinator.held is True
        finally:
            fake_service.stt.feed_gate.set()
        assert fake_service.stt.cancel_finished.wait(2)
        assert fake_service.coordinator.lease_released.wait(2)

    assert fake_service.stt.cancel_calls == [SESSION]
    assert fake_service.history == []
    assert fake_service.coordinator.held is False
    stt_threads = fake_service.stt.method_thread_ids
    assert (
        stt_threads["prepare"]
        == stt_threads["begin"]
        == stt_threads["feed"]
        == stt_threads["cancel"]
    )


def test_disconnect_during_model_loading_never_starts_capture(dictation_client, fake_service, monkeypatch):
    fake_service.stt.prepare_gate = threading.Event()
    route_services, cancel_entered = _observe_route_cancel(monkeypatch)

    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        try:
            assert ws.receive_json()["type"] == "loading"
            assert fake_service.stt.prepare_entered.wait(2)
            ws.close()
            assert cancel_entered.wait(2)
            assert route_services[0]._find(SESSION).cancel_event.wait(2)
        finally:
            fake_service.stt.prepare_gate.set()
    assert fake_service.stt.prepare_finished.wait(2)
    assert fake_service.coordinator.lease_released.wait(2)

    assert fake_service.stt.begin_calls == []
    assert fake_service.history == []
    assert fake_service.coordinator.held is False


def test_stop_rejects_arbitrary_filenames_and_backend_urls(dictation_client):
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_json(_command(SESSION, 1, "stop", {
            "filename": "../../private.wav",
            "backend_url": "http://127.0.0.1:11434",
        }))
        terminal = ws.receive_json()

    assert terminal["type"] == "error"
    assert terminal["payload"]["code"] == "unsupported_control_payload"


def test_oversized_control_is_rejected_before_service_start(dictation_client, fake_service):
    oversized = json.dumps(_command(SESSION, 0, "start", {"padding": "x" * 65_000}))
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_text(oversized)
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()

    assert fake_service.stt.begin_calls == []


def test_foreign_origin_cannot_start_dictation(dictation_client, fake_service):
    with pytest.raises(WebSocketDisconnect):
        with dictation_client.websocket_connect(
            "/api/dictation", headers={**HOST, "origin": "https://attacker.example"}
        ) as ws:
            ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": False}))
            ws.receive_json()

    assert fake_service.stt.prepare_entered.is_set() is False
    assert fake_service.coordinator.held is False


def test_polished_mode_cleans_before_insertion_with_polished_flag(dictation_client, fake_service):
    ctx = dictation_client.app.state.ctx
    ctx.dictation_prefs.update({"cleanup_mode": "polished"})
    calls = []

    def cleanup(raw_text, _language, prompt, **kwargs):
        calls.append((prompt, kwargs.get("mode")))
        return type("Result", (), {"text": "Polished.", "applied": True, "warning": None, "model": "m"})()

    ctx.dictation_cleanup = cleanup
    fake_service.deliver_stt_result("um polished")
    with dictation_client.websocket_connect("/api/dictation", headers=HOST) as ws:
        ws.send_json(_command(SESSION, 0, "start", {"language": "en", "cleanup": True}))
        assert ws.receive_json()["type"] == "loading"
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(_frame())
        assert ws.receive_json()["type"] == "partial"
        ws.send_json(_command(SESSION, 2, "stop"))
        types = []
        while not types or types[-1] != "result":
            event = ws.receive_json()
            types.append(event["type"])
    assert "cleaning" in types and event["payload"]["final_text"] == "Polished."
    assert calls == [(None, "polished")]
