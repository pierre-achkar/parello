"""Transcript polishing: the sidecar file, the polished view, and its failure modes."""

import json
import threading
from pathlib import Path

from test_api import client, finished  # noqa: F401  (shared fixtures)

from parello.core.inference import InferenceCoordinator
from parello.dictation.cleanup import CleanupResult


def _fake(monkeypatch, fn):
    monkeypatch.setattr("parello.api.routes.polish.cleanup_text",
                        lambda text, *_a, **_k: fn(text))


def _ok(text):
    return CleanupResult(text=f"Polished {text}.", applied=True, warning=None, model="m")


def _fail(text):
    return CleanupResult(text=text, applied=False, warning="Ollama is not running", model="m")


def _polished_path(job):
    return Path(job.out_dir) / "meeting.polished.json"


def test_polish_writes_file_and_get_returns_polished_text(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.app_state.dictation_prefs.update({"local_model": "shared:8b"})
    posted = client.post(f"/api/jobs/{finished.id}/polish")
    assert posted.status_code == 200
    saved = json.loads(_polished_path(finished).read_text())
    assert saved["schema"] == 1 and saved["model"] == "shared:8b"
    assert saved["texts"] == ["Polished hello.", "Polished hi."]
    got = client.get(f"/api/jobs/{finished.id}/transcript?version=polished").json()
    assert got["kind"] == "polished" and got == posted.json()
    assert [(l["speaker"], l["text"]) for l in got["lines"]] == [
        ("Speaker 1", "Polished hello."), ("Speaker 2", "Polished hi.")]
    assert any(f["name"] == "meeting.polished.json" for f in client.get(f"/api/jobs/{finished.id}").json()["outputs"])
    original = client.get(f"/api/jobs/{finished.id}/transcript").json()
    assert original["kind"] == "diarized" and original["lines"][0]["text"] == "hello"


def test_speaker_rename_after_polish_keeps_polished_text(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    renamed = client.post(f"/api/jobs/{finished.id}/speakers", json={"names": {"Speaker 1": "Ana"}})
    assert renamed.status_code == 200
    got = client.get(f"/api/jobs/{finished.id}/transcript?version=polished").json()
    assert got["lines"][0]["speaker"] == "Ana" and got["lines"][0]["text"] == "Polished hello."


def test_repeated_post_while_polishing_is_409(client, finished, monkeypatch):
    started, release = threading.Event(), threading.Event()

    def slow(text):
        started.set()
        release.wait(5)
        return _ok(text)

    _fake(monkeypatch, slow)
    results = []
    worker = threading.Thread(target=lambda: results.append(client.post(f"/api/jobs/{finished.id}/polish")))
    worker.start()
    assert started.wait(5)
    assert client.get(f"/api/jobs/{finished.id}").json()["polish_generating"] is True
    assert client.post(f"/api/jobs/{finished.id}/polish").status_code == 409
    assert client.delete(f"/api/jobs/{finished.id}/polish").status_code == 409
    release.set()
    worker.join()
    assert results[0].status_code == 200
    assert finished.polish_generating is False


def test_undo_removes_the_polished_version_and_nothing_else(client, finished, monkeypatch):
    before = {path.name: path.read_bytes() for path in Path(finished.out_dir).iterdir()}
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    for _ in range(2):   # a second click changes nothing
        assert client.delete(f"/api/jobs/{finished.id}/polish").status_code == 200
        assert {path.name: path.read_bytes() for path in Path(finished.out_dir).iterdir()} == before
    assert client.get(f"/api/jobs/{finished.id}/transcript?version=polished").json()["kind"] == "none"
    assert {f["name"] for f in client.get(f"/api/jobs/{finished.id}").json()["outputs"]} == set(before)


def test_an_undo_that_fails_says_so_in_plain_words(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    monkeypatch.setattr(Path, "unlink", lambda *_a, **_k: (_ for _ in ()).throw(PermissionError("no")))
    reply = client.delete(f"/api/jobs/{finished.id}/polish")
    assert reply.status_code == 500 and reply.json()["detail"] == "Could not remove the polished version."


def test_all_lines_failing_is_502_and_keeps_previous_polish(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    before = _polished_path(finished).read_bytes()
    _fake(monkeypatch, _fail)
    response = client.post(f"/api/jobs/{finished.id}/polish")
    assert response.status_code == 502 and "Ollama" in response.json()["detail"]
    assert _polished_path(finished).read_bytes() == before
    assert finished.polish_generating is False


def test_failure_without_previous_polish_writes_nothing(client, finished, monkeypatch):
    _fake(monkeypatch, _fail)
    assert client.post(f"/api/jobs/{finished.id}/polish").status_code == 502
    assert not _polished_path(finished).exists()
    assert client.get(f"/api/jobs/{finished.id}/transcript?version=polished").json()["kind"] == "none"


def test_rejected_line_keeps_original_text(client, finished, monkeypatch):
    _fake(monkeypatch, lambda text: _ok(text) if text == "hello" else _fail(text))
    assert client.post(f"/api/jobs/{finished.id}/polish").status_code == 200
    assert json.loads(_polished_path(finished).read_text())["texts"] == ["Polished hello.", "hi"]


def test_busy_inference_is_409(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    lease = InferenceCoordinator().try_acquire("brief")
    try:
        assert client.post(f"/api/jobs/{finished.id}/polish").status_code == 409
    finally:
        lease.release()
    assert finished.polish_generating is False
    assert not _polished_path(finished).exists()


def test_polished_view_is_none_when_original_text_changed(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    path = Path(finished.out_dir) / "meeting.diarized.json"
    data = json.loads(path.read_text())
    data["utterances"][0]["text"] = "edited"
    path.write_text(json.dumps(data), encoding="utf-8")
    assert client.get(f"/api/jobs/{finished.id}/transcript?version=polished").json()["kind"] == "none"


def _scripted_leases(client, monkeypatch, outcomes):
    """Replace the inference lease with one that follows `outcomes`
    (True = granted, False = busy) and logs acquire/release order."""
    from parello.core.inference import BusyError
    log, plan = [], iter(outcomes)

    class _Lease:
        def __enter__(self): return self
        def __exit__(self, *exc): log.append("release")

    def try_acquire(owner):
        if next(plan, True):
            log.append("acquire")
            return _Lease()
        raise BusyError("dictation")

    monkeypatch.setattr(client.app_state.inference, "try_acquire", try_acquire)
    monkeypatch.setattr("parello.api.routes.polish.time.sleep", lambda _s: None)
    return log


def test_lease_is_released_between_lines_so_dictation_can_start(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    log = _scripted_leases(client, monkeypatch, [True, False, False, True])
    assert client.post(f"/api/jobs/{finished.id}/polish").status_code == 200
    assert log == ["acquire", "release", "acquire", "release"]


def test_staying_busy_mid_run_stops_and_keeps_previous_polish(client, finished, monkeypatch):
    _fake(monkeypatch, _ok)
    client.post(f"/api/jobs/{finished.id}/polish")
    before = _polished_path(finished).read_bytes()
    monkeypatch.setattr("parello.api.routes.polish.BUSY_WAIT_S", 0.0)
    _scripted_leases(client, monkeypatch, [True, False])
    response = client.post(f"/api/jobs/{finished.id}/polish")
    assert response.status_code == 409 and response.json()["detail"].endswith("Try again when it is finished. The transcript is unchanged.")
    assert _polished_path(finished).read_bytes() == before
    assert finished.polish_generating is False


def test_no_speech_job_refuses_polish_brief_and_speaker_retry(client, finished):
    finished.no_speech = True
    assert client.get(f"/api/jobs/{finished.id}").json()["no_speech"] is True
    polish = client.post(f"/api/jobs/{finished.id}/polish")
    assert polish.status_code == 409 and "nothing to polish" in polish.json()["detail"]
    brief = client.post(f"/api/jobs/{finished.id}/brief")
    assert brief.status_code == 409 and "nothing to summarize" in brief.json()["detail"]
    retry = client.post(f"/api/jobs/{finished.id}/retry", json={"add_speaker_labels": True})
    assert retry.status_code == 409
