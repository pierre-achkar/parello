"""Audio retention: only audio is deleted, only when safe."""

import time

import numpy as np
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


# --- one audio file per recording -------------------------------------------

@pytest.fixture
def live(tmp_path, monkeypatch):
    """A stopped live recording as versions up to 0.1.2 left it: the recording, its separate sides and the recovery copy."""
    monkeypatch.setattr(JobStore, "_run_forever", lambda self: None)   # the tests call the clean-up themselves

    def build(status="done"):
        inp, out = tmp_path / "in", tmp_path / "out"
        inp.mkdir()
        out.mkdir()
        journal = _journal(inp / ".live-sessions")
        _session(journal, "meeting", "stopped")
        store = JobStore(out, inp, state_file=tmp_path / "jobs.json", discard_journal=journal.discard_stopped)
        job = make(store, inp, "live-1.wav", status=status)
        job.origin, job.capture = "live", {"journal_id": "meeting"}
        (inp / "live-1.sources").mkdir()
        (inp / "live-1.sources" / "mic.wav").write_bytes(b"audio")
        return store, job, inp, journal
    return build


def _session(journal, name, status):
    session = journal.create_session([{"id": "mic", "label": "Mic", "sample_rate": 16000}], session_id=name)
    session.append(source_id="mic", sequence=0, timestamp_s=0.0, samples=np.zeros(160, np.float32))
    journal.mark_status(name, status)


def _audio(inp):
    return sorted(str(p.relative_to(inp)) for p in inp.rglob("*") if p.suffix in (".wav", ".pcm", ".tmp"))


def test_a_finished_recording_keeps_one_audio_file(live):
    store, job, inp, _ = live()
    store.sweep_audio()
    assert _audio(inp) == ["live-1.wav"]
    assert job.retryable and job.audio_deleted_at is None


@pytest.mark.parametrize("status", ["queued", "running", "error", "cancelled"])
def test_copies_stay_until_the_transcript_is_final(live, status):
    store, _, inp, _ = live(status)
    before = _audio(inp)
    store.sweep_audio()
    assert _audio(inp) == before and len(before) == 3


def test_copies_stay_while_another_version_is_running(live):
    store, job, inp, _ = live()
    retry = make(store, inp, "live-1.wav", status="running")
    retry.capture = dict(job.capture)
    store.sweep_audio()
    assert len(_audio(inp)) == 3


def test_copies_stay_when_the_recording_itself_is_missing(live):
    store, _, inp, _ = live()
    (inp / "live-1.wav").unlink()
    store.sweep_audio()
    assert len(_audio(inp)) == 2


@pytest.mark.parametrize("status", ["done", "error"])
def test_removing_a_recording_with_its_files_leaves_no_audio(live, status):
    store, job, inp, _ = live(status)
    assert store.delete(job.id, remove_files=True)
    assert _audio(inp) == [] and not (inp / ".live-sessions" / "meeting").exists()


def test_removing_one_version_keeps_the_audio_for_the_other(live):
    store, job, inp, _ = live("error")
    retry = make(store, inp, "live-1.wav", status="error")
    retry.capture = dict(job.capture)
    before = _audio(inp)
    assert store.delete(job.id, remove_files=True)
    assert _audio(inp) == before
    assert store.delete(retry.id, remove_files=True)
    assert _audio(inp) == []


def test_removing_only_from_the_list_keeps_the_recording(live):
    store, job, inp, _ = live()
    assert store.delete(job.id)
    assert "live-1.wav" in _audio(inp)


def test_the_next_start_removes_what_was_left_of_removed_recordings(live, tmp_path, monkeypatch):
    store, job, inp, _ = live()
    store.delete(job.id)                              # as 0.1.2 did it: the list and the recording itself
    (inp / "live-1.wav").unlink()
    for name in ("live-2", "Recording 3 Dec 2026, 09.05"):   # Parello was killed while it saved these
        (inp / f".{name}.wav.abc.tmp").write_bytes(b"audio")
        (inp / f".{name}.abc.tmp").mkdir()
        (inp / f".{name}.abc.tmp" / "mic.wav").write_bytes(b"audio")
    monkeypatch.undo()
    from parello.core import inference
    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    create_app(input_dir=inp, output_dir=tmp_path / "out", state_file=store.state_file)
    for _ in range(100):
        if not _audio(inp):
            break
        time.sleep(0.05)
    assert _audio(inp) == []


def _next_start(store, journal):
    again = JobStore(store.output_root, store.input_root, state_file=store.state_file,
                     discard_journal=journal.discard_stopped)
    again._remove_leftovers()
    again.sweep_audio()


def test_the_next_start_leaves_other_recordings_alone(live):
    store, _, inp, journal = live("error")
    _session(journal, "interrupted", "interrupted")
    (inp / "kept.wav").write_bytes(b"audio")          # removed from the list only: the file was kept on purpose
    store.save()
    before = _audio(inp)
    _next_start(store, journal)
    assert _audio(inp) == before and len(before) == 5


@pytest.mark.parametrize("content", [None, "not json"])
def test_without_a_readable_list_the_next_start_deletes_nothing(live, content):
    store, _, inp, journal = live()
    before = _audio(inp)
    if content is not None:
        store.state_file.write_text(content)
    _next_start(store, journal)
    assert _audio(inp) == before and len(before) == 3
