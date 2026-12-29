import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

import pytest

from parello.api.stores.dictation_model_setup import DictationModelSetup
from parello.core import models
from parello.core.model_preparation import (
    PreparationSpec,
    ProcessPreparationWorker,
    SetupModel,
    build_manifest,
    load_manifest,
    save_manifest,
    setup_model,
    verify_artifacts,
)


_FIXTURE_REVISION = "abcdef0123456789abcdef0123456789abcdef01"


class _FixtureHubHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith("/api/models/test/fixture"):
            payload = json.dumps(self.server.model_info).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        filename = path.rsplit("/", 1)[-1]
        content = self.server.files[filename]
        start = 0
        range_header = self.headers.get("Range")
        if range_header and range_header.startswith("bytes="):
            start = int(range_header[6:].split("-", 1)[0])
            self.server.range_requests.append(start)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{len(content) - 1}/{len(content)}")
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(len(content) - start))
        self.end_headers()
        if self.server.stall_download and filename != "config.json" \
                and not self.server.allow_download.is_set():
            self.server.download_started.set()
            try:
                chunk_end = min(start + self.server.stall_after, len(content))
                self.wfile.write(content[start:chunk_end])
                self.wfile.flush()
                self.server.allow_download.wait(timeout=10)
                self.wfile.write(content[chunk_end:])
            except OSError:
                pass
            return
        self.wfile.write(content[start:])

    def do_HEAD(self):
        filename = urlparse(self.path).path.rsplit("/", 1)[-1]
        content = self.server.files[filename]
        self.send_response(200)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("ETag", f'"{self.server.blob_ids[filename]}"')
        self.send_header("X-Repo-Commit", _FIXTURE_REVISION)
        self.end_headers()

    def log_message(self, _format, *_args):
        pass


class _FixtureHub(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, files, *, stall_download=False, stall_after=12 * 1024 * 1024):
        super().__init__(("127.0.0.1", 0), _FixtureHubHandler)
        self.files = files
        self.stall_download = stall_download
        self.stall_after = stall_after
        self.download_started = threading.Event()
        self.allow_download = threading.Event()
        self.range_requests = []
        self.blob_ids = {
            name: hashlib.sha1(
                b"blob " + str(len(content)).encode() + b"\0" + content
            ).hexdigest()
            for name, content in files.items()
        }
        self.model_info = {
            "id": "test/fixture",
            "sha": _FIXTURE_REVISION,
            "siblings": [
                {"rfilename": name, "size": len(content), "blobId": self.blob_ids[name]}
                for name, content in files.items()
            ],
        }
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return f"http://127.0.0.1:{self.server_port}"

    def close(self):
        self.allow_download.set()
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=2)


def _fixture_spec(tmp_path):
    return PreparationSpec(
        request_id="fixture-request",
        model=SetupModel("fixture", "test/fixture", ("config.json", "weights.bin")),
        cache_dir=str(tmp_path / "hub-cache"),
        manifest_dir=str(tmp_path / "manifests"),
    )


def _wait_for_worker(worker, predicate, timeout=8):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        event = worker.read_event()
        if event is not None:
            last = event
            if predicate(event):
                return event
        if not worker.is_alive() and last is not None and predicate(last):
            return last
        time.sleep(0.02)
    raise AssertionError(f"worker did not reach the requested state; last event: {last}")


def _expected(path, content, *, digest="sha256"):
    entry = {"path": path, "size": len(content), "sha256": None, "git_blob_sha1": None}
    if digest == "sha256":
        entry["sha256"] = hashlib.sha256(content).hexdigest()
    else:
        header = b"blob " + str(len(content)).encode() + b"\0"
        entry["git_blob_sha1"] = hashlib.sha1(header + content).hexdigest()
    return entry


def test_setup_model_uses_parellos_current_speech_models():
    parakeet = setup_model("parakeet")
    assert parakeet.repo_id == "mlx-community/parakeet-tdt-0.6b-v3"
    assert parakeet.required == ("config.json", "model.safetensors")


@pytest.mark.parametrize("backend", ["mlx", "faster"])
def test_retired_whisper_backends_are_rejected(backend):
    with pytest.raises(ValueError, match="supported speech model"):
        setup_model(backend)


def test_setup_model_rejects_unknown_backend():
    with pytest.raises(ValueError, match="supported speech model"):
        setup_model("attacker/model")


def test_verifies_sha256_and_git_blob_hashes(tmp_path):
    sha_file = tmp_path / "config.json"
    sha_file.write_bytes(b"{}")
    git_file = tmp_path / "tokenizer.json"
    git_file.write_bytes(b"tokens")

    verify_artifacts(tmp_path, [
        _expected("config.json", b"{}"),
        _expected("tokenizer.json", b"tokens", digest="git"),
    ])


def test_corruption_is_rejected_without_removing_shared_bytes(tmp_path):
    file = tmp_path / "model.safetensors"
    file.write_bytes(b"corrupt")

    with pytest.raises(ValueError, match="verification"):
        verify_artifacts(tmp_path, [_expected("model.safetensors", b"good")])

    assert file.read_bytes() == b"corrupt"


def test_empty_and_missing_artifacts_are_not_verified(tmp_path):
    empty = tmp_path / "empty.bin"
    empty.write_bytes(b"")
    with pytest.raises(ValueError, match="non-empty"):
        verify_artifacts(tmp_path, [{
            **_expected("empty.bin", b"x"), "size": 1,
        }])
    with pytest.raises(ValueError, match="missing"):
        verify_artifacts(tmp_path, [_expected("missing.bin", b"x")])


@pytest.mark.parametrize("name", [
    "../weights", "/absolute", "a/../../weights", "a\\..\\weights", "C:\\weights",
])
def test_manifest_paths_cannot_escape_snapshot(tmp_path, name):
    with pytest.raises(ValueError, match="path"):
        verify_artifacts(tmp_path, [{
            "path": name, "size": 1, "sha256": "0" * 64, "git_blob_sha1": None,
        }])


def test_manifest_rejects_bad_size_digest_and_duplicate_paths(tmp_path):
    artifact = _expected("weights.bin", b"weights")
    (tmp_path / "weights.bin").write_bytes(b"weights")
    malformed = [
        {**artifact, "size": True},
        {**artifact, "sha256": "not-a-digest"},
        {**artifact, "sha256": None, "git_blob_sha1": None},
    ]
    for entry in malformed:
        with pytest.raises(ValueError):
            verify_artifacts(tmp_path, [entry])
    with pytest.raises(ValueError, match="(?i)duplicate"):
        verify_artifacts(tmp_path, [artifact, artifact])


def test_hub_snapshot_symlink_to_shared_blob_is_verified(tmp_path):
    snapshot = tmp_path / "snapshots" / "revision"
    snapshot.mkdir(parents=True)
    blob = tmp_path / "blobs" / "verified-blob"
    blob.parent.mkdir()
    blob.write_bytes(b"model bytes")
    (snapshot / "weights.bin").symlink_to(blob)

    verify_artifacts(snapshot, [_expected("weights.bin", b"model bytes")])


def test_manifest_pins_only_the_required_model_files():
    model = setup_model("parakeet")
    info = SimpleNamespace(
        sha="0123456789abcdef0123456789abcdef01234567",
        siblings=[
            SimpleNamespace(rfilename="config.json", size=2, blob_id="1" * 40, lfs=None),
            SimpleNamespace(rfilename="model.safetensors", size=4, blob_id="3" * 40, lfs=None),
            SimpleNamespace(rfilename="README.md", size=20, blob_id="4" * 40, lfs=None),
        ],
    )

    manifest = build_manifest(model, info)

    assert manifest["version"] == 1
    assert manifest["repo_id"] == "mlx-community/parakeet-tdt-0.6b-v3"
    assert manifest["revision"] == info.sha
    assert [item["path"] for item in manifest["artifacts"]] == [
        "config.json", "model.safetensors",
    ]


def test_manifest_requires_immutable_revision_and_expected_metadata():
    model = setup_model("parakeet")
    info = SimpleNamespace(sha="main", siblings=[])
    with pytest.raises(ValueError, match="revision"):
        build_manifest(model, info)

    info.sha = "0123456789abcdef0123456789abcdef01234567"
    with pytest.raises(ValueError, match="metadata"):
        build_manifest(model, info)


def test_manifest_is_saved_atomically_and_bound_to_model(tmp_path):
    model = setup_model("parakeet")
    info = SimpleNamespace(
        sha="0123456789abcdef0123456789abcdef01234567",
        siblings=[
            SimpleNamespace(rfilename="config.json", size=2, blob_id="1" * 40, lfs=None),
            SimpleNamespace(rfilename="model.safetensors", size=3,
                            blob_id=None,
                            lfs=SimpleNamespace(size=3, sha256="a" * 64)),
        ],
    )
    manifest = build_manifest(model, info)
    path = tmp_path / "manifests" / "parakeet.json"

    save_manifest(path, manifest)

    assert json.loads(path.read_text()) == manifest
    assert path.stat().st_mode & 0o777 == 0o600
    assert load_manifest(path, model) == manifest
    with pytest.raises(ValueError, match="model"):
        load_manifest(path, setup_model("parakeet", "someone/other-model"))


def test_malformed_manifest_is_rejected_without_rewriting_it(tmp_path):
    model = setup_model("parakeet")
    path = tmp_path / "parakeet.json"
    path.write_text('{"version": 99}')

    with pytest.raises(ValueError, match="manifest"):
        load_manifest(path, model)

    assert path.read_text() == '{"version": 99}'


def test_spawned_worker_uses_local_hub_fixture_and_verifies_required_bytes(
    tmp_path, monkeypatch,
):
    files = {"config.json": b"{}", "weights.bin": b"test model weights"}
    server = _FixtureHub(files)
    # This test uses a loopback-only Hub fixture, so an inherited offline flag
    # must not suppress the explicitly local HTTP requests in the child.
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    monkeypatch.setenv("HF_ENDPOINT", server.start())
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path / "hub-cache"))
    worker = ProcessPreparationWorker(_fixture_spec(tmp_path))

    try:
        worker.start()
        event = _wait_for_worker(worker, lambda item: item.get("phase") in {"ready", "failed"})
        assert event["phase"] == "ready", event
        assert event["request_id"] == "fixture-request"
        manifest_path = next((tmp_path / "manifests").glob("*.json"))
        manifest = json.loads(manifest_path.read_text())
        assert manifest["revision"] == _FIXTURE_REVISION
        snapshot = (
            tmp_path / "hub-cache" / "models--test--fixture" / "snapshots"
            / _FIXTURE_REVISION
        )
        assert (snapshot / "config.json").read_bytes() == files["config.json"]
        assert (snapshot / "weights.bin").read_bytes() == files["weights.bin"]
        assert not (snapshot.parent.parent / "refs" / "main").exists()
        from parello.core.models import resolve_cached_path
        assert resolve_cached_path("test/fixture", required_files=tuple(files)) == snapshot.resolve()
    finally:
        if worker.is_alive():
            worker.terminate()
            worker.join(2)
        server.close()


def test_worker_verifies_a_persisted_manifest_offline_without_hub_requests(
    tmp_path, monkeypatch,
):
    files = {"config.json": b"{}", "weights.bin": b"cached model bytes"}
    model = _fixture_spec(tmp_path).model
    info = SimpleNamespace(
        sha=_FIXTURE_REVISION,
        siblings=[
            SimpleNamespace(
                rfilename=name,
                size=len(content),
                blob_id=hashlib.sha1(
                    b"blob " + str(len(content)).encode() + b"\0" + content
                ).hexdigest(),
                lfs=None,
            )
            for name, content in files.items()
        ],
    )
    manifest = build_manifest(model, info)
    cache = tmp_path / "hub-cache"
    repo_cache = cache / "models--test--fixture"
    snapshot = repo_cache / "snapshots" / _FIXTURE_REVISION
    blobs = repo_cache / "blobs"
    snapshot.mkdir(parents=True)
    blobs.mkdir(parents=True)
    for artifact in manifest["artifacts"]:
        content = files[artifact["path"]]
        blob = blobs / artifact["git_blob_sha1"]
        blob.write_bytes(content)
        (snapshot / artifact["path"]).symlink_to(blob)
    manifest_dir = tmp_path / "manifests"
    save_manifest(manifest_dir / "fixture.json", manifest)
    monkeypatch.setenv("HF_ENDPOINT", "http://127.0.0.1:1")
    worker = ProcessPreparationWorker(PreparationSpec(
        request_id="offline-request",
        model=model,
        cache_dir=str(cache),
        manifest_dir=str(manifest_dir),
    ))

    try:
        worker.start()
        event = _wait_for_worker(worker, lambda item: item.get("phase") in {"ready", "failed"})
        assert event["phase"] == "ready", event
        assert event["source"] == "verified-cache"
    finally:
        if worker.is_alive():
            worker.terminate()
            worker.join(2)


def test_worker_reports_metadata_failure_without_creating_a_receipt(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_ENDPOINT", "http://127.0.0.1:1")
    worker = ProcessPreparationWorker(_fixture_spec(tmp_path))

    try:
        worker.start()
        event = _wait_for_worker(worker, lambda item: item.get("phase") in {"ready", "failed"})
        assert event["phase"] == "failed"
        assert event["error"]
        assert not (tmp_path / "manifests" / "fixture.json").exists()
    finally:
        if worker.is_alive():
            worker.terminate()
            worker.join(2)


def test_a_slow_line_counts_as_progress(tmp_path, monkeypatch):
    """A minute without a new byte counts as a stopped download, and the library itself writes only every 10 MB."""
    files = {"config.json": b"{}", "weights.bin": b"x" * (4 * 1024 * 1024)}
    server = _FixtureHub(files, stall_download=True, stall_after=512 * 1024)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    monkeypatch.setenv("HF_ENDPOINT", server.start())
    worker = ProcessPreparationWorker(_fixture_spec(tmp_path))

    try:
        worker.start()
        _wait_for_worker(worker, lambda item: (item.get("bytes_downloaded") or 0) >= 512 * 1024)
    finally:
        if worker.is_alive():
            worker.terminate()
            worker.join(2)
        server.close()


def test_a_damaged_download_is_fetched_again_by_the_next_attempt(tmp_path, monkeypatch):
    files = {"config.json": b"{}", "weights.bin": b"test model weights"}
    server = _FixtureHub(files)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    monkeypatch.setenv("HF_ENDPOINT", server.start())
    weights = tmp_path / "hub-cache/models--test--fixture/snapshots" / _FIXTURE_REVISION / "weights.bin"

    def attempt():
        worker = ProcessPreparationWorker(_fixture_spec(tmp_path))
        try:
            worker.start()
            return _wait_for_worker(worker, lambda item: item.get("phase") in {"ready", "failed"})["phase"]
        finally:
            if worker.is_alive():
                worker.terminate()
                worker.join(2)

    try:
        assert attempt() == "ready"
        weights.write_bytes(b"\0" * len(files["weights.bin"]))  # a power cut: the right size, the wrong bytes
        assert [attempt(), attempt()] == ["failed", "ready"]
        assert weights.read_bytes() == files["weights.bin"]
    finally:
        server.close()


def test_spawned_worker_can_be_terminated_during_stalled_hub_transfer(
    tmp_path, monkeypatch,
):
    files = {"config.json": b"{}", "weights.bin": b"x" * (20 * 1024 * 1024)}
    server = _FixtureHub(files, stall_download=True)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    monkeypatch.setenv("HF_ENDPOINT", server.start())
    spec = _fixture_spec(tmp_path)
    worker = ProcessPreparationWorker(spec)

    try:
        worker.start()
        assert server.download_started.wait(timeout=8)
        progress = None
        progress_deadline = time.monotonic() + 8
        while time.monotonic() < progress_deadline:
            event = worker.read_event()
            if event and event.get("phase") == "downloading" \
                    and (event.get("bytes_downloaded") or 0) > len(files["config.json"]):
                progress = event
                break
            time.sleep(0.02)
        assert progress is not None
        assert progress["bytes_total"] == sum(map(len, files.values()))
        assert 0 < progress["bytes_downloaded"] <= progress["bytes_total"]

        blob_dir = tmp_path / "hub-cache" / "models--test--fixture" / "blobs"
        deadline = time.monotonic() + 3
        worker.terminate()
        worker.join(max(0, deadline - time.monotonic()))
        assert time.monotonic() < deadline
        assert not worker.is_alive()

        incomplete_files = list(
            blob_dir.glob("*.incomplete")
        )
        assert incomplete_files
        assert any(path.stat().st_size > 0 for path in incomplete_files)

        server.allow_download.set()
        retry = ProcessPreparationWorker(spec)
        retry.start()
        event = _wait_for_worker(retry, lambda item: item.get("phase") in {"ready", "failed"})
        assert event["phase"] == "ready", event
        assert any(start > 0 for start in server.range_requests)
        assert (tmp_path / "hub-cache" / "models--test--fixture" / "snapshots"
                / _FIXTURE_REVISION / "weights.bin").read_bytes() == files["weights.bin"]
    finally:
        if "retry" in locals() and retry.is_alive():
            retry.terminate()
            retry.join(2)
        if worker.is_alive():
            worker.terminate()
            worker.join(2)
        server.close()


def test_worker_child_is_cleaned_up_when_its_parent_exits(tmp_path):
    files = {"config.json": b"{}", "weights.bin": b"x" * (20 * 1024 * 1024)}
    server = _FixtureHub(files, stall_download=True)
    endpoint = server.start()
    repository = Path(__file__).resolve().parents[1]
    script = tmp_path / "parent_process.py"
    script.write_text(
        "import os, time\n"
        "from parello.core.model_preparation import PreparationSpec, ProcessPreparationWorker, SetupModel\n"
        "def main():\n"
        "    spec = PreparationSpec('parent-exit', SetupModel('fixture', 'test/fixture', "
        "('config.json', 'weights.bin')), os.environ['PARELLO_TEST_CACHE'], "
        "os.environ['PARELLO_TEST_MANIFESTS'])\n"
        "    worker = ProcessPreparationWorker(spec)\n"
        "    worker.start()\n"
        "    deadline = time.monotonic() + 12\n"
        "    while time.monotonic() < deadline:\n"
        "        event = worker.read_event()\n"
        "        if event and event.get('phase') == 'downloading' and "
        "(event.get('bytes_downloaded') or 0) > 2:\n"
        "            print(f'CHILD_PID={worker._process.pid}', flush=True)\n"
        "            return\n"
        "        time.sleep(0.02)\n"
        "    raise SystemExit('worker did not enter the stalled transfer')\n"
        "if __name__ == '__main__':\n"
        "    main()\n"
    )
    env = os.environ.copy()
    env["HF_ENDPOINT"] = endpoint
    env["HF_HUB_OFFLINE"] = "0"
    env["TRANSFORMERS_OFFLINE"] = "0"
    env["PARELLO_TEST_CACHE"] = str(tmp_path / "cache")
    env["PARELLO_TEST_MANIFESTS"] = str(tmp_path / "manifests")
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [
        str(repository / "backend"), env.get("PYTHONPATH"),
    ]))

    child_pid = None
    try:
        result = subprocess.run(
            [sys.executable, str(script)],
            cwd=repository,
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )
        assert result.returncode == 0, result.stderr
        assert server.download_started.is_set()
        child_line = next(line for line in result.stdout.splitlines() if line.startswith("CHILD_PID="))
        child_pid = int(child_line.split("=", 1)[1])
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            status = subprocess.run(
                ["ps", "-o", "stat=", "-p", str(child_pid)],
                capture_output=True,
                text=True,
                check=False,
            ).stdout.strip()
            if not status or "Z" in status:
                break
            time.sleep(0.05)
        else:
            raise AssertionError(f"worker child {child_pid} survived parent exit (state={status})")
    finally:
        if child_pid is not None:
            try:
                status = subprocess.run(
                    ["ps", "-o", "stat=", "-p", str(child_pid)],
                    capture_output=True,
                    text=True,
                    check=False,
                ).stdout.strip()
                if status and "Z" not in status:
                    os.kill(child_pid, 15)
            except OSError:
                pass
        server.close()


def test_lfs_artifact_is_checked_by_sha256_not_pointer_blob_id():
    model = setup_model("parakeet")
    info = SimpleNamespace(
        sha="0123456789abcdef0123456789abcdef01234567",
        siblings=[
            SimpleNamespace(rfilename="config.json", size=2, blob_id="1" * 40, lfs=None),
            SimpleNamespace(rfilename="model.safetensors", size=3, blob_id="2" * 40,
                            lfs=SimpleNamespace(sha256="a" * 64, size=3)),
        ],
    )
    weights = build_manifest(model, info)["artifacts"][1]
    assert weights["sha256"] == "a" * 64
    assert weights["git_blob_sha1"] is None


def test_cancelling_a_download_removes_it_and_the_next_one_starts_fresh(tmp_path, monkeypatch):
    files = {"config.json": b"{}", "model.safetensors": b"w" * (20 * 1024 * 1024)}
    server = _FixtureHub(files, stall_download=True)
    monkeypatch.setenv("HF_HUB_OFFLINE", "0")
    monkeypatch.setenv("TRANSFORMERS_OFFLINE", "0")
    monkeypatch.setenv("HF_ENDPOINT", server.start())
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path / "hub-cache"))
    repo = tmp_path / "hub-cache" / "models--test--fixture"
    setup = DictationModelSetup(
        state_file=tmp_path / "state" / "model-preparation.json", model_ready=lambda _backend: True,
    )

    def wait_until(done):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            state = setup.get()
            assert state["phase"] != "failed", state["error"]
            if done(state):
                return
            time.sleep(0.02)
        raise AssertionError(f"model preparation did not get there: {setup.get()}")

    try:
        request = setup.start("parakeet", model="test/fixture")
        wait_until(lambda _state: any(
            part.stat().st_size > 0 for part in (repo / "blobs").glob("*.incomplete")
        ))

        assert setup.cancel(request["request_id"])["phase"] == "cancelled"
        assert list((repo / "blobs").glob("*.incomplete")) == []
        assert models.is_cached("test/fixture") is False

        server.allow_download.set()
        setup.start("parakeet", model="test/fixture")
        wait_until(lambda state: state["phase"] == "ready")

        assert server.range_requests == []
        downloaded = repo / "snapshots" / _FIXTURE_REVISION / "model.safetensors"
        assert downloaded.read_bytes() == files["model.safetensors"]
    finally:
        setup.close()
        server.close()
