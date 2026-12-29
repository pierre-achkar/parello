import json
import time
import uuid
from pathlib import Path

import pytest

from parello.api.stores.dictation_model_setup import (
    DictationModelSetup,
    DifferentSpeechModelDownloadInProgress,
    PreparationWorkerStopFailed,
    StaleModelPreparationRequest,
)
from parello.core.model_preparation import DISK_FULL, DOWNLOAD_STOPPED


PARAKEET = "mlx-community/parakeet-tdt-0.6b-v3"


@pytest.fixture(autouse=True)
def hub_cache(tmp_path, monkeypatch):
    """Cancel deletes files, so no test may reach the real Hugging Face cache of whoever runs it."""
    path = tmp_path / "hub-cache"
    monkeypatch.setenv("HF_HUB_CACHE", str(path))
    return path


def cached_files(hub_cache, repo_id, revision, *names):
    """Put files of a model into the cache the way huggingface_hub keeps them; return the snapshot."""
    repo = hub_cache / f"models--{repo_id.replace('/', '--')}"
    snapshot = repo / "snapshots" / revision
    snapshot.mkdir(parents=True, exist_ok=True)
    (repo / "blobs").mkdir(exist_ok=True)
    for name in names:
        (repo / "blobs" / f"blob-{name}").write_bytes(name.encode())
        (snapshot / name).symlink_to(Path("../../blobs") / f"blob-{name}")
    return snapshot


def unfinished_part(hub_cache, repo_id):
    part = hub_cache / f"models--{repo_id.replace('/', '--')}" / "blobs" / "weights.incomplete"
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"half")
    return part


class ManualWorker:
    def __init__(self, spec, *, stops=True):
        self.spec = spec
        self.events = []
        self.alive = False
        self.stops = stops
        self.terminated = False
        self.killed = False
        self.joins = []

    def start(self):
        self.alive = True

    def read_event(self):
        if not self.events:
            return None
        event = self.events.pop(0)
        if event.get("phase") in {"ready", "failed"}:
            self.alive = False
        return event

    def is_alive(self):
        return self.alive

    def terminate(self):
        self.terminated = True
        if self.stops:
            self.alive = False

    def kill(self):
        self.killed = True
        if self.stops:
            self.alive = False

    def join(self, timeout):
        assert timeout >= 0
        self.joins.append(timeout)


def wait_for_phase(setup, phase, timeout=2):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = setup.get()
        if result["phase"] == phase:
            return result
        time.sleep(0.005)
    raise AssertionError(f"model preparation did not reach {phase}: {setup.get()}")


def make_setup(tmp_path, *, model_ready=lambda _backend: True, clock=time.monotonic,
               worker_factory=None):
    workers = []

    def factory(spec):
        worker = ManualWorker(spec)
        workers.append(worker)
        return worker

    setup = DictationModelSetup(
        state_file=tmp_path / "model-preparation.json",
        worker_factory=worker_factory or factory,
        clock=clock,
        model_ready=model_ready,
    )
    return setup, workers


@pytest.mark.parametrize("connection_event", ["starting", "metadata"])
def test_download_uses_only_the_selected_known_local_speech_model(tmp_path, connection_event):
    setup, workers = make_setup(tmp_path)

    started = setup.start("parakeet")

    assert started["status"] == "downloading"
    assert started["phase"] == "connecting"
    assert workers[0].spec.model.repo_id == "mlx-community/parakeet-tdt-0.6b-v3"
    assert workers[0].spec.model.backend == "parakeet"
    workers[0].events.append({
        "request_id": started["request_id"],
        "phase": connection_event,
    })
    connecting = setup.get()
    assert connecting["phase"] == "connecting"
    assert connecting["error"] is None
    workers[0].events.append({
        "request_id": started["request_id"],
        "phase": "ready",
        "revision": "0123456789abcdef0123456789abcdef01234567",
    })
    finished = wait_for_phase(setup, "ready")

    assert finished["backend"] == "parakeet"
    assert finished["role"] == "dictation"
    assert finished["error"] is None
    assert finished["revision"] == "0123456789abcdef0123456789abcdef01234567"
    setup.close()


def test_unknown_model_backend_is_rejected_without_starting_a_worker(tmp_path):
    setup, workers = make_setup(tmp_path)

    with pytest.raises(ValueError, match="supported speech model"):
        setup.start("https://attacker.example/model")

    assert setup.get()["status"] == "idle"
    assert workers == []


def test_repeated_download_for_same_backend_joins_active_request(tmp_path):
    setup, workers = make_setup(tmp_path)

    first = setup.start("parakeet")
    current = setup.start("parakeet")

    assert first["request_id"] == current["request_id"]
    assert current["phase"] == "connecting"
    assert len(workers) == 1
    setup.close()


def test_different_model_cannot_be_mistaken_for_an_active_download(tmp_path):
    setup, workers = make_setup(tmp_path)
    setup.start("parakeet")

    with pytest.raises(DifferentSpeechModelDownloadInProgress, match="different speech model"):
        setup.start("parakeet", model="someone/other-model")

    assert len(workers) == 1
    setup.close()


def test_same_model_used_by_different_meeting_roles_joins_one_operation(tmp_path):
    setup, workers = make_setup(tmp_path)

    live = setup.start("parakeet", role="live")
    final = setup.start("parakeet", role="final")

    assert live["request_id"] == final["request_id"]
    assert live["role"] == final["role"] == "live"
    assert len(workers) == 1
    setup.close()


def test_cancel_then_retry_ignores_a_late_ready_event_from_the_old_request(tmp_path):
    setup, workers = make_setup(tmp_path, model_ready=lambda _backend: False)
    first = setup.start("parakeet")

    cancelled = setup.cancel(first["request_id"])
    second = setup.start("parakeet")
    workers[1].events.append({"request_id": first["request_id"], "phase": "ready"})

    current = setup.get()
    assert cancelled["phase"] == "cancelled"
    assert workers[0].terminated
    assert second["request_id"] != first["request_id"]
    assert current["request_id"] == second["request_id"]
    assert current["phase"] != "ready"
    setup.close()


def test_cancel_rejects_unknown_and_stale_request_ids(tmp_path):
    setup, _workers = make_setup(tmp_path)
    with pytest.raises(StaleModelPreparationRequest):
        setup.cancel(str(uuid.uuid4()))

    request = setup.start("parakeet")
    setup.cancel(request["request_id"])
    with pytest.raises(StaleModelPreparationRequest):
        setup.cancel(request["request_id"])
    setup.close()


def test_cancel_during_checking_stops_the_owned_worker(tmp_path, hub_cache):
    snapshot = cached_files(hub_cache, PARAKEET, "0123456789abcdef0123456789abcdef01234567",
                            "config.json", "model.safetensors")
    setup, workers = make_setup(tmp_path)
    started = setup.start("parakeet")
    workers[0].events.append({
        "request_id": started["request_id"],
        "phase": "checking",
        "revision": "0123456789abcdef0123456789abcdef01234567",
    })
    assert setup.get()["phase"] == "checking"

    result = setup.cancel(started["request_id"])

    assert result["status"] == "idle"
    assert result["phase"] == "cancelled"
    assert workers[0].terminated
    assert (snapshot / "config.json").read_bytes() == b"config.json"
    assert (snapshot / "model.safetensors").read_bytes() == b"model.safetensors"
    setup.close()


def test_cancel_removes_only_what_is_unfinished(tmp_path, hub_cache):
    older = cached_files(hub_cache, PARAKEET, "a" * 40, "config.json", "model.safetensors")
    newer = cached_files(hub_cache, PARAKEET, "b" * 40, "config.json")
    part = unfinished_part(hub_cache, PARAKEET)
    other = cached_files(hub_cache, "someone/other-model", "c" * 40, "config.json")
    other_part = unfinished_part(hub_cache, "someone/other-model")
    setup, _workers = make_setup(tmp_path)

    result = setup.cancel(setup.start("parakeet")["request_id"])

    assert result["phase"] == "cancelled"
    assert not part.exists()
    assert not (newer / "config.json").is_symlink()
    assert (older / "config.json").read_bytes() == b"config.json"
    assert (older / "model.safetensors").read_bytes() == b"model.safetensors"
    assert other_part.read_bytes() == b"half"
    assert (other / "config.json").is_symlink()
    setup.close()


@pytest.mark.parametrize("interruption", ["quit", "no progress", "worker does not stop"])
def test_an_interrupted_download_keeps_its_part(tmp_path, hub_cache, interruption):
    part = unfinished_part(hub_cache, PARAKEET)
    now = [10.0]
    workers = []

    def factory(spec):
        workers.append(ManualWorker(spec, stops=interruption != "worker does not stop"))
        return workers[-1]

    setup, _ = make_setup(tmp_path, clock=lambda: now[0], worker_factory=factory)
    request = setup.start("parakeet")
    workers[0].events.append({
        "request_id": request["request_id"], "phase": "downloading",
        "bytes_downloaded": 10, "bytes_total": 100,
    })
    assert setup.get()["phase"] == "downloading"

    if interruption == "no progress":
        now[0] += 61
        assert setup.get()["phase"] == "failed"
    elif interruption == "worker does not stop":
        with pytest.raises(PreparationWorkerStopFailed):
            setup.cancel(request["request_id"])
    setup.close()

    assert part.read_bytes() == b"half"


def test_new_preparation_is_rejected_if_owned_child_cannot_be_reaped(tmp_path):
    workers = []

    def factory(spec):
        worker = ManualWorker(spec, stops=False)
        workers.append(worker)
        return worker

    setup, _ = make_setup(tmp_path, worker_factory=factory)
    request = setup.start("parakeet")

    with pytest.raises(PreparationWorkerStopFailed):
        setup.cancel(request["request_id"])
    with pytest.raises(PreparationWorkerStopFailed):
        setup.start("parakeet")

    assert workers[0].terminated
    assert workers[0].killed
    setup.close()


def test_no_progress_timeout_uses_injected_monotonic_clock(tmp_path):
    now = [10.0]
    setup, workers = make_setup(tmp_path, clock=lambda: now[0])
    request = setup.start("parakeet")
    workers[0].events.append({
        "request_id": request["request_id"],
        "phase": "downloading",
        "bytes_downloaded": 10,
        "bytes_total": 100,
    })
    downloading = setup.get()
    assert downloading["phase"] == "downloading"
    assert downloading["downloaded_bytes"] == 10
    assert downloading["total_bytes"] == 100

    now[0] += 61
    failed = setup.get()

    assert failed["status"] == "failed"
    assert failed["phase"] == "failed"
    assert failed["error"] == DOWNLOAD_STOPPED
    assert workers[0].terminated
    setup.close()


@pytest.mark.parametrize(("reason", "sentence"), [
    ("ConnectionError: (MaxRetryError('HTTPSConnectionPool(host=…huggingface.co…", DOWNLOAD_STOPPED),
    ("OSError: [Errno 28] No space left on device", DISK_FULL),
])
def test_a_failed_download_says_it_plainly_and_logs_the_reason(tmp_path, caplog, reason, sentence):
    setup, workers = make_setup(tmp_path)
    request = setup.start("parakeet")
    workers[0].events.append({"request_id": request["request_id"], "phase": "failed", "error": reason})

    failed = wait_for_phase(setup, "failed")

    assert failed["error"] == sentence
    assert reason in caplog.text
    setup.close()


def test_a_slow_download_is_not_broken_off(tmp_path):
    now = [10.0]
    setup, workers = make_setup(tmp_path, clock=lambda: now[0])
    request = setup.start("parakeet")

    for received in range(1, 81):  # 80 steps of 50 s: more than an hour
        workers[0].events.append({
            "request_id": request["request_id"], "phase": "downloading",
            "bytes_downloaded": received, "bytes_total": 100,
        })
        assert setup.get()["phase"] == "downloading"
        now[0] += 50

    assert setup.get()["phase"] == "downloading"
    setup.close()


def test_connecting_has_thirty_seconds(tmp_path):
    now = [10.0]
    setup, _workers = make_setup(tmp_path, clock=lambda: now[0])
    setup.start("parakeet")

    now[0] += 25
    assert setup.get()["phase"] == "connecting"
    now[0] += 6
    failed = setup.get()

    assert (failed["phase"], failed["error"]) == ("failed", DOWNLOAD_STOPPED)
    setup.close()


@pytest.mark.parametrize("backend", ["mlx", "faster"])
def test_state_file_from_a_retired_whisper_backend_loads_as_a_fresh_state(tmp_path, backend):
    state_file = tmp_path / "model-preparation.json"
    state_file.write_text(json.dumps({
        "version": 1, "backend": backend, "model": "mlx-community/whisper-large-v3-turbo",
        "request_id": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "role": "dictation",
        "phase": "ready", "revision": None, "error": None,
    }), encoding="utf-8")

    setup = DictationModelSetup(state_file=state_file, model_ready=lambda _backend: True)

    assert setup.get()["status"] == "idle"
    assert setup.get()["backend"] is None
    setup.close()


def test_restart_marks_active_preparation_interrupted_and_retry_gets_new_id(tmp_path):
    state_file = tmp_path / "model-preparation.json"
    workers = []

    def first_factory(spec):
        worker = ManualWorker(spec)
        workers.append(worker)
        return worker

    original = DictationModelSetup(
        state_file=state_file,
        worker_factory=first_factory,
        model_ready=lambda _backend: False,
    )
    started = original.start("parakeet")
    saved = json.loads(state_file.read_text())
    assert saved["phase"] == "connecting"
    assert "downloaded_bytes" not in saved

    replacement_workers = []
    replacement = DictationModelSetup(
        state_file=state_file,
        worker_factory=lambda spec: replacement_workers.append(ManualWorker(spec)) or replacement_workers[-1],
        model_ready=lambda _backend: False,
    )
    interrupted = replacement.get()

    original.close()

    assert interrupted["status"] == "failed"
    assert interrupted["phase"] == "failed"
    assert "interrupted" in interrupted["error"].lower()
    assert replacement_workers == []
    retried = replacement.start("parakeet")
    assert retried["request_id"] != started["request_id"]
    assert len(replacement_workers) == 1
    replacement.close()


def test_download_endpoint_only_accepts_the_currently_selected_speech_backend(
    persistent_dictation_client, monkeypatch
):
    from parello.api.routes import dictation_model_setup as route
    from parello.api.stores.dictation_model_setup import DifferentSpeechModelDownloadInProgress

    client, app, _state = persistent_dictation_client
    calls = []

    class Setup:
        conflict = False

        def get(self):
            return {"status": "idle", "backend": None, "model": None, "error": None}

        def start(self, backend):
            if self.conflict:
                raise DifferentSpeechModelDownloadInProgress("A different speech model is already downloading.")
            calls.append(backend)
            return {"status": "downloading", "backend": backend, "model": "mlx-community/parakeet-tdt-0.6b-v3", "error": None}

        def close(self):
            pass

    setup = Setup()
    app.state.ctx.dictation_model_setup = setup
    monkeypatch.setattr(route, "dictation_capabilities", lambda _prefs: {"stt": {"backend": "parakeet"}})

    rejected = client.post("/api/dictation-models/download", json={"backend": "mlx"})
    accepted = client.post("/api/dictation-models/download", json={"backend": "parakeet"})

    assert rejected.status_code == 409
    assert accepted.status_code == 202
    assert accepted.json()["status"] == "downloading"
    assert calls == ["parakeet"]

    setup.conflict = True
    conflict = client.post("/api/dictation-models/download", json={"backend": "parakeet"})
    assert conflict.status_code == 409
    assert "different speech model" in conflict.json()["detail"]


@pytest.mark.parametrize("payload", [
    {"role": "unknown"},
    {"role": "live", "repo_id": "other/model"},
    {"role": "live", "revision": "main"},
    {"role": 12},
    {"role": []},
])
def test_meeting_preparation_rejects_client_model_selection(
    persistent_dictation_client, payload,
):
    client, _app, _state = persistent_dictation_client

    response = client.post("/api/meeting-models/download", json=payload)

    assert response.status_code == 400


@pytest.mark.parametrize(
    ("role", "backend"),
    [("live", "parakeet"), ("final", "parakeet")],
)
def test_meeting_preparation_uses_the_server_role_binding(
    persistent_dictation_client, monkeypatch, role, backend,
):
    from types import SimpleNamespace

    from parello.api.routes import dictation_model_setup as route

    client, app, _state = persistent_dictation_client
    calls = []
    model_ids = {
        "parakeet": "mlx-community/parakeet-tdt-0.6b-v3",
    }

    class Setup:
        def get(self):
            return {"status": "idle", "phase": "idle", "model": None}

        def start(self, selected_backend, *, role="dictation"):
            calls.append((selected_backend, role))
            return {
                "status": "downloading",
                "phase": "connecting",
                "backend": selected_backend,
                "model": model_ids[selected_backend],
                "role": role,
            }

        def cancel(self, _request_id):
            raise AssertionError("cancellation was not requested")

        def close(self):
            pass

    app.state.ctx.dictation_model_setup = Setup()
    monkeypatch.setattr(
        route,
        "live",
        SimpleNamespace(available=lambda: True, DEFAULT_LIVE_MODEL=model_ids["parakeet"]),
        raising=False,
    )
    monkeypatch.setattr(
        route,
        "dictation_stt_profiles",
        lambda: [
            {"backend": "parakeet", "model": model_ids["parakeet"], "available": True, "cached": True},
        ],
        raising=False,
    )

    response = client.post("/api/meeting-models/download", json={"role": role})

    assert response.status_code == 202
    assert response.json()["role"] == role
    assert response.json()["backend"] == backend
    assert calls == [(backend, role)]


@pytest.mark.parametrize("role", ["live", "final"])
def test_meeting_preparation_returns_conflict_when_no_runtime_is_available(
    persistent_dictation_client, monkeypatch, role,
):
    from types import SimpleNamespace

    from parello.api.routes import dictation_model_setup as route

    client, app, _state = persistent_dictation_client
    calls = []

    class Setup:
        def get(self):
            return {"status": "idle", "phase": "idle", "model": None}

        def start(self, backend, *, role="dictation"):
            calls.append((backend, role))
            return {}

        def close(self):
            pass

    app.state.ctx.dictation_model_setup = Setup()
    monkeypatch.setattr(
        route,
        "live",
        SimpleNamespace(available=lambda: False, DEFAULT_LIVE_MODEL="mlx-community/parakeet-tdt-0.6b-v3"),
        raising=False,
    )
    monkeypatch.setattr(
        route,
        "asr",
        SimpleNamespace(pick_backend=lambda _requested: (_ for _ in ()).throw(RuntimeError("missing"))),
        raising=False,
    )
    monkeypatch.setattr(route, "dictation_stt_profiles", lambda: [], raising=False)

    response = client.post("/api/meeting-models/download", json={"role": role})

    assert response.status_code == 409
    assert calls == []


def test_meeting_models_share_preparation_for_the_same_model(
    persistent_dictation_client, monkeypatch,
):
    from types import SimpleNamespace

    from parello.api.routes import dictation_model_setup as route

    client, app, _state = persistent_dictation_client
    live_model = "mlx-community/parakeet-tdt-0.6b-v3"

    class Setup:
        def get(self):
            return {
                "status": "downloading",
                "phase": "downloading",
                "model": live_model,
                "request_id": str(uuid.uuid4()),
            }

        def close(self):
            pass

    app.state.ctx.dictation_model_setup = Setup()
    monkeypatch.setattr(
        route,
        "live",
        SimpleNamespace(available=lambda: True, DEFAULT_LIVE_MODEL=live_model),
        raising=False,
    )
    monkeypatch.setattr(
        route,
        "dictation_stt_profiles",
        lambda: [
            {"backend": "parakeet", "model": live_model, "available": True, "cached": False},
        ],
        raising=False,
    )

    response = client.get("/api/meeting-models")

    assert response.status_code == 200
    roles = {item["role"]: item for item in response.json()["roles"]}
    assert roles["live"]["preparation"]["model"] == live_model
    assert roles["final"]["preparation"] == roles["live"]["preparation"]


@pytest.mark.parametrize("payload", [None, {}, {"request_id": 1}, {"request_id": "x", "extra": 1}])
def test_model_preparation_cancel_rejects_malformed_bodies(persistent_dictation_client, payload):
    client, _app, _state = persistent_dictation_client

    response = client.post("/api/model-preparation/cancel", json=payload)

    assert response.status_code == 400


def test_model_preparation_cancel_returns_conflict_for_stale_request(
    persistent_dictation_client,
):
    from parello.api.stores.dictation_model_setup import StaleModelPreparationRequest

    client, app, _state = persistent_dictation_client

    class Setup:
        def get(self):
            return {"status": "idle", "phase": "idle", "request_id": None}

        def cancel(self, _request_id):
            raise StaleModelPreparationRequest("That model preparation request is no longer active.")

        def close(self):
            pass

    app.state.ctx.dictation_model_setup = Setup()

    response = client.post(
        "/api/model-preparation/cancel", json={"request_id": str(uuid.uuid4())},
    )

    assert response.status_code == 409


def test_model_preparation_cancel_forwards_the_exact_active_request_id(
    persistent_dictation_client,
):
    client, app, _state = persistent_dictation_client
    request_id = str(uuid.uuid4())
    calls = []

    class Setup:
        def get(self):
            return {"status": "downloading", "phase": "downloading", "request_id": request_id}

        def cancel(self, selected_id):
            calls.append(selected_id)
            return {"status": "idle", "phase": "cancelled", "request_id": selected_id}

        def close(self):
            pass

    app.state.ctx.dictation_model_setup = Setup()

    response = client.post("/api/model-preparation/cancel", json={"request_id": request_id})

    assert response.status_code == 200
    assert response.json()["phase"] == "cancelled"
    assert calls == [request_id]


@pytest.mark.parametrize(
    ("method", "path", "payload"),
    [
        ("get", "/api/meeting-models", None),
        ("post", "/api/meeting-models/download", {"role": "live"}),
        ("post", "/api/model-preparation/cancel", {"request_id": str(uuid.uuid4())}),
    ],
)
def test_new_model_preparation_routes_keep_desktop_auth_and_host_guards(
    desktop_client, method, path, payload,
):
    request = getattr(desktop_client, method)
    response = request(path) if payload is None else request(path, json=payload)
    assert response.status_code == 401

    response = request(path, headers={"host": "127.0.0.1:18422"}) if payload is None else (
        request(path, json=payload, headers={"host": "127.0.0.1:18422"})
    )
    assert response.status_code == 403


def test_app_shutdown_closes_only_the_model_preparation_store(tmp_path):
    from fastapi.testclient import TestClient

    from parello.api.app import create_app

    app = create_app(tmp_path / "input", tmp_path / "output", state_file=tmp_path / "jobs.json")
    calls = []

    class Setup:
        def close(self):
            calls.append("closed")

    app.state.ctx.dictation_model_setup = Setup()
    with TestClient(app):
        pass

    assert calls == ["closed"]
