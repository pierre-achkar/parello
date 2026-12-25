"""Add-an-Ollama-model flow: fit check and validated install, with Ollama and the registry faked."""

import io
import json
import threading
import time
import urllib.error

import pytest
from fastapi.testclient import TestClient

from parello.api import create_app
from parello.api.routes import local_models as lm
from parello.core import catalog

GIB = 2**30


@pytest.fixture
def client(tmp_path, monkeypatch):
    from parello.core import inference

    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(input_dir=tmp_path / "in", output_dir=tmp_path / "out", state_file=tmp_path / "state.json")
    with TestClient(app, base_url="http://127.0.0.1") as c:
        c.ctx = app.state.ctx
        yield c


@pytest.fixture
def fake(monkeypatch):
    """Fake Ollama + registry; tests tweak the attributes."""
    class F:
        running = True
        installed: dict = {}
        registry = 4 * GIB          # int, None (unknown) or an Exception to raise
        memory, free = 16, 100
        pull_lines = [{"status": "pulling", "completed": 1, "total": 2}]
        pull_error = False
        generate_error = False
        ready = True
        gate = None
    f = F()
    f.calls = []

    def machine(**_):
        return {"chip": "x", "memory_gb": f.memory, "free_disk_gb": f.free}

    def ollama_json(path, payload, timeout):
        f.calls.append(path)
        if not f.running:
            raise OSError("down")
        if path == "api/tags":
            return {"models": [{"name": n, "size": s} for n, s in f.installed.items()]}
        if path == "api/generate":
            if f.generate_error:
                raise OSError("boom")
            return {}
        raise AssertionError(path)

    def registry(model):
        if isinstance(f.registry, Exception):
            raise f.registry
        return f.registry

    def pull(model):
        if f.pull_error:
            raise OSError("net")
        for line in f.pull_lines:
            if f.gate:
                f.gate.wait(5)
            yield line

    class Client:
        def __init__(self, model):
            self.model = model

        def inspect(self):
            return {"status": "ready" if f.ready else "unavailable"}

    monkeypatch.setattr(catalog, "machine_profile", machine)
    monkeypatch.setattr(lm, "_ollama_json", ollama_json)
    monkeypatch.setattr(lm, "_registry_size", registry)
    monkeypatch.setattr(lm, "_ollama_pull", pull)
    monkeypatch.setattr(lm, "LocalOllamaClient", Client)
    return f


def check(client, model="llama3:8b"):
    return client.post("/api/models/local_ai/check", json={"model": model})


def wait_done(client):
    for _ in range(250):
        s = client.get("/api/models/local_ai/install").json()
        if s["state"] not in ("downloading", "loading"):
            return s
        time.sleep(0.02)
    raise AssertionError("install did not finish")


def local_model(client):
    return client.ctx.dictation_prefs.get()["local_model"]


class TestCheck:
    @pytest.mark.parametrize("bad", ["", "Has Caps", "-x", "a b", "x" * 129, "a:b:c", 5])
    def test_invalid_ids_are_400(self, client, fake, bad):
        assert check(client, bad).status_code == 400

    def test_fits(self, client, fake):
        r = check(client).json()
        assert (r["fit"], r["disk"], r["can_download"], r["ollama"]) == ("fits", "ok", True, "running")
        assert r["model"] == "llama3:8b" and r["size_bytes"] == 4 * GIB and r["need_gb"] == 5.8

    def test_default_tag_is_latest(self, client, fake):
        assert check(client, "llama3").json()["model"] == "llama3:latest"

    def test_tight(self, client, fake):
        fake.memory = 8  # need 5.8: 0.6*8=4.8 < 5.8 <= 6.0
        assert check(client).json()["fit"] == "tight"

    def test_too_large_cannot_download(self, client, fake):
        fake.memory = 4
        r = check(client).json()
        assert (r["fit"], r["can_download"]) == ("too_large", False)

    def test_unknown_size(self, client, fake):
        fake.registry = None
        r = check(client, "hf.co/x/y:q4").json()
        assert (r["fit"], r["disk"], r["can_download"]) == ("unknown", "unknown", True)

    def test_not_running(self, client, fake):
        fake.running = False
        r = check(client).json()
        assert (r["ollama"], r["fit"], r["can_download"]) == ("not_running", "unknown", False)
        assert r["message"] == "Start Ollama, then check again."

    def test_registry_404(self, client, fake):
        fake.registry = LookupError()
        r = check(client, "nope:1b")
        assert r.status_code == 404 and "no model called nope:1b" in r.json()["detail"]

    def test_insufficient_disk(self, client, fake):
        fake.free = 5
        r = check(client).json()
        assert (r["disk"], r["can_download"]) == ("insufficient", False)

    def test_size_and_free_space_use_the_same_unit(self, client, fake):
        fake.free = 6.2  # enough for 4 "GiB" + 2, not for the 4.3 GB these really are
        assert check(client).json()["disk"] == "insufficient"
        fake.free = 6.3
        assert check(client).json()["disk"] == "ok"

    def test_free_space_is_read_where_ollama_keeps_its_models(self, client, monkeypatch, tmp_path):
        monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path))
        monkeypatch.setattr(catalog, "machine_profile", lambda cache_dir: {"free_disk_gb": 7.5 if cache_dir == tmp_path else 0})
        assert client.get("/api/models/local_ai/free-space").json() == {"free_disk_gb": 7.5}

    def test_installed_uses_ollama_size_and_needs_no_disk(self, client, fake):
        fake.installed = {"llama3:8b": 2 * GIB}
        fake.registry = LookupError()  # must not be consulted
        fake.free = 1
        r = check(client).json()
        assert (r["installed"], r["size_bytes"], r["disk"], r["can_download"]) == (True, 2 * GIB, "insufficient", False)
        fake.free = 3
        assert check(client).json()["disk"] == "ok"

    def test_registry_manifest_size_and_404(self, monkeypatch):
        def opener(req, timeout):
            assert req.full_url.endswith("/library/llama3/manifests/8b")
            return io.BytesIO(json.dumps({"config": {"size": 5}, "layers": [{"size": 10}, {"size": 20}]}).encode())
        monkeypatch.setattr(lm.urllib.request, "urlopen", opener)
        assert lm._registry_size("llama3:8b") == 35
        assert lm._registry_size("hf.co/a/b:q") is None

        def variants(req, timeout):
            ref = req.full_url.rsplit("/", 1)[1]
            body = {"8b": {"manifests": [{"digest": "sha256:a"}, {"digest": "sha256:b"}]},
                    "sha256:a": {"layers": [{"size": 10}]}, "sha256:b": {"layers": [{"size": 30}]}}[ref]
            return io.BytesIO(json.dumps(body).encode())
        monkeypatch.setattr(lm.urllib.request, "urlopen", variants)
        assert lm._registry_size("llama3:8b") == 30  # the largest build

        def gone(req, timeout):
            raise urllib.error.HTTPError(req.full_url, 404, "x", {}, None)
        monkeypatch.setattr(lm.urllib.request, "urlopen", gone)
        with pytest.raises(LookupError):
            lm._registry_size("nope:1")


class TestInstall:
    def start(self, client, model="llama3:8b"):
        return client.post("/api/models/local_ai/install", json={"model": model})

    def test_happy_path_sets_model_only_after_load(self, client, fake):
        fake.gate = threading.Event()
        assert self.start(client).status_code == 202
        assert local_model(client) != "llama3:8b"
        fake.gate.set()
        s = wait_done(client)
        assert s["state"] == "ready" and s["model"] == "llama3:8b"
        assert (s["completed"], s["total"]) == (1, 2)
        assert local_model(client) == "llama3:8b"
        assert "api/generate" in fake.calls

    def test_pull_failure(self, client, fake):
        fake.pull_error = True
        self.start(client)
        assert wait_done(client)["state"] == "failed"
        assert local_model(client) != "llama3:8b"

    def test_pull_error_line(self, client, fake):
        fake.pull_lines = [{"error": "pull model manifest: file does not exist"}]
        self.start(client)
        s = wait_done(client)
        assert s["state"] == "failed" and "file does not exist" in s["message"]

    def test_pull_connection_error_is_put_plainly(self, client, fake):
        fake.pull_lines = [{"error": 'pull model manifest: Get "https://registry.ollama.ai/v2/library/x/manifests/y": '
                                     'dial tcp: lookup registry.ollama.ai: no such host'}]
        self.start(client)
        s = wait_done(client)
        assert s["state"] == "failed"
        assert s["message"] == "The download stopped. Check your internet connection, then try again."
        assert "registry.ollama.ai" not in s["message"] and "dial tcp" not in s["message"]

    def test_load_failure(self, client, fake):
        fake.generate_error = True
        self.start(client)
        assert wait_done(client)["state"] == "failed"
        assert local_model(client) != "llama3:8b"

    def test_inspect_not_ready(self, client, fake):
        fake.ready = False
        self.start(client)
        assert wait_done(client)["state"] == "failed"
        assert local_model(client) != "llama3:8b"

    def test_busy_inference_fails_load(self, client, fake):
        lease = client.ctx.inference.try_acquire("polish")
        try:
            self.start(client)
            s = wait_done(client)
        finally:
            lease.release()
        assert s["state"] == "failed" and "busy" in s["message"]
        assert local_model(client) != "llama3:8b"

    def test_cancel(self, client, fake):
        fake.gate = threading.Event()
        self.start(client)
        client.delete("/api/models/local_ai/install")
        fake.gate.set()
        assert wait_done(client)["state"] == "cancelled"
        assert local_model(client) != "llama3:8b"
        assert "api/generate" not in fake.calls

    def test_refused_when_too_large(self, client, fake):
        fake.memory = 4
        assert self.start(client).status_code == 409
        assert client.get("/api/models/local_ai/install").json()["state"] == "idle"

    def test_second_install_is_409(self, client, fake):
        fake.gate = threading.Event()
        self.start(client)
        assert self.start(client, "other:1b").status_code == 409
        fake.gate.set()
        wait_done(client)
