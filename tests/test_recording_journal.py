"""Crash-safe local meeting recording journal tests."""

import errno
import subprocess
import sys
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import wave
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from parello.core.recording_journal import (
    InvalidChunk,
    JournalError,
    JournalNotice,
    JournalQuotaExceeded,
    RecordingJournal,
    SequenceConflict,
)
from parello.core import recording_journal


def _source():
    return {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}


def test_committed_chunk_is_recovered_after_process_exit(tmp_path):
    root = tmp_path / "journals"
    child = f"""
import numpy as np
import os
from pathlib import Path
from parello.core.recording_journal import RecordingJournal
journal = RecordingJournal(Path({str(root)!r}))
session = journal.create_session([{{'id':'microphone','label':'Microphone','sample_rate':16000}}], session_id='meeting-1')
session.append(source_id='microphone', sequence=0, timestamp_s=0.0, samples=np.ones(16000, dtype=np.float32) * 0.25)
os._exit(0)
"""
    result = subprocess.run([sys.executable, "-c", child], check=False)
    assert result.returncode == 0

    journal = RecordingJournal(root)
    interrupted = journal.recover_interrupted()
    assert len(interrupted) == 1
    session = interrupted[0]
    assert session["id"] == "meeting-1"
    assert session["status"] == "interrupted"
    assert session["sources"][0]["committed_chunks"] == 1
    assert session["sources"][0]["committed_samples"] == 16_000
    assert session["sources"][0]["gaps"] == []

    wav_path = tmp_path / "recovered.wav"
    journal.materialize(session["id"], wav_path)
    with wave.open(str(wav_path), "rb") as audio:
        assert audio.getnframes() == 16_000
        assert audio.getframerate() == 16_000


def test_crash_after_chunk_rename_before_manifest_commit_is_not_acknowledged(tmp_path):
    root = tmp_path / "journals"
    child = f"""
import os
from pathlib import Path
import numpy as np
from parello.core import recording_journal
journal = recording_journal.RecordingJournal(Path({str(root)!r}))
session = journal.create_session([{{'id':'microphone','label':'Microphone','sample_rate':16000}}], session_id='rename-crash')
replace = recording_journal.os.replace
def crash_after_chunk_rename(source, destination):
    replace(source, destination)
    if str(destination).endswith('.pcm'):
        os._exit(0)
recording_journal.os.replace = crash_after_chunk_rename
session.append(source_id='microphone', sequence=0, timestamp_s=0, samples=np.ones(16000, dtype=np.float32))
"""
    result = subprocess.run([sys.executable, "-c", child], check=False)
    assert result.returncode == 0

    journal = RecordingJournal(root)
    interrupted = journal.recover_interrupted()
    assert len(interrupted) == 1
    source = interrupted[0]["sources"][0]
    assert source["committed_chunks"] == 0
    assert source["gaps"] == [{
        "from_sequence": 0, "to_sequence": 0, "reason": "unacknowledged", "timestamp_s": 0.0,
    }]
    assert not list((root / "rename-crash" / "chunks" / "microphone").glob("*.pcm"))


def test_sequence_gap_is_reported_and_kept_separate_from_committed_audio(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="gap")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.zeros(8, np.float32))
    session.append(source_id="microphone", sequence=2, timestamp_s=2, samples=np.zeros(8, np.float32))

    recovered = journal.get_session("gap")
    assert recovered["sources"][0]["committed_sequences"] == [0, 2]
    gaps = recovered["sources"][0]["gaps"]
    assert gaps[0] == {
        "reason": "timestamp_gap", "after_sequence": 0, "before_sequence": 2,
        "from_timestamp_s": 8 / 16_000, "to_timestamp_s": 2.0,
        "duration_seconds": 2.0 - 8 / 16_000,
    }
    assert gaps[1] == {
        "from_sequence": 1, "to_sequence": 1, "timestamp_s": 2.0,
    }


def test_duplicate_sequence_requires_matching_timestamp_as_well_as_pcm(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="sequence-replay")
    samples = np.zeros(16, np.float32)
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=samples)

    duplicate = session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=samples)
    assert duplicate["durable"] is True and duplicate["duplicate"] is True

    with pytest.raises(SequenceConflict, match="different data"):
        session.append(source_id="microphone", sequence=0, timestamp_s=0.01, samples=samples)


def test_timestamp_gaps_and_overlaps_are_reported_even_when_sequences_are_contiguous(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="timeline-gaps")
    samples = np.zeros(16_000, np.float32)
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=samples)
    session.append(source_id="microphone", sequence=1, timestamp_s=2, samples=samples)
    session.append(source_id="microphone", sequence=2, timestamp_s=2.5, samples=samples)

    gaps = journal.get_session("timeline-gaps")["sources"][0]["gaps"]
    summary = journal.get_session("timeline-gaps")["sources"][0]
    assert summary["committed_audio_end_s"] == pytest.approx(3.5)
    assert [gap["reason"] for gap in gaps] == ["timestamp_gap", "timestamp_overlap"]
    assert gaps[0] == {
        "reason": "timestamp_gap", "after_sequence": 0, "before_sequence": 1,
        "from_timestamp_s": 1.0, "to_timestamp_s": 2.0, "duration_seconds": 1.0,
    }
    assert gaps[1] == {
        "reason": "timestamp_overlap", "after_sequence": 1, "before_sequence": 2,
        "from_timestamp_s": 2.5, "to_timestamp_s": 3.0, "duration_seconds": 0.5,
    }


def test_first_chunk_startup_offset_is_not_reported_as_a_confirmed_gap(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="startup-offset")
    session.append(source_id="microphone", sequence=0, timestamp_s=1.465, samples=np.zeros(16_000, np.float32))

    assert journal.get_session("startup-offset")["sources"][0]["gaps"] == []


def test_malformed_source_manifest_is_reported_unreadable_without_crashing_recovery(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="bad-source")
    manifest_path = session.path / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["sources"]["microphone"] = None
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    recovered = journal.recover_interrupted()

    assert len(recovered) == 1
    assert recovered[0]["id"] == "bad-source"
    assert recovered[0]["status"] == "unreadable"
    assert "JournalError" in recovered[0]["error"]


def test_overflowing_timestamp_in_chunk_index_is_reported_unreadable(tmp_path):
    root = tmp_path / "journals"
    journal = RecordingJournal(root)
    session = journal.create_session([_source()], session_id="overflowing-timestamp")
    session.append(source_id="microphone", sequence=0, timestamp_s=0,
                   samples=np.zeros(16, np.float32))
    index = session.path / "chunks" / "microphone" / "index.jsonl"
    record = json.loads(index.read_text(encoding="utf-8").splitlines()[0])
    record["timestamp_s"] = 10 ** 309
    index.write_text(json.dumps(record) + "\n", encoding="utf-8")

    recovered = RecordingJournal(root).recover_interrupted()

    assert len(recovered) == 1
    assert recovered[0]["id"] == "overflowing-timestamp"
    assert recovered[0]["status"] == "unreadable"


def test_oversized_chunk_is_rejected_before_sample_validation_or_conversion(tmp_path, monkeypatch):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="oversized")

    def should_not_scan(values):
        pytest.fail("oversized audio should be rejected before scanning or converting samples")

    monkeypatch.setattr(recording_journal.np, "isfinite", should_not_scan)
    with pytest.raises(InvalidChunk, match="five-second"):
        session.append(source_id="microphone", sequence=0, timestamp_s=0,
                       samples=np.zeros(16_000 * 5 + 1, np.float32))
    assert journal.get_session("oversized")["bytes_committed"] == 0


def test_both_sides_are_mixed_into_one_file_and_nothing_else_stays(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source(), {"id": "system", "label": "System audio", "sample_rate": 16_000}],
                                     session_id="call")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.full(16_000, 0.5, np.float32))
    session.append(source_id="system", sequence=0, timestamp_s=1, samples=np.full(16_000, 0.1, np.float32))

    result = journal.materialize("call", tmp_path / "call.wav")

    assert sorted(p.name for p in tmp_path.iterdir()) == ["call.wav", "journals"]
    assert result["path"] == str(tmp_path / "call.wav") and result["duration"] == 2
    with wave.open(str(tmp_path / "call.wav"), "rb") as audio:
        sound = np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2")
    # The microphone in the first second, the other side in the next.
    assert sound[8_000] == pytest.approx(0.25 * 32767, abs=2) and sound[24_000] == pytest.approx(0.1 * 32767, abs=2)


def test_materialized_wavs_are_fsynced_before_their_names_are_published(tmp_path, monkeypatch):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="durable-wavs")
    session.append(source_id="microphone", sequence=0, timestamp_s=0,
                   samples=np.ones(16_000, np.float32))
    fsynced = set()
    real_fsync_file = getattr(recording_journal, "_fsync_file", None)
    real_replace = recording_journal.os.replace

    def track_fsync(path):
        fsynced.add(Path(path).resolve())
        if real_fsync_file:
            real_fsync_file(path)

    def replace_after_fsync(source, destination):
        if Path(destination).suffix == ".wav":
            assert Path(source).resolve() in fsynced
        real_replace(source, destination)

    monkeypatch.setattr(recording_journal, "_fsync_file", track_fsync, raising=False)
    monkeypatch.setattr(recording_journal.os, "replace", replace_after_fsync)

    journal.materialize("durable-wavs", tmp_path / "recovered.wav")

    assert len(fsynced) >= 2  # per-source WAV and synchronized mix


def test_unacknowledged_frame_header_survives_restart_as_a_gap(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="pending")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.zeros(8, np.float32))
    session.declare_pending(source_id="microphone", sequence=1, timestamp_s=1)

    recovered = RecordingJournal(tmp_path / "journals").recover_interrupted()[0]
    assert recovered["status"] == "interrupted"
    assert recovered["sources"][0]["gaps"] == [{
        "from_sequence": 1, "to_sequence": 1, "reason": "unacknowledged", "timestamp_s": 1.0
    }]


def test_corrupt_committed_chunk_is_reported_as_a_gap(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="corrupt")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.zeros(8, np.float32))
    chunk = next((tmp_path / "journals" / "corrupt" / "chunks").rglob("*.pcm"))
    chunk.write_bytes(b"corrupt")

    recovered = journal.get_session("corrupt")
    assert recovered["sources"][0]["committed_chunks"] == 0
    assert recovered["sources"][0]["gaps"] == [{
        "from_sequence": 0, "to_sequence": 0, "reason": "checksum_mismatch", "timestamp_s": 0.0
    }]


def test_quota_failure_does_not_ack_or_remove_earlier_audio(tmp_path):
    journal = RecordingJournal(tmp_path / "journals", max_session_bytes=16)
    session = journal.create_session([_source()], session_id="quota")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.zeros(4, np.float32))

    with pytest.raises(JournalQuotaExceeded):
        session.append(source_id="microphone", sequence=1, timestamp_s=1, samples=np.zeros(8, np.float32))

    recovered = journal.get_session("quota")
    assert recovered["sources"][0]["committed_sequences"] == [0]
    assert recovered["sources"][0]["gaps"] == [{
        "reason": "storage_limit", "timestamp_s": 1.0,
        "message": "The recording reached its longest possible length; everything until then is saved.",
    }]
    assert recovered["bytes_committed"] == 8


def test_chunk_duration_and_meeting_timeline_are_bounded(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="bounded")

    with pytest.raises(InvalidChunk, match="five-second"):
        session.append(source_id="microphone", sequence=0, timestamp_s=0,
                       samples=np.zeros(16_000 * 6, np.float32))
    with pytest.raises(JournalQuotaExceeded) as too_long:
        session.append(source_id="microphone", sequence=0, timestamp_s=12 * 60 * 60,
                       samples=np.zeros(1, np.float32))
    assert isinstance(too_long.value, JournalNotice)
    assert str(too_long.value) == "The recording reached its longest possible length."

    assert journal.get_session("bounded")["bytes_committed"] == 0


def test_a_full_disk_at_startup_does_not_make_a_good_recording_unreadable(tmp_path, monkeypatch):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="full-disk")
    session.append(source_id="microphone", sequence=0, timestamp_s=0,
                   samples=np.zeros(16_000, np.float32))

    def full(*_args):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(journal, "_write_manifest", full)

    assert [(row["id"], row["status"]) for row in journal.recover_interrupted()] == [
        ("full-disk", "interrupted")]


def test_materialization_checks_disk_space_before_creating_partial_outputs(tmp_path, monkeypatch):
    import parello.core.recording_journal as journal_module

    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="low-disk")
    session.append(source_id="microphone", sequence=0, timestamp_s=0,
                   samples=np.zeros(16_000, np.float32))
    monkeypatch.setattr(journal_module.shutil, "disk_usage", lambda _path: SimpleNamespace(free=1))
    destination = tmp_path / "recovered.wav"

    with pytest.raises(JournalNotice, match="free disk space"):
        journal.materialize("low-disk", destination)

    assert [p.name for p in tmp_path.iterdir()] == ["journals"]


def test_source_failure_is_kept_as_a_timestamped_gap(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="source-failure")
    session.append(source_id="microphone", sequence=0, timestamp_s=0,
                   samples=np.zeros(16_000, np.float32))
    journal.mark_source_failed(
        "source-failure", "microphone", timestamp_s=4.25,
        message="The selected microphone was disconnected.",
    )

    recovered = journal.get_session("source-failure")
    assert recovered["gaps"] == [{
        "source_id": "microphone", "reason": "source_failure", "timestamp_s": 4.25,
        "message": "The selected microphone was disconnected.",
    }]


def test_recovery_claim_is_atomic_for_concurrent_requests(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    journal.create_session([_source()], session_id="concurrent-recovery")
    journal.mark_status("concurrent-recovery", "interrupted")
    barrier = Barrier(3)

    def claim():
        barrier.wait()
        try:
            return journal.begin_recovery("concurrent-recovery")
        except JournalError:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(claim) for _ in range(2)]
        barrier.wait()
        results = [future.result() for future in futures]

    assert sum(result is not None for result in results) == 1
    assert journal.get_session("concurrent-recovery")["status"] == "recovering"


def test_chunk_index_keeps_manifest_constant_sized_and_iterates_from_cursor(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="long-meeting")
    for sequence in range(64):
        session.append(
            source_id="microphone", sequence=sequence, timestamp_s=float(sequence),
            samples=np.zeros(16, np.float32),
        )

    manifest = session.path / "manifest.json"
    index = session.path / "chunks" / "microphone" / "index.jsonl"
    assert manifest.stat().st_size < 2_000
    assert len(index.read_text(encoding="utf-8").splitlines()) == 64
    frames = list(journal.iter_audio("long-meeting", after_sequences={"microphone": 63}))
    assert [(frame["sequence"], frame["timestamp_s"]) for frame in frames] == [(63, 63.0)]


def test_torn_index_tail_is_truncated_before_the_next_commit(tmp_path):
    root = tmp_path / "journals"
    journal = RecordingJournal(root)
    session = journal.create_session([_source()], session_id="torn-index")
    session.append(source_id="microphone", sequence=0, timestamp_s=0, samples=np.zeros(16, np.float32))
    index = session.path / "chunks" / "microphone" / "index.jsonl"
    with index.open("ab") as stream:
        stream.write(b'{"sequence":1')

    restarted = RecordingJournal(root)
    resumed = restarted.open_session("torn-index")
    resumed.declare_pending(source_id="microphone", sequence=1, timestamp_s=0.001)
    resumed.append(source_id="microphone", sequence=1, timestamp_s=0.001, samples=np.zeros(16, np.float32))

    summary = restarted.get_session("torn-index")
    assert summary["sources"][0]["committed_sequences"] == [0, 1]
    assert summary["sources"][0]["gaps"] == []


def test_legacy_manifest_chunks_are_migrated_without_losing_recording_data(tmp_path):
    root = tmp_path / "journals"
    journal = RecordingJournal(root)
    session = journal.create_session([_source()], session_id="legacy")
    raw = np.zeros(16, dtype="<i2").tobytes()
    chunk_path = session.path / "chunks" / "microphone" / "000000000000.pcm"
    chunk_path.parent.mkdir(parents=True)
    chunk_path.write_bytes(raw)
    manifest_path = session.path / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["sources"]["microphone"]["chunks"] = [{
        "sequence": 0, "timestamp_s": 0, "sample_rate": 16_000,
        "samples": 16, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
    }]
    manifest["sources"]["microphone"]["pending"] = []
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    migrated = RecordingJournal(root).get_session("legacy")

    assert migrated["sources"][0]["committed_sequences"] == [0]
    assert (session.path / "chunks" / "microphone" / "index.jsonl").is_file()
    compacted = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert "chunks" not in compacted["sources"]["microphone"]


def test_discard_interrupted_session_removes_only_that_local_journal(tmp_path):
    root = tmp_path / "journals"
    journal = RecordingJournal(root)
    discarded = journal.create_session([_source()], session_id="discard-this")
    discarded.append(source_id="microphone", sequence=0, timestamp_s=0,
                     samples=np.ones(16, dtype=np.float32))
    journal.mark_status("discard-this", "interrupted")
    preserved = journal.create_session([_source()], session_id="keep-this")
    journal.mark_status("keep-this", "interrupted")

    assert journal.discard_session("discard-this") is True
    assert not discarded.path.exists()
    assert preserved.path.is_dir()
    assert journal.discard_session("discard-this") is False


def test_discard_rejects_a_recording_that_has_not_been_interrupted(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="still-recording")

    with pytest.raises(JournalError, match="no longer available"):
        journal.discard_session("still-recording")

    assert session.path.is_dir()


@pytest.mark.parametrize("status", ["recording", "recovering", "stopped", "failed", "unknown"])
def test_discard_rejects_a_symlinked_manifest_for_non_interrupted_sessions(tmp_path, status):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id=f"linked-{status}")
    manifest_path = session.path / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["status"] = status
    linked_manifest = tmp_path / f"{status}-manifest.json"
    linked_manifest.write_text(json.dumps(manifest), encoding="utf-8")
    manifest_path.unlink()
    manifest_path.symlink_to(linked_manifest)

    with pytest.raises(JournalError, match="no longer available"):
        journal.discard_session(session.id)

    assert session.path.is_dir()
    assert linked_manifest.is_file()


def test_discard_unreadable_symlink_manifest_removes_only_the_local_entry(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="unreadable-link")
    manifest_path = session.path / "manifest.json"
    linked_manifest = tmp_path / "malformed-manifest.json"
    linked_manifest.write_text("{broken", encoding="utf-8")
    manifest_path.unlink()
    manifest_path.symlink_to(linked_manifest)

    assert journal.discard_session(session.id) is True

    assert not session.path.exists()
    assert linked_manifest.read_text(encoding="utf-8") == "{broken"


def test_broken_manifest_symlink_is_listed_and_can_be_discarded(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="broken-link")
    manifest_path = session.path / "manifest.json"
    target = tmp_path / "missing-target.json"
    manifest_path.unlink()
    manifest_path.symlink_to(target)

    rows = journal.recover_interrupted()

    assert len(rows) == 1
    assert rows[0]["status"] == "unreadable"
    assert journal.discard_session(session.id) is True
    assert not session.path.exists()
    assert not target.exists()


def test_unreadable_journal_can_be_explicitly_discarded(tmp_path):
    journal = RecordingJournal(tmp_path / "journals")
    session = journal.create_session([_source()], session_id="unreadable")
    manifest = session.path / "manifest.json"
    manifest.write_text("{broken", encoding="utf-8")

    assert journal.discard_session("unreadable") is True
    assert not session.path.exists()
