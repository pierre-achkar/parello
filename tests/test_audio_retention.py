"""Audio retention: only audio is deleted, only when safe."""

import time

import pytest

from parello import jobs
from parello.api import create_app
from parello.jobs import JobStore
from fastapi.testclient import TestClient

DAY = 86400


@pytest.fixture
def env(tmp_path):
    inp, out = tmp_path / "in", tmp_path / "out"
    inp.mkdir()
    out.mkdir()
    policy = {"v": "after_final"}
    store = JobStore(out, inp, audio_retention=lambda: policy["v"])
    return store, inp, out, policy, tmp_path


def make(store, inp, name="a.wav", status="done", finished=None, source=None):
    src = source or inp / name
    if not src.exists():
        src.write_bytes(b"audio")
    job = jobs.new_job(source=src, filename=name, mode="transcribe", language="auto")
    job.status = status
    job.finished_at = finished if finished is not None else time.time()
    store._jobs[job.id] = job
    store._order.append(job.id)
    return job


def test_keep_does_nothing(env):
    store, inp, _, policy, _ = env
    policy["v"] = "keep"
    job = make(store, inp)
    store.sweep_audio()
    assert (inp / "a.wav").exists() and job.audio_deleted_at is None


def test_after_final_deletes_audio_not_draft_or_outputs(env):
    store, inp, out, _, _ = env
    job = make(store, inp)
    draft = inp / "a.live.json"
    draft.write_text("{}")
    job.live_transcript_path = str(draft)
    tracks = inp / "a.sources"
    tracks.mkdir()
    (tracks / "mic.wav").write_bytes(b"x")
    result = out / "r"
    result.mkdir()
    (result / "a.txt").write_text("hi")
    store.sweep_audio()
    assert not (inp / "a.wav").exists() and not tracks.exists()
    assert draft.exists() and (result / "a.txt").exists()
    assert job.audio_deleted_at and not job.retryable
    assert job.to_dict()["audio_deleted_at"] == job.audio_deleted_at


def test_30d_only_when_old_enough(env):
    store, inp, _, policy, _ = env
    policy["v"] = "30d"
    now = 1_000_000_000.0
    job = make(store, inp, finished=now - 29 * DAY)
    store.sweep_audio(now=now)
    assert (inp / "a.wav").exists()
    store.sweep_audio(now=now + 2 * DAY)
    assert not (inp / "a.wav").exists() and job.audio_deleted_at


@pytest.mark.parametrize("status", ["error", "cancelled", "queued", "running"])
def test_unfinished_keeps_audio(env, status):
    store, inp, *_ = env
    job = make(store, inp, status=status)
    store.sweep_audio()
    assert (inp / "a.wav").exists() and job.audio_deleted_at is None


def test_speaker_failure_keeps_audio_until_successful_retry(env):
    store, inp, *_ = env
    make(store, inp, finished=time.time() - 30)
    job = make(store, inp)
    job.speaker_labels_failed = True
    store.sweep_audio()
    assert job.retryable
    make(store, inp, source=inp / "a.wav", finished=time.time() + 1)
    store.sweep_audio()
    assert job.retryable
    retry = make(store, inp, source=inp / "a.wav", finished=time.time() + 2)
    retry.mode = "both"
    store.sweep_audio()
    assert not (inp / "a.wav").exists()


def test_speaker_setup_pending_does_not_discard_recording(env):
    store, inp, *_ = env
    job = make(store, inp)
    job.speaker_labels_pending = True
    store.sweep_audio()
    assert job.retryable


def test_shared_source_with_active_retry_is_kept(env):
    store, inp, *_ = env
    make(store, inp)
    make(store, inp, status="running", source=inp / "a.wav")
    store.sweep_audio()
    assert (inp / "a.wav").exists()


def test_30d_uses_latest_done_job_of_shared_source(env):
    store, inp, _, policy, _ = env
    policy["v"] = "30d"
    now = 1_000_000_000.0
    make(store, inp, finished=now - 40 * DAY)
    make(store, inp, finished=now - 1 * DAY, source=inp / "a.wav")
    store.sweep_audio(now=now)
    assert (inp / "a.wav").exists()


def test_file_outside_input_root_untouched(env):
    store, inp, _, _, tmp = env
    outside = tmp / "elsewhere.wav"
    outside.write_bytes(b"x")
    job = make(store, inp, source=outside)
    store.sweep_audio()
    assert outside.exists() and job.audio_deleted_at is None


def test_routes_return_410_when_deleted(tmp_path, monkeypatch):
    from parello.core import inference
    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(input_dir=tmp_path / "in", output_dir=tmp_path / "out",
                     state_file=tmp_path / "state.json")
    with TestClient(app, base_url="http://127.0.0.1") as c:
        store = app.state.ctx.store
        job = make(store, app.state.ctx.input_dir)
        job.audio_deleted_at = time.time()
        for call in (lambda: c.get(f"/api/jobs/{job.id}/audio"),
                     lambda: c.post(f"/api/jobs/{job.id}/retry")):
            r = call()
            assert r.status_code == 410
            assert "deleted by your retention setting" in r.json()["detail"]


def _journal(root):
    from parello.core.recording_journal import RecordingJournal
    return RecordingJournal(root)


def test_discard_stopped_only_removes_stopped(tmp_path):
    j = _journal(tmp_path / "j")
    for sid in ("stopped1", "recording1", "interrupted1"):
        j.create_session([{"id": "mic", "label": "Mic", "sample_rate": 16000}], session_id=sid)
    j.mark_status("stopped1", "stopped")
    j.mark_status("interrupted1", "interrupted")
    assert j.discard_stopped("stopped1") is True
    assert j.discard_stopped("recording1") is False
    assert j.discard_stopped("interrupted1") is False
    assert j.discard_stopped("missing") is False
    assert not (tmp_path / "j" / "stopped1").exists()
    assert (tmp_path / "j" / "recording1").exists() and (tmp_path / "j" / "interrupted1").exists()


def test_sweep_discards_journal_and_tolerates_none(tmp_path):
    inp, out = tmp_path / "in", tmp_path / "out"
    inp.mkdir()
    out.mkdir()
    seen = []
    store = JobStore(out, inp, audio_retention=lambda: "after_final",
                     discard_journal=lambda jid: seen.append(jid) or True)
    a = make(store, inp, "a.wav")
    a.capture = {"journal_id": "sess1"}
    make(store, inp, "b.wav")  # no journal_id
    store.sweep_audio()
    assert seen == ["sess1"] and a.audio_deleted_at


def test_saving_settings_sweeps_now(tmp_path, monkeypatch):
    from parello.core import inference
    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(input_dir=tmp_path / "in", output_dir=tmp_path / "out",
                     state_file=tmp_path / "state.json")
    with TestClient(app, base_url="http://127.0.0.1") as c:
        ctx = app.state.ctx
        job = make(ctx.store, ctx.input_dir)
        assert c.post("/api/settings", json={"audio_retention": "after_final"}).status_code == 200
        assert job.audio_deleted_at and not (ctx.input_dir / "a.wav").exists()
