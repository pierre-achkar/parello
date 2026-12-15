"""Read-only local AI readiness and the explicit one-sentence model test."""

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from parello.api import create_app
from parello.api.routes import models as routes
from parello.core.inference import BusyError


@pytest.fixture
def client(tmp_path):
    return TestClient(create_app(tmp_path / "in", tmp_path / "out"), base_url="http://127.0.0.1")


def status(state, runtime, model_status, error=None):
    return {"status": state, "model": "m", "size_bytes": None, "context_length": None,
            "error": error, "runtime": runtime, "model_status": model_status}


def row(client):
    roles = client.get("/api/models").json()["roles"]
    return next(r for r in roles if r["role"] == "local_ai")


@pytest.mark.parametrize("fake,expected", [
    (status("unavailable", "unreachable", "unknown", "Ollama is not reachable locally."),
     (False, "unreachable", "unknown", "Ollama is not reachable locally.")),
    (status("unavailable", "reachable", "missing", "not installed"), (False, "reachable", "missing", "not installed")),
    (status("unavailable", "reachable", "unknown", "Remote Ollama models"), (False, "reachable", "unknown", "Remote Ollama models")),
    (status("ready", "reachable", "installed"), (True, "reachable", "installed", None)),
])
def test_row_reports_local_model_status(client, monkeypatch, fake, expected):
    monkeypatch.setattr(routes, "inspect_local_model", lambda model: fake)
    r = row(client)
    assert (r["ready"], r["runtime"], r["model_status"], r["status_error"]) == expected


def test_inspect_derives_runtime_and_model_status(monkeypatch):
    from parello.dictation import cleanup
    from parello.dictation.cleanup import LocalOllamaClient, _ModelVerificationError

    c = LocalOllamaClient("m")
    for exc, want in ((OSError("down"), ("unreachable", "unknown")),
                      (_ModelVerificationError("x", missing=True), ("reachable", "missing")),
                      (_ModelVerificationError("x"), ("reachable", "unknown"))):
        def boom(deadline, exc=exc):
            raise exc
        monkeypatch.setattr(c, "_verify_local_model", boom)
        got = c.inspect()
        assert (got["runtime"], got["model_status"]) == want
    monkeypatch.setattr(c, "_verify_local_model", lambda d: ({}, 4096, 10))
    got = c.inspect()
    assert (got["runtime"], got["model_status"], got["status"]) == ("reachable", "installed", "ready")


def fake_cleanup(ctx, result=None, exc=None, calls=None):
    def run(raw, lang, ctxt, **kw):
        if calls is not None:
            calls.append((raw, lang, kw))
        if exc:
            raise exc
        return result
    ctx.dictation_cleanup = run


def test_success(client):
    ctx, calls = client.app.state.ctx, []
    fake_cleanup(ctx, SimpleNamespace(text="Hello.", applied=True, warning=None, model="m"), calls=calls)
    before = ctx.dictation_prefs.get()
    body = client.post("/api/models/local_ai/test").json()
    assert body["ok"] is True and body["model"] == before["local_model"]
    assert body["message"].startswith("The model answered on this Mac in ")
    assert calls[0][1] == "en" and calls[0][2]["timeout_s"] == 15
    assert ctx.dictation_prefs.get() == before
    assert client.post("/api/models/polishing/test").status_code == 200


def test_failure_uses_warning(client):
    fake_cleanup(client.app.state.ctx, SimpleNamespace(text="x", applied=False, warning="Local cleanup timed out.", model="m"))
    body = client.post("/api/models/local_ai/test").json()
    assert body["ok"] is False and body["message"] == "Local cleanup timed out."


def test_busy_test_lock(client):
    assert routes._test_lock.acquire(blocking=False)
    try:
        r = client.post("/api/models/local_ai/test")
    finally:
        routes._test_lock.release()
    assert r.status_code == 409 and r.json()["detail"] == "A test is already running."


def test_inference_busy_and_lease_released_on_error(client):
    ctx = client.app.state.ctx
    real = ctx.inference.try_acquire
    ctx.inference.try_acquire = lambda *a, **k: (_ for _ in ()).throw(BusyError("busy"))
    assert client.post("/api/models/local_ai/test").status_code == 409
    ctx.inference.try_acquire = real
    released = []
    lease = SimpleNamespace(release=lambda: released.append(1))
    ctx.inference.try_acquire = lambda *a, **k: lease
    fake_cleanup(ctx, exc=RuntimeError("boom"))
    body = client.post("/api/models/local_ai/test").json()
    assert released == [1] and body["ok"] is False
    assert not routes._test_lock.locked()
