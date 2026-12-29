"""Add-an-Ollama-model flow: fit check and validated install, with Ollama and the registry faked."""

import io
import json
import threading
import time
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from parello.api import create_app
from parello.api.routes import local_models as lm
from parello.core import catalog
from parello.core.model_preparation import DISK_FULL, DOWNLOAD_STOPPED

GIB = 2**30
REAL_PULL = lm._ollama_pull  # before the fixtures fake it


@pytest.fixture(autouse=True)
def forget_registry():
    lm._registry_manifests.cache_clear()
    yield
    lm._registry_manifests.cache_clear()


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
        pieces = frozenset()        # the model's pieces, as the registry would list them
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

    def pull(model, on_open=None):
        if f.pull_error:
            raise OSError("net")
        for line in f.pull_lines:
            if f.gate:
                f.gate.wait(5)
            if isinstance(line, Exception):
                raise line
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
    monkeypatch.setattr(lm, "_registry_pieces", lambda model: f.pieces)
    monkeypatch.setattr(lm, "LocalOllamaClient", Client)
    return f


def check(client, model="llama3:8b"):
    return client.post("/api/models/local_ai/check", json={"model": model})


def wait_done(client):
    for _ in range(250):
        s = client.get("/api/models/local_ai/install").json()
        if s["state"] not in ("downloading", "loading", "cancelling"):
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
        assert r["message"] == "Local AI isn’t running right now. Try again in a moment."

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
        lm._registry_manifests.cache_clear()
        assert lm._registry_size("llama3:8b") == 30  # the largest build

        def gone(req, timeout):
            raise urllib.error.HTTPError(req.full_url, 404, "x", {}, None)
        monkeypatch.setattr(lm.urllib.request, "urlopen", gone)
        lm._registry_manifests.cache_clear()
        with pytest.raises(LookupError):
            lm._registry_size("nope:1")

    def test_registry_is_asked_once_per_model_and_failures_are_not_remembered(self, monkeypatch):
        asked = []
        bodies = {"8b": {"manifests": [{"digest": "sha256:aa"}, {"digest": "sha256:bb"}]},
                  "sha256:aa": {"config": {"digest": "sha256:c1", "size": 1}, "layers": [{"digest": "sha256:11", "size": 10}]},
                  "sha256:bb": {"config": {"digest": "sha256:c1", "size": 1}, "layers": [{"digest": "sha256:22", "size": 30}]}}

        def down(req, timeout):
            raise urllib.error.URLError("offline")

        def up(req, timeout):
            asked.append(req.full_url.rsplit("/", 1)[1])
            return io.BytesIO(json.dumps(bodies[asked[-1]]).encode())

        monkeypatch.setattr(lm.urllib.request, "urlopen", down)
        assert lm._registry_size("llama3:8b") is None
        assert lm._registry_pieces("llama3:8b") == frozenset()
        monkeypatch.setattr(lm.urllib.request, "urlopen", up)
        assert (lm._registry_size("llama3:8b"), lm._registry_size("llama3:8b")) == (31, 31)
        assert lm._registry_pieces("llama3:8b") == {"aa", "bb", "c1", "11", "22"}
        assert asked == ["8b", "sha256:aa", "sha256:bb"]
        assert lm._registry_pieces("hf.co/a/b:q") == frozenset()

        def gone(req, timeout):
            raise urllib.error.HTTPError(req.full_url, 404, "x", {}, None)
        monkeypatch.setattr(lm.urllib.request, "urlopen", gone)
        assert lm._registry_pieces("nope:1") == frozenset()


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

    def test_progress_adds_up_the_parts_of_a_model(self, client, fake):
        # Ollama reports each part of a model on its own and leaves "completed" out while it is 0.
        seen = []

        def lines():
            for line in [
                {"status": "pulling manifest"},
                {"status": "pulling aaa", "digest": "sha256:aaa", "total": 1000},
                {"status": "pulling aaa", "digest": "sha256:aaa", "total": 1000, "completed": 990},
                {"status": "pulling bbb", "digest": "sha256:bbb", "total": 10},
                {"status": "pulling ccc", "digest": "sha256:ccc", "total": 5, "completed": 7},
                {"status": "success"},
            ]:
                yield line
                s = client.ctx.local_install  # the status after the install has taken this line in
                seen.append((s["completed"], s["total"]))

        fake.pull_lines = lines()
        self.start(client)
        assert wait_done(client)["state"] == "ready"
        # Never more than the total, also when Ollama overshoots a part (ccc).
        assert seen == [(0, 0), (0, 1000), (990, 1000), (990, 1010), (995, 1015), (995, 1015)]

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
        assert s["message"] == DOWNLOAD_STOPPED
        assert "registry.ollama.ai" not in s["message"] and "dial tcp" not in s["message"]

    def test_pull_on_a_full_disk_says_so(self, client, fake):
        fake.pull_lines = [{"error": "write /x: no space left on device"}]
        self.start(client)
        s = wait_done(client)
        assert (s["state"], s["message"]) == ("failed", DISK_FULL)

    def test_load_failure(self, client, fake):
        fake.generate_error = True
        self.start(client)
        s = wait_done(client)
        assert (s["state"], s["message"]) == ("failed", lm._NOT_LOADED)
        assert local_model(client) != "llama3:8b"

    def test_inspect_not_ready(self, client, fake):
        fake.ready = False
        self.start(client)
        s = wait_done(client)
        assert (s["state"], s["message"]) == ("failed", lm._NOT_LOADED)
        assert local_model(client) != "llama3:8b"

    def test_download_that_ends_during_a_recording_is_ready_without_a_test_load(self, client, fake):
        lease = client.ctx.inference.try_acquire("live")
        try:
            self.start(client)
            s = wait_done(client)
        finally:
            lease.release()
        assert s["state"] == "ready"
        assert local_model(client) == "llama3:8b"
        assert "api/generate" not in fake.calls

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

    def store(self, tmp_path, monkeypatch):
        """A model store holding an installed model's pieces and a cancelled download's leftovers."""
        monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "models"))
        monkeypatch.setattr(lm, "_SETTLE_SECONDS", 0)
        store = tmp_path / "models"
        blobs = store / "blobs"
        blobs.mkdir(parents=True)
        mine, shared, via_link, link_manifest, orphan = (c * 64 for c in "abcde")
        partial = "f" * 64
        for digest in (mine, shared, via_link, orphan):
            (blobs / f"sha256-{digest}").write_bytes(b"weights")
        (blobs / f"sha256-{partial}.tmp").write_bytes(b"half")
        (blobs / f"sha256-{link_manifest}").write_text(json.dumps({"layers": [{"digest": f"sha256:{via_link}"}]}))
        (blobs / "notes.txt").write_text("not a piece")
        old = store / "manifests" / "host" / "library" / "old"
        old.mkdir(parents=True)
        (old / "latest").write_text(json.dumps({"layers": [{"digest": f"sha256:{shared}"}]}))
        new = store / "manifests-v2" / "host" / "library" / "new"
        new.mkdir(parents=True)
        (new / "latest").symlink_to(f"../../../../blobs/sha256-{link_manifest}")
        pieces = frozenset({mine, shared, via_link, link_manifest, partial})
        kept = {f"sha256-{d}" for d in (shared, via_link, link_manifest, orphan)} | {"notes.txt"}
        return blobs, pieces, kept

    def test_cancel_removes_only_what_no_installed_model_needs(self, client, fake, tmp_path, monkeypatch):
        blobs, fake.pieces, kept = self.store(tmp_path, monkeypatch)
        fake.gate = threading.Event()
        self.start(client)
        assert client.delete("/api/models/local_ai/install").json()["state"] == "cancelling"
        assert self.start(client, "other:1b").status_code == 409
        fake.gate.set()
        assert wait_done(client)["state"] == "cancelled"
        assert {p.name for p in blobs.iterdir()} == kept

    def test_failed_download_keeps_its_pieces(self, client, fake, tmp_path, monkeypatch):
        blobs, fake.pieces, _ = self.store(tmp_path, monkeypatch)
        before = {p.name for p in blobs.iterdir()}
        fake.pull_lines = [{"error": "unexpected EOF"}]
        self.start(client)
        assert wait_done(client)["state"] == "failed"
        assert {p.name for p in blobs.iterdir()} == before

    def test_removal_with_no_store_does_not_raise(self, tmp_path, monkeypatch):
        monkeypatch.setenv("OLLAMA_MODELS", str(tmp_path / "missing"))
        monkeypatch.setattr(lm, "_SETTLE_SECONDS", 0)
        lm._remove_unfinished(frozenset({"a" * 64}))

    def test_cancel_while_idle_changes_nothing(self, client):
        assert client.delete("/api/models/local_ai/install").json()["state"] == "idle"

    def test_cancel_ends_a_stalled_download_at_once(self, client, fake, tmp_path, monkeypatch):
        blobs, fake.pieces, kept = self.store(tmp_path, monkeypatch)
        release = threading.Event()

        class Stalls(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"status": "pulling model", "completed": 1, "total": 10}\n')
                self.wfile.flush()
                release.wait(10)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Stalls)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        monkeypatch.setattr(lm, "DICTATION_BASE_URL", f"http://127.0.0.1:{server.server_port}")
        monkeypatch.setattr(lm, "_ollama_pull", REAL_PULL)
        try:
            self.start(client)
            for _ in range(250):
                if client.get("/api/models/local_ai/install").json()["completed"] == 1:
                    break
                time.sleep(0.02)
            assert client.get("/api/models/local_ai/install").json()["completed"] == 1
            client.delete("/api/models/local_ai/install")
            started = time.monotonic()
            assert wait_done(client)["state"] == "cancelled"
            assert time.monotonic() - started < 3
            assert {p.name for p in blobs.iterdir()} == kept
        finally:
            release.set()
            server.shutdown()
            server.server_close()

    def test_stalled_download_says_so_and_keeps_its_pieces(self, client, fake, tmp_path, monkeypatch):
        blobs, fake.pieces, _ = self.store(tmp_path, monkeypatch)
        before = {p.name for p in blobs.iterdir()}
        fake.pull_lines = [TimeoutError("timed out")]
        self.start(client)
        s = wait_done(client)
        assert (s["state"], s["message"]) == ("failed", DOWNLOAD_STOPPED)
        assert {p.name for p in blobs.iterdir()} == before

    def test_error_after_cancel_is_a_cancel(self, client, fake, tmp_path, monkeypatch):
        blobs, fake.pieces, kept = self.store(tmp_path, monkeypatch)
        fake.gate = threading.Event()
        fake.pull_lines = [OSError("connection closed")]
        self.start(client)
        client.delete("/api/models/local_ai/install")
        fake.gate.set()
        assert wait_done(client)["state"] == "cancelled"
        assert {p.name for p in blobs.iterdir()} == kept
