import errno
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import pytest

from pathlib import Path

from helpers import shown_in_finder
from parello import jobs
from parello.jobs import worker


class TestEstimate:
    def test_both_costs_more_than_either_alone(self):
        d = 600.0
        assert jobs.estimate_seconds(d, "both") > jobs.estimate_seconds(d, "transcribe")
        assert jobs.estimate_seconds(d, "both") > jobs.estimate_seconds(d, "diarize")

    def test_unknown_duration_falls_back(self):
        assert jobs.estimate_seconds(None, "both") == 60.0


class TestJob:
    def make(self, **kw):
        return jobs.new_job(source=Path("/tmp/a.wav"), filename="a.wav",
                            mode=kw.pop("mode", "both"), language="auto", **kw)

    def test_rejects_an_unknown_mode(self):
        with pytest.raises(ValueError, match="mode must be"):
            self.make(mode="nonsense")

    def test_progress_is_zero_before_it_starts(self):
        assert self.make().progress() == 0.0

    def test_progress_is_capped_below_one_while_running(self):
        job = self.make()
        job.status, job.duration = "running", 10.0
        job.started_at = time.time() - 10_000
        assert job.progress() == 0.95

    def test_progress_is_one_when_done(self):
        job = self.make(); job.status = "done"
        assert job.progress() == 1.0

    def test_log_is_bounded(self):
        job = self.make()
        for i in range(jobs.MAX_LOG_LINES + 50):
            job.add_log(str(i))
        assert len(job.log) == jobs.MAX_LOG_LINES
        assert job.log[-1] == str(jobs.MAX_LOG_LINES + 49)   # newest kept

    def test_downloading_is_reported_as_indeterminate(self):
        job = self.make(); job.status, job.stage = "running", "downloading"
        d = job.to_dict()
        assert d["indeterminate"] is True and d["eta"] is None

    def test_upload_is_the_default_origin(self):
        d = self.make().to_dict()
        assert d["origin"] == "upload"
        assert d["live_backend"] is None and d["capture"] is None

    def test_live_provenance_round_trips_through_to_dict(self):
        job = self.make(origin="live", asr_backend="mlx",
                        asr_model="mlx-community/whisper-large-v3-turbo",
                        diarization_model="pyannote/speaker-diarization-community-1",
                        live_backend="parakeet", live_model="mlx-community/parakeet-tdt-0.6b-v3",
                        capture={"sample_rate": 16000, "channels": 1, "source": "mic"},
                        recorded_at=1_700_000_000.0)
        d = job.to_dict()
        assert d["origin"] == "live"
        assert d["asr_backend"] == "mlx"
        assert d["live_backend"] == "parakeet"
        assert d["live_model"] == "mlx-community/parakeet-tdt-0.6b-v3"
        assert d["capture"]["source"] == "mic"
        assert d["recorded_at"] == 1_700_000_000.0


class TestCollectOutputs:
    """Most-specific suffix wins, so .live.json/.meta.json must be tested before
    the plain .json entry -- see the comment on collect_outputs itself."""

    def test_live_and_meta_json_are_labelled_and_not_mistaken_for_the_transcript(self, tmp_path):
        (tmp_path / "meeting.json").write_text("{}")
        (tmp_path / "meeting.live.json").write_text("{}")
        (tmp_path / "meeting.meta.json").write_text("{}")

        by_name = {f["name"]: f["label"] for f in jobs.collect_outputs(tmp_path)}
        assert by_name["meeting.json"] == "Transcript (JSON)"
        assert by_name["meeting.live.json"] == "Live transcript (JSON)"
        assert by_name["meeting.meta.json"] == "Run metadata"

    def test_provenance_files_sort_after_the_deliverables(self, tmp_path):
        (tmp_path / "meeting.txt").write_text("hi")
        (tmp_path / "meeting.meta.json").write_text("{}")
        (tmp_path / "meeting.live.json").write_text("{}")

        names = [f["name"] for f in jobs.collect_outputs(tmp_path)]
        assert names.index("meeting.txt") < names.index("meeting.live.json") < names.index("meeting.meta.json")


def test_refinement_copies_the_live_draft_and_keeps_its_source_for_retry(tmp_path):
    source = tmp_path / "input" / "meeting.live.json"
    source.parent.mkdir()
    source.write_text('{"segments": [{"id": "draft-1", "text": "hello"}]}', encoding="utf-8")
    out_dir = tmp_path / "outputs" / "first-run"

    destination = worker.copy_live_transcript(source, out_dir, "meeting")

    assert destination == out_dir / "meeting.live.json"
    assert destination.read_text(encoding="utf-8") == source.read_text(encoding="utf-8")
    assert source.is_file(), "a refinement must not consume the only saved live draft"


@pytest.mark.skipif(not hasattr(os, "chflags"), reason="only macOS can hide a file from Finder")
def test_a_live_draft_from_an_older_version_is_hidden_next_to_the_result(tmp_path):
    (tmp_path / "talk.live.json").write_text("{}")
    worker.copy_live_transcript(tmp_path / "talk.live.json", tmp_path / "Talk", "talk")
    assert shown_in_finder(tmp_path / "Talk") == []


def test_worker_writes_live_provenance_into_final_transcript(monkeypatch, tmp_path):
    from parello.core import asr, audio, formats, models, pipeline

    source = tmp_path / "input" / "meeting.wav"
    source.parent.mkdir()
    source.write_bytes(b"disposable test audio")
    live_draft = source.parent / "meeting.live.json"
    live_draft.write_text(json.dumps({"segments": [
        {"id": "live-0", "start": 0.0, "end": 1.0, "text": "draft wording"},
    ]}), encoding="utf-8")
    out_dir = tmp_path / "outputs" / "run"
    monkeypatch.setattr(audio, "decode", lambda _: [0, 0])
    monkeypatch.setattr(audio, "SAMPLE_RATE", 1)
    monkeypatch.setattr(models, "is_cached", lambda _: True)
    monkeypatch.setattr(models, "download_note", lambda _: None)

    def transcribe(path, output, options, samples=None):
        payload = {"language": "en", "model": "test-final-model", "segments": [
            {"id": 1, "start": 0.25, "end": 1.25, "text": "final wording"},
        ]}
        json_path = formats.write_json(output / "meeting.json", payload)
        return pipeline.TranscribeResult(payload, [json_path], json_path, 2.0, 0.1)

    monkeypatch.setattr(pipeline, "run_transcription", transcribe)

    class Queue:
        def put(self, _message):
            pass

    worker._do_work({
        "source": str(source), "out_dir": str(out_dir), "mode": "transcribe",
        "language": "en", "asr_backend": "parakeet", "asr_model": "test-final-model",
        "live_transcript": str(live_draft), "job_id": "retry-job", "retry_of": "live-job",
    }, Queue())

    final = json.loads((out_dir / "meeting.json").read_text(encoding="utf-8"))
    assert final["segments"][0]["live_segment_ids"] == ["live-0"]
    assert final["provenance"] == {"live_transcript": "meeting.live.json"}
    meta = json.loads((out_dir / "meeting.meta.json").read_text(encoding="utf-8"))
    assert meta["job_id"] == "retry-job"
    assert meta["retry_of"] == "live-job"
    assert meta["origin"] == "upload"
    assert live_draft.is_file(), "final processing must keep the persisted draft"


def test_import_returns_plain_transcript_when_speaker_processing_fails(monkeypatch, tmp_path):
    from queue import SimpleQueue

    from parello.core import audio, diarization, formats, models, pipeline

    source = tmp_path / "interview.wav"
    source.write_bytes(b"disposable test audio")
    destination = tmp_path / "transcripts"
    monkeypatch.setattr(audio, "decode", lambda _: [0, 0])
    monkeypatch.setattr(models, "is_cached", lambda _: True)
    monkeypatch.setattr(diarization, "resolve_token", lambda *_args, **_kwargs: "test-token")

    def transcribe(_path, output, _options, samples=None):
        payload = {"language": "en", "segments": [
            {"start": 0.0, "end": 1.0, "text": "The archive opens next Tuesday."},
        ]}
        transcript = formats.write_json(output / "interview.json", payload)
        return pipeline.TranscribeResult(payload, [transcript], transcript, 1.0, 0.1)

    def fail_speaker_processing(_path, output, _options, *_args, **_kwargs):
        formats.write_json(output / "interview.diarized.json", {"utterances": []})
        raise RuntimeError("Speaker model unavailable offline.")

    monkeypatch.setattr(pipeline, "run_transcription", transcribe)
    monkeypatch.setattr(pipeline, "run_diarization", fail_speaker_processing)
    result = worker._do_work({
        "source": str(source), "out_dir": str(destination), "mode": "both",
        "language": "en", "origin": "upload",
    }, SimpleQueue())

    assert "interview.json" in {output["name"] for output in result["outputs"]}
    assert result["speaker_labels_failed"] is True
    assert not (destination / "interview.diarized.json").exists()
    assert json.loads((destination / "interview.json").read_text())["segments"][0]["text"] == (
        "The archive opens next Tuesday."
    )
    assert source.is_file()


def test_worker_checks_the_selected_diarization_model_cache(monkeypatch, tmp_path):
    from types import SimpleNamespace

    from parello.core import asr, audio, diarization, models, pipeline

    source = tmp_path / "meeting.wav"
    source.write_bytes(b"disposable test audio")
    monkeypatch.setattr(audio, "decode", lambda _: [0, 0])
    monkeypatch.setattr(audio, "SAMPLE_RATE", 1)
    monkeypatch.setattr(models, "is_cached", lambda model: model == "selected-speaker-model")
    monkeypatch.setattr(models, "download_note", lambda _: None)
    monkeypatch.setattr(diarization, "resolve_token", lambda *_args, **_kwargs: "token")
    stages = []

    def run_diarization(path, output, options, transcript=None, samples=None):
        assert options.model == "selected-speaker-model"
        return SimpleNamespace(turns=[{"speaker": "Anna"}], duration=2.0,
                               device="cpu", elapsed=0.1)

    monkeypatch.setattr(pipeline, "run_diarization", run_diarization)

    class Queue:
        def put(self, message):
            if message[0] == "stage":
                stages.append(message[1])

    worker._do_work({
        "source": str(source), "out_dir": str(tmp_path / "out"), "mode": "diarize",
        "language": "en", "asr_backend": "parakeet", "asr_model": "test-final-model",
        "diarization_model": "selected-speaker-model",
    }, Queue())

    assert "downloading" not in stages


class TestStore:
    def store(self, tmp_path):
        return jobs.JobStore(output_root=tmp_path / "out", input_root=tmp_path / "in",
                             state_file=tmp_path / "state.json")

    def test_a_full_disk_before_the_worker_starts_says_so(self, tmp_path, monkeypatch):
        from parello.core.model_preparation import DISK_FULL
        from parello.jobs import store as store_module

        def full(_root, _title):
            raise OSError(errno.ENOSPC, "No space left on device", str(tmp_path))

        monkeypatch.setattr(store_module, "_reserve_output_folder", full)
        store = self.store(tmp_path)
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav",
                           mode="transcribe", language="auto")
        store.submit(job)
        deadline = time.monotonic() + 10
        while job.status in ("queued", "running") and time.monotonic() < deadline:
            time.sleep(0.05)

        assert job.status == "error"
        assert job.error == DISK_FULL
        assert store._worker.is_alive()

    def test_completed_jobs_get_named_folders_and_rename_keeps_artifacts(self, tmp_path, monkeypatch):
        from queue import SimpleQueue
        from types import SimpleNamespace

        parent = tmp_path / "out"
        store = jobs.JobStore(output_root=parent, input_root=tmp_path / "in",
                              state_file=tmp_path / "state.json", output_parent=lambda: parent)

        def finish(job, _lease):
            output = Path(job.out_dir)
            output.mkdir(parents=True, exist_ok=True)
            (output / "original.txt").write_text(job.filename)
            messages = SimpleQueue()
            messages.put(("done", {"outputs": jobs.collect_outputs(output)}))
            return messages, SimpleNamespace(pid=1, join=lambda _: None, is_alive=lambda: False)

        monkeypatch.setattr(store, "_start_child", finish)
        first = jobs.new_job(source=tmp_path / "in" / "Client Call.M4A", filename="Client Call.M4A",
                             mode="transcribe", language="auto")
        second = jobs.new_job(source=tmp_path / "in" / "Client Call-2.M4A", filename="Client Call.M4A",
                              mode="transcribe", language="auto")
        for job in (first, second):
            store.submit(job)
        parent = tmp_path / "custom"
        third = jobs.new_job(source=tmp_path / "in" / "live.wav", filename="live.wav",
                             mode="transcribe", language="auto", title="Weekly Team Sync", origin="live")
        started = datetime(2026, 12, 3, 9, 5, 59).timestamp()
        fourth, fifth = (jobs.new_job(source=tmp_path / "in" / "live.wav", filename="live.wav", mode="transcribe",
                                      language="auto", origin="live", recorded_at=started) for _ in range(2))
        for job in (third, fourth, fifth):
            store.submit(job)
        deadline = time.monotonic() + 5
        while any(job.status != "done" for job in (first, second, third, fourth, fifth)) and time.monotonic() < deadline:
            time.sleep(.01)

        assert Path(third.out_dir) == parent / "Weekly Team Sync"
        assert fourth.title == fifth.title == "Recording 3 Dec 2026, 09:05"
        assert Path(fourth.out_dir) == parent / "Recording 3 Dec 2026, 09.05"      # Finder allows no colon
        assert Path(fifth.out_dir) == parent / "Recording 3 Dec 2026, 09.05 (2)"
        assert Path(first.out_dir).parent == tmp_path / "out"
        assert Path(first.out_dir).name == "Client Call"
        assert Path(second.out_dir).name == "Client Call (2)"
        assert store.rename_recording_title(second.id, "  Q4-Review / Notes  ")
        renamed = Path(store.get(second.id).out_dir)
        assert renamed.parent == tmp_path / "out"
        assert renamed.name == "Q4-Review Notes"
        assert (renamed / "original.txt").read_text() == "Client Call.M4A"
        assert (Path(first.out_dir) / "original.txt").is_file()
        assert self.store(tmp_path).get(second.id).out_dir == str(renamed)

    def finished_job(self, store, folder, title="Talk"):
        job = jobs.new_job(source=folder.parents[1] / "in" / "talk.wav", filename="talk.wav", mode="transcribe",
                           language="auto", title=title)
        folder.mkdir(parents=True)
        for name in ("talk.txt", "talk.json", "talk.speakers.original.json", "talk.rttm", "notes.json"):
            (folder / name).write_text(name)
        job.status, job.out_dir = "done", str(folder)
        store.submit(job)
        return job

    @pytest.mark.parametrize(("title", "folder"), [
        ("Recording 27 Dec 2026, 13:31", "Recording 27 Dec 2026, 13.31"),   # Finder allows no colon
        ("Budget: Q4 / plan?", "Budget Q4 plan"),
        ("  Köln_2  ", "Köln_2"),
        ("../.hidden", "hidden"),
        ("???", "Transcription"),
        ("ü" * 120, "ü" * 90),
    ])
    def test_a_folder_is_called_like_its_recording(self, tmp_path, title, folder):
        store = self.store(tmp_path)
        job = self.finished_job(store, tmp_path / "out" / "talk")
        assert store.rename_recording_title(job.id, title)
        assert [path.name for path in (tmp_path / "out").iterdir()] == [folder]

    def test_other_capital_letters_alone_keep_the_folder(self, tmp_path):
        """For a Mac disk both names are the same folder, so a new one would become "Weekly Sync (2)"."""
        store = self.store(tmp_path)
        job = self.finished_job(store, tmp_path / "out" / "weekly sync", "weekly sync")
        assert store.rename_recording_title(job.id, "Weekly Sync")
        assert job.title == "Weekly Sync"
        assert [path.name for path in (tmp_path / "out").iterdir()] == ["weekly sync"]

    @pytest.mark.skipif(not hasattr(os, "chflags"), reason="only macOS can hide a file from Finder")
    def test_the_next_start_hides_the_files_for_programs_in_older_folders(self, tmp_path):
        folder = tmp_path / "out" / "talk"
        self.finished_job(self.store(tmp_path), folder)
        assert "talk.json" in shown_in_finder(folder)

        self.store(tmp_path)
        deadline = time.monotonic() + 5
        while len(shown_in_finder(folder)) > 2 and time.monotonic() < deadline:
            time.sleep(.01)

        assert shown_in_finder(folder) == ["notes.json", "talk.txt"]   # notes.json is not from Parello
        assert (folder / "talk.json").read_text() == "talk.json"

    def test_completed_folder_rename_restores_old_path_when_final_state_write_fails(self, tmp_path, monkeypatch):
        store = self.store(tmp_path)
        source = tmp_path / "in" / "meeting.wav"
        job = jobs.new_job(source=source, filename=source.name, mode="transcribe", language="auto")
        folder = tmp_path / "out" / "meeting"
        folder.mkdir(parents=True)
        (folder / "meeting.txt").write_text("The original transcript.")
        job.status = "done"
        job.out_dir = str(folder)
        store.submit(job)
        write_state = store._write_state

        def fail_final_write(payload):
            if not payload[0].get("pending_folder_move"):
                raise OSError("disk is full")
            write_state(payload)

        monkeypatch.setattr(store, "_write_state", fail_final_write)
        assert not store.rename_recording_title(job.id, "New title")
        assert (folder / "meeting.txt").read_text() == "The original transcript."
        assert job.out_dir == str(folder) and job.title is None
        assert self.store(tmp_path).get(job.id).out_dir == str(folder)

    def test_delete_removes_files_only_inside_its_own_roots(self, tmp_path):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        outside = tmp_path / "precious.wav"; outside.write_bytes(b"x")
        store = self.store(tmp_path)

        job = jobs.new_job(source=outside, filename="precious.wav", mode="both", language="auto")
        job.status = "done"
        job.out_dir = str(tmp_path / "elsewhere")
        (tmp_path / "elsewhere").mkdir()
        store.submit(job)
        # Stop the worker from actually running it.
        job.status = "done"

        store.delete(job.id, remove_files=True)
        assert outside.exists(), "a source outside input_root must never be deleted"
        assert (tmp_path / "elsewhere").exists(), "an out_dir outside output_root must survive"

    def test_only_one_concurrent_retry_is_admitted_for_a_recording(self, tmp_path):
        class IdleStore(jobs.JobStore):
            def __init__(self, **kwargs):
                self.idle = threading.Event()
                super().__init__(**kwargs)

            def _run_forever(self):
                self.idle.wait()

        store = IdleStore(output_root=tmp_path / "out", input_root=tmp_path / "in",
                          state_file=tmp_path / "state.json")
        original = jobs.new_job(source=tmp_path / "in" / "meeting.wav",
                                filename="meeting.wav", mode="transcribe", language="en")
        original.status = "error"
        with store._lock:
            store._jobs[original.id] = original
            store._order.append(original.id)
        retries = [jobs.new_job(
            source=original.source, filename=original.filename, mode=original.mode,
            language=original.language, retry_of=original.id,
        ) for _ in range(4)]
        barrier = threading.Barrier(len(retries))

        def submit(retry):
            barrier.wait()
            return store.submit_retry(retry)

        try:
            with ThreadPoolExecutor(max_workers=len(retries)) as pool:
                admitted = list(pool.map(submit, retries))
            assert admitted.count(True) == 1
            assert sum(job.retry_of == original.id for job in store.list()) == 1
        finally:
            store.idle.set()

    def test_history_survives_a_restart_and_marks_interrupted_jobs(self, tmp_path):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        store = self.store(tmp_path)
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav",
                           mode="transcribe", language="auto")
        store.submit(job)
        job.status = "running"
        store.save()

        revived = self.store(tmp_path)
        found = revived.get(job.id)
        assert found is not None
        assert found.status == "error" and found.stage == "interrupted"

    def test_unreadable_history_is_ignored_not_fatal(self, tmp_path):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        (tmp_path / "state.json").write_text("{ not json")
        assert self.store(tmp_path).list() == []

    def test_concurrent_saves_never_corrupt_the_history(self, tmp_path):
        """The worker thread and the request threads both save. They used to
        share one scratch file, so removing a job while another finished could
        interleave two writes into a `state.json` that no longer parsed --
        and an unparseable history is a discarded history."""
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        store = self.store(tmp_path)
        state = tmp_path / "state.json"

        for i in range(40):
            job = jobs.new_job(source=tmp_path / "in" / f"a{i}.wav", filename=f"a{i}.wav",
                               mode="both", language="auto")
            job.status = "done"
            job.log = [f"line {n} of job {i} " + "x" * 80 for n in range(40)]
            with store._lock:
                store._jobs[job.id] = job
                store._order.append(job.id)

        bad = []

        def churn():
            """A request thread: the payload size swings as jobs come and go."""
            for _ in range(60):
                with store._lock:
                    dropped = store._order[:30]
                    store._order = store._order[30:]
                store.save()
                with store._lock:
                    store._order = dropped + store._order
                store.save()

        def read_back():
            for _ in range(400):
                try:
                    text = state.read_text(encoding="utf-8")
                except OSError:
                    continue
                if not text.strip():
                    continue
                try:
                    json.loads(text)
                except json.JSONDecodeError as exc:
                    bad.append(str(exc))
                    return

        threads = [threading.Thread(target=churn), threading.Thread(target=churn),
                   threading.Thread(target=read_back)]
        for t in threads: t.start()
        for t in threads: t.join()

        assert not bad, f"state.json did not parse: {bad[0]}"
        assert json.loads(state.read_text(encoding="utf-8"))     # and still valid at rest
        assert not list(tmp_path.glob("*.tmp")), "a scratch file was left behind"

    def test_model_provenance_survives_a_restart(self, tmp_path):
        """Persistence only -- populated by hand, like the `finished` fixture
        in test_api.py, rather than through submit()/the real worker: the
        source file does not exist, so a real run would fail (and save())
        almost immediately, racing this test's own save() call over the same
        file with no lock between the two JobStore instances."""
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        store = self.store(tmp_path)
        job = jobs.new_job(source=tmp_path / "in" / "live-a.wav", filename="live-a.wav",
                           mode="both", language="auto", origin="live",
                           asr_backend="mlx", asr_model="whisper-large-v3-turbo",
                           diarization_model="pyannote/speaker-diarization-community-1",
                           live_backend="parakeet", live_model="parakeet-tdt-0.6b-v3",
                           capture={"source": "mic"}, recorded_at=1_700_000_000.0)
        with store._lock:
            store._jobs[job.id] = job
            store._order.insert(0, job.id)
        store.save()

        revived = self.store(tmp_path)
        found = revived.get(job.id)
        assert found.origin == "live"
        assert found.asr_backend == "mlx" and found.live_backend == "parakeet"
        assert found.capture == {"source": "mic"}
        assert found.recorded_at == 1_700_000_000.0

    def test_live_recording_title_survives_restart_without_renaming_audio(self, tmp_path):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        source = tmp_path / "in" / "2026-11-17T09-30-00.wav"
        source.write_bytes(b"disposable audio")
        store = self.store(tmp_path)
        live = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                            language="en", origin="live", title="Original title")
        live.status = "done"
        retry = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                             language="en", origin="live", title="Original title",
                             retry_of=live.id)
        retry.status = "done"
        with store._lock:
            store._jobs[live.id] = live
            store._jobs[retry.id] = retry
            store._order.extend((live.id, retry.id))
        store.save()

        assert store.rename_recording_title(retry.id, "Planning sync")
        revived = self.store(tmp_path)

        assert revived.get(live.id).title == "Planning sync"
        assert revived.get(retry.id).title == "Planning sync"
        assert live.filename == source.name and retry.filename == source.name
        assert source.read_bytes() == b"disposable audio"

    def test_live_recording_title_rolls_back_when_persistence_fails(self, tmp_path, monkeypatch):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        store = self.store(tmp_path)
        live = jobs.new_job(source=tmp_path / "in" / "meeting.wav", filename="meeting.wav",
                            mode="transcribe", language="en", origin="live",
                            title="Original title")
        with store._lock:
            store._jobs[live.id] = live
            store._order.append(live.id)

        def fail_write(_payload):
            raise OSError("disk is full")

        monkeypatch.setattr(store, "_write_state", fail_write)
        assert store.rename_recording_title(live.id, "New title") is False
        assert live.title == "Original title"

    def test_live_recording_rename_updates_retry_that_joins_during_write(self, tmp_path, monkeypatch):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        store = self.store(tmp_path)
        source = tmp_path / "in" / "meeting.wav"
        parent = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                              language="en", origin="live", title="Parent title")
        selected = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                                language="en", origin="live", title="Legacy version title",
                                retry_of=parent.id)
        parent.status = selected.status = "done"
        with store._lock:
            store._jobs[parent.id] = parent
            store._jobs[selected.id] = selected
            store._order.extend((parent.id, selected.id))
        store.save()

        write_started = threading.Event()
        release_write = threading.Event()
        write_state = store._write_state

        def gated_write(payload):
            write_started.set()
            assert release_write.wait(timeout=5)
            write_state(payload)

        monkeypatch.setattr(store, "_write_state", gated_write)
        arriving_retry = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                                      language="en", origin="live", retry_of=parent.id)
        with ThreadPoolExecutor(max_workers=2) as pool:
            rename = pool.submit(store.rename_recording_title, selected.id, "New title")
            assert write_started.wait(timeout=2)
            assert store.get(parent.id).title == "Parent title"
            assert store.get(selected.id).title == "Legacy version title"

            retry = pool.submit(store.submit_retry, arriving_retry)
            deadline = time.monotonic() + 2
            while store.get(arriving_retry.id) is None and time.monotonic() < deadline:
                threading.Event().wait(0.01)
            assert store.get(arriving_retry.id) is arriving_retry
            assert arriving_retry.title == "Parent title"

            release_write.set()
            assert rename.result(timeout=2) is True
            assert retry.result(timeout=2) is True

        assert parent.title == "New title"
        assert selected.title == "New title"
        assert arriving_retry.title == "New title"
        revived = self.store(tmp_path)
        assert [revived.get(job.id).title for job in (parent, selected, arriving_retry)] == [
            "New title", "New title", "New title",
        ]

    def test_retry_configuration_and_draft_path_survive_a_restart(self, tmp_path):
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        draft = tmp_path / "in" / "meeting.live.json"
        draft.write_text('{"segments": []}', encoding="utf-8")
        store = self.store(tmp_path)
        job = jobs.new_job(
            source=tmp_path / "in" / "meeting.wav", filename="meeting.wav",
            mode="both", language="de", num_speakers=2,
            speaker_names=["Anna", "Ben"], initial_prompt="Project Atlas",
            origin="live", live_transcript_path=str(draft),
        )
        job.retry_of = "previous-job"
        with store._lock:
            store._jobs[job.id] = job
            store._order.insert(0, job.id)
        store.save()

        revived = self.store(tmp_path).get(job.id)

        assert revived.retry_of == "previous-job"
        assert revived.speaker_names == ["Anna", "Ben"]
        assert revived.initial_prompt == "Project Atlas"
        assert revived.live_transcript_path == str(draft)


class TestCancellation:
    """The message loop must notice a cancel even while the child is talking."""

    def store_over(self, tmp_path, target, args=(), *, pass_output_dir=False):
        """A store whose worker runs `target` in a real subprocess instead of a model."""
        import multiprocessing as mp

        (tmp_path / "in").mkdir(exist_ok=True); (tmp_path / "out").mkdir(exist_ok=True)

        class Store(jobs.JobStore):
            def _start_child(self, job, inference_lease=None):
                ctx = mp.get_context("spawn")
                q = ctx.Queue()
                child_args = (*args, job.out_dir) if pass_output_dir else args
                proc = ctx.Process(target=target, args=(q, *child_args), daemon=True)
                proc.start()
                return q, proc

        return Store(output_root=tmp_path / "out", input_root=tmp_path / "in",
                     state_file=tmp_path / "state.json")

    def test_a_chatty_child_is_still_cancelled(self, tmp_path):
        """Cancellation used to be checked only when the queue went idle, so a
        child that logs without pausing could not be cancelled at all."""
        import helpers

        marker = tmp_path / "started"
        store = self.store_over(tmp_path, helpers.chatty, (marker,))
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav",
                           mode="transcribe", language="auto")
        store.submit(job)

        deadline = time.time() + 60
        while not marker.exists() and time.time() < deadline:
            time.sleep(0.05)
        assert marker.exists(), "worker never started"

        assert store.cancel(job.id) is True
        while job.status == "running" and time.time() < deadline:
            time.sleep(0.05)
        assert job.status == "cancelled", f"still {job.status} after cancelling"

    def test_a_crashed_worker_fails_the_job_and_keeps_the_queue_alive(self, tmp_path):
        import helpers

        store = self.store_over(tmp_path, helpers.crash_hard)
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav",
                           mode="transcribe", language="auto")
        store.submit(job)

        deadline = time.time() + 60
        while job.status in ("queued", "running") and time.time() < deadline:
            time.sleep(0.05)
        assert job.status == "error"
        assert "stopped unexpectedly" in (job.error or "")
        assert store._worker.is_alive(), "the worker thread must survive a crashed job"

    def test_a_folder_that_parello_may_not_use_is_named_with_the_way_out(self, tmp_path):
        """macOS asks about the Documents folder at the first transcription; "Don't Allow" must not end in an error code."""
        locked = tmp_path / "Documents"
        locked.mkdir(mode=0o555)
        store = jobs.JobStore(output_root=tmp_path / "out", input_root=tmp_path / "in", output_parent=lambda: locked / "Parello")
        job = store.submit(jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav", mode="transcribe", language="auto"))
        deadline = time.time() + 20
        while job.status in ("queued", "running") and time.time() < deadline:
            time.sleep(0.02)
        assert job.status == "error"
        assert job.error.startswith(f"Parello can’t save in {(locked / 'Parello').resolve()}. Allow it in System Settings"), job.error
        assert "Errno" not in job.error

    def test_speaker_worker_crash_keeps_completed_transcription(self, tmp_path):
        import helpers

        store = self.store_over(tmp_path, helpers.crash_after_transcription, pass_output_dir=True)
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav", mode="both", language="en")
        store.submit(job)
        deadline = time.monotonic() + 10
        while job.status in ("queued", "running") and time.monotonic() < deadline:
            time.sleep(0.05)

        assert job.status == "done"
        assert job.speaker_labels_failed
        assert job.outputs == [{"name": "a.txt", "size": 20}]

    def test_a_models_message_updates_the_job_before_it_finishes(self, tmp_path):
        """The child announces the resolved backend/model as soon as it knows,
        so a queued row's guess becomes the truth without waiting on the run."""
        import helpers

        store = self.store_over(tmp_path, helpers.models_then_done)
        job = jobs.new_job(source=tmp_path / "in" / "a.wav", filename="a.wav",
                           mode="transcribe", language="auto")
        store.submit(job)

        deadline = time.time() + 60
        while job.status == "queued" and time.time() < deadline:
            time.sleep(0.05)
        while job.status == "running" and time.time() < deadline:
            time.sleep(0.05)

        assert job.status == "done"
        assert job.asr_backend == "parakeet"
        assert job.asr_model == "mlx-community/parakeet-tdt-0.6b-v3"

    def test_a_cancelled_run_does_not_publish_partial_outputs(self, tmp_path):
        """Half-written files from a killed run must not be offered as results."""
        (tmp_path / "in").mkdir(); (tmp_path / "out").mkdir()
        out = tmp_path / "out" / "meeting_run"; out.mkdir()
        (out / "meeting.txt").write_text("truncated half a transcript")

        job = jobs.new_job(source=tmp_path / "in" / "meeting.wav", filename="meeting.wav",
                           mode="transcribe", language="auto")
        job.status, job.stage = "cancelled", "cancelled"
        job.out_dir = str(out)
        assert job.outputs == []
        assert job.to_dict()["outputs"] == []


class TestTranscriptLanguage:
    DE = "ich glaube wir sollten das heute noch mit dem Team besprechen und dann ist es nicht mehr so schwer " * 2
    EN = "I think we should talk about this with the team today and then it is not that hard to do " * 2

    def test_detects_de_en_mixed_and_unclear(self):
        from parello.core.language import transcript_language as lang
        assert lang(self.DE) == "de"
        assert lang(self.EN) == "en"
        assert lang(self.DE + self.EN) == "de+en"
        assert lang("ich glaube wir sollten das machen") is None   # too short
        assert lang("le chat est sur la table et nous allons manger demain matin chez des amis " * 2) is None

    def _done_job(self, tmp_path, text):
        out = tmp_path / "run"; out.mkdir()
        (out / "a.txt").write_text(text, encoding="utf-8")
        job = jobs.new_job(source=tmp_path / "a.wav", filename="a.wav", mode="transcribe", language="auto")
        job.status, job.out_dir = "done", str(out)
        job.outputs = worker.collect_outputs(out)
        return job

    def test_backfills_a_finished_job_on_load_and_persists_it(self, tmp_path):
        job = self._done_job(tmp_path, self.DE)
        state = tmp_path / "state.json"
        state.write_text(json.dumps([job.persistable()]), encoding="utf-8")
        mk = lambda: jobs.JobStore(output_root=tmp_path / "out", input_root=tmp_path / "in", state_file=state)
        store = mk()
        assert store.get(job.id).transcript_language == "de"
        store.save()
        assert json.loads(state.read_text())[0]["transcript_language"] == "de"

    def test_paths_from_a_moved_data_folder_are_rebased_on_load(self, tmp_path):
        """Files moved, stored paths still name the old folder."""
        job = self._done_job(tmp_path, self.DE)
        out = Path(job.out_dir)
        (tmp_path / "in").mkdir(exist_ok=True)
        (tmp_path / "in" / "meeting.wav").write_bytes(b"x")
        entry = job.persistable()
        entry["out_dir"] = str(tmp_path / "OldFolder" / "Transcripts" / out.name)
        entry["source"] = str(tmp_path / "OldFolder" / "Input" / "meeting.wav")
        state = tmp_path / "state.json"
        state.write_text(json.dumps([entry]), encoding="utf-8")
        store = jobs.JobStore(output_root=out.parent, input_root=tmp_path / "in", state_file=state)
        loaded = store.get(job.id)
        assert loaded.out_dir == str(out)
        assert loaded.source == str(tmp_path / "in" / "meeting.wav")
        assert loaded.transcript_language == "de"

    def test_older_live_recordings_get_a_name_and_keep_their_files(self, tmp_path):
        started = datetime(2026, 12, 3, 9, 5, 59)
        as_text = started.astimezone(timezone.utc).isoformat(timespec="milliseconds")   # recovered ones, up to 0.1.2
        live = {**self._done_job(tmp_path, self.DE).persistable(), "origin": "live", "recorded_at": started.timestamp()}
        entries = [{**live, "id": str(n), **changes} for n, changes in enumerate([
            {},
            {"title": "Weekly Team Sync"},
            {"recorded_at": as_text},
            {"recorded_at": None, "created_at": started.timestamp()},
            {"recorded_at": "broken", "created_at": started.timestamp()},
            {"recorded_at": None, "origin": "upload"},
        ])]
        state = tmp_path / "state.json"
        state.write_text(json.dumps(entries), encoding="utf-8")
        store = jobs.JobStore(output_root=tmp_path / "out", input_root=tmp_path / "in", state_file=state)
        loaded = [store.get(e["id"]) for e in entries]
        named = "Recording 3 Dec 2026, 09:05"
        assert [job.title for job in loaded] == [named, "Weekly Team Sync", named, named, named, None]
        assert {(job.source, job.out_dir) for job in loaded} == {(live["source"], live["out_dir"])}
        assert loaded[2].recorded_at == started.timestamp()

    def test_missing_transcript_leaves_none(self, tmp_path):
        job = self._done_job(tmp_path, self.DE)
        (Path(job.out_dir) / "a.txt").unlink()
        state = tmp_path / "state.json"
        state.write_text(json.dumps([job.persistable()]), encoding="utf-8")
        store = jobs.JobStore(output_root=tmp_path / "out", input_root=tmp_path / "in", state_file=state)
        assert store.get(job.id).transcript_language is None
