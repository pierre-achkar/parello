"""HTTP surface: validation, isolation, and the result endpoints.

No model ever runs here -- the queue's worker is stopped and jobs are populated
by hand, so these stay fast and deterministic.
"""

import asyncio
import errno
import json
import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import numpy as np
import pytest

from pathlib import Path
from fastapi.testclient import TestClient

from parello import jobs
from parello.api import create_app
from parello.api.routes.live import _estimate_live_lag, _live_segment_delta


@pytest.fixture
def client(tmp_path, monkeypatch):
    from parello.core import inference

    monkeypatch.setattr(inference, "default_lock_path", lambda: tmp_path / "inference.lock")
    app = create_app(input_dir=tmp_path / "in", output_dir=tmp_path / "out",
                     state_file=tmp_path / "state.json")
    # Loopback, because the server only answers to hosts it was bound to.
    with TestClient(app, base_url="http://127.0.0.1") as c:
        # The stores now live on one context object; see parello.api.context.
        c.app_state = app.state.ctx
        yield c


class TestHostPinning:
    """A page on any site can point its own domain at 127.0.0.1 and then talk to
    this server as a same-origin peer. The Host header is what gives it away."""

    def test_a_foreign_host_header_is_refused(self, client):
        r = client.get("/api/jobs", headers={"host": "evil.example.com"})
        assert r.status_code == 400

    def test_loopback_with_a_port_is_accepted(self, client):
        assert client.get("/api/jobs", headers={"host": "localhost:8420"}).status_code == 200


@pytest.fixture
def finished(client, tmp_path):
    """A completed 'both' job with real output files on disk."""
    store = client.app_state.store
    source = tmp_path / "in" / "meeting.wav"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"x")

    out = tmp_path / "out" / "meeting_run"
    out.mkdir(parents=True)
    (out / "meeting.diarized.json").write_text(json.dumps({
        "language": "en",
        "utterances": [
            {"start": 0.0, "end": 2.0, "speaker": "Speaker 1", "text": "hello"},
            {"start": 2.5, "end": 4.0, "speaker": "Speaker 2", "text": "hi"},
        ]}), encoding="utf-8")
    (out / "meeting.speakers.json").write_text(json.dumps({
        "audio": str(source), "speakers": ["Speaker 1", "Speaker 2"],
        "turns": [{"start": 0.0, "end": 2.0, "speaker": "Speaker 1"},
                  {"start": 2.5, "end": 4.0, "speaker": "Speaker 2"}]}), encoding="utf-8")
    (out / "meeting.diarized.txt").write_text("Speaker 1: hello\n\nSpeaker 2: hi\n", encoding="utf-8")

    job = jobs.new_job(source=source, filename="meeting.wav", mode="both", language="en")
    job.status, job.stage = "done", "done"
    job.out_dir = str(out)
    job.outputs = jobs.collect_outputs(out)
    job.speakers = ["Speaker 1", "Speaker 2"]
    with store._lock:
        store._jobs[job.id] = job
        store._order.insert(0, job.id)
    return job


class TestBasics:
    def test_index_is_served(self, client):
        r = client.get("/")
        assert r.status_code == 200 and "<title>Parello</title>" in r.text

    def test_capabilities_reports_what_is_installed(self, client):
        c = client.get("/api/capabilities").json()
        assert "asr_backend" in c and "diarization_available" in c
        assert isinstance(c["languages"], list) and len(c["languages"]) > 10
        assert ".wav" in c["audio_extensions"]
        assert {profile["backend"] for profile in c["dictation_stt"]["profiles"]} == {"parakeet"}

    def test_unknown_job_is_404(self, client):
        assert client.get("/api/jobs/nope").status_code == 404


class TestUploadValidation:
    def post(self, client, name, content=b"x", **form):
        form.setdefault("mode", "transcribe")
        return client.post("/api/jobs", files={"file": (name, content)}, data=form)

    def test_rejects_unsupported_extension(self, client):
        r = self.post(client, "notes.txt")
        assert r.status_code == 400 and "not a supported audio file" in r.json()["detail"]

    def test_rejects_a_file_ffmpeg_cannot_open(self, client):
        r = self.post(client, "fake.wav", b"definitely not audio")
        assert r.status_code == 400 and r.json()["detail"].startswith("Parello found no audio in this file.")

    def test_missing_ffprobe_reports_setup_failure(self, client, monkeypatch, tmp_path):
        monkeypatch.setattr("parello.api.routes.jobs.audio._find_binary", lambda _name: None)
        response = self.post(client, "recording.m4a", b"audio")
        assert response.status_code == 503
        assert "audio tools are missing" in response.json()["detail"]
        assert list((tmp_path / "in").glob("*.m4a")) == []

    def test_a_rejected_upload_leaves_no_file_behind(self, client, tmp_path):
        self.post(client, "fake.wav", b"nope")
        assert list((tmp_path / "in").glob("*.wav")) == []

    def test_rejects_unknown_mode(self, client):
        r = self.post(client, "a.wav", mode="bogus")
        assert r.status_code == 400 and "mode must be one of" in r.json()["detail"]

    def test_rejects_invalid_speaker_count_before_checking_diarization_credentials(
        self, client, monkeypatch
    ):
        from parello.api.routes import jobs as jobs_route

        def credentials_must_not_be_checked(*_args, **_kwargs):
            raise RuntimeError("credentials should not be checked yet")

        monkeypatch.setattr(jobs_route.diarization, "resolve_token", credentials_must_not_be_checked)
        r = self.post(client, "a.wav", mode="both", num_speakers="lots")
        assert r.status_code == 400 and "whole number" in r.json()["detail"]

    def test_rejects_non_numeric_speaker_count(self, client):
        r = self.post(client, "a.wav", mode="both", num_speakers="lots")
        assert r.status_code == 400 and "whole number" in r.json()["detail"]

    def test_rejects_out_of_range_speaker_count(self, client):
        r = self.post(client, "a.wav", mode="both", num_speakers="99")
        assert r.status_code == 400 and "between 1 and 50" in r.json()["detail"]

    def test_rejects_exact_count_combined_with_a_range(self, client):
        r = self.post(client, "a.wav", mode="both", num_speakers="2", min_speakers="3")
        assert r.status_code == 400 and "not both" in r.json()["detail"]

    def test_rejects_inverted_range(self, client):
        r = self.post(client, "a.wav", mode="both", min_speakers="5", max_speakers="2")
        assert r.status_code == 400 and "cannot exceed" in r.json()["detail"]

    def test_uses_a_real_tone_file_end_to_end_up_to_the_queue(self, client, tone_wav, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        client.app_state.store._queue.queue.clear()
        r = client.post("/api/jobs",
                        files={"file": ("tone.wav", tone_wav.read_bytes())},
                        data={"mode": "transcribe", "language": "en"})
        assert r.status_code == 201
        body = r.json()
        assert body["duration"] == pytest.approx(2.0, abs=0.1)
        assert body["status"] in ("queued", "running")

    def test_transcription_only_upload_does_not_need_speaker_credentials(
        self, client, tone_wav, monkeypatch, has_ffmpeg
    ):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        from parello.api.routes import jobs as jobs_route

        def credentials_must_not_be_checked(*_args, **_kwargs):
            raise AssertionError("transcription-only uploads must not require speaker credentials")

        monkeypatch.setattr(jobs_route.diarization, "resolve_token", credentials_must_not_be_checked)
        submitted = []
        monkeypatch.setattr(client.app_state.store, "submit", lambda job: submitted.append(job) or job)
        response = client.post(
            "/api/jobs",
            files={"file": ("tone.wav", tone_wav.read_bytes())},
            data={"mode": "transcribe"},
        )

        assert response.status_code == 201
        assert response.json()["mode"] == "transcribe"
        assert submitted[0].mode == "transcribe"


class TestBriefInference:
    def test_transcript_fingerprint_is_canonical_and_covers_reader_evidence(self):
        from parello.api.routes.brief import _transcript_fingerprint

        script = {"kind": "diarized", "language": "de", "lines": [{
            "start": 3661.25, "end": 3662.5, "speaker": "Jörg",
            "text": "Nicht 13, sondern 30 Grüße.", "live_segment_ids": ["live-7"],
        }]}
        reordered = {"lines": [dict(reversed(list(script["lines"][0].items())))],
                     "language": "de", "kind": "diarized"}

        expected = _transcript_fingerprint(script)
        assert _transcript_fingerprint(reordered) == expected
        for changed in (
            {**script, "lines": [{**script["lines"][0], "speaker": "Anna"}]},
            {**script, "lines": [{**script["lines"][0], "text": "Nicht 30, sondern 13 Grüße."}]},
            {**script, "lines": [{**script["lines"][0], "start": 3662.25}]},
            {**script, "lines": [{**script["lines"][0], "live_segment_ids": ["live-8"]}]},
        ):
            assert _transcript_fingerprint(changed) != expected

    def test_generated_brief_is_versioned_and_rename_marks_it_stale_without_regeneration(
        self, client, finished, monkeypatch
    ):
        from types import SimpleNamespace
        from importlib import import_module

        from parello.api.routes.brief import _transcript_fingerprint
        from parello.api.files import read_transcript
        brief_route = import_module("parello.api.routes.brief")
        original_read = brief_route.read_transcript
        transcript_reads = []

        def read_once(*args, **kwargs):
            result = original_read(*args, **kwargs)
            transcript_reads.append(result)
            return result

        monkeypatch.setattr(brief_route, "read_transcript", read_once)

        provider = SimpleNamespace(model="test-brief-model")
        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _settings: provider)
        generated_texts = []

        def generate(_provider, text, _context):
            generated_texts.append(text)
            return {
                "schema": "brief/v1", "generated_at": "2026-11-13T10:00:00",
                "meeting": {"title": "Meeting", "date": "2026-11-13", "time": "10:00",
                            "participants": [], "diarized": True, "location": None,
                            "purpose": None, "absent": []},
                "summary": [], "topics": [], "decisions": [], "actions": [], "risks": [],
                "next_steps": [], "next_meeting": {"date": None, "purpose": None,
                                                     "expected_inputs": []},
                "references": [],
            }

        monkeypatch.setattr("parello.api.routes.brief.generate", generate)
        script = read_transcript(Path(finished.out_dir), finished.stem)
        expected_fingerprint = _transcript_fingerprint(script)

        created = client.post(f"/api/jobs/{finished.id}/brief")

        assert created.status_code == 200, created.text
        assert created.json()["transcript_source"] == {
            "job_id": finished.id, "sha256": expected_fingerprint,
        }
        assert len(transcript_reads) == 1, "text and fingerprint must use the same transcript snapshot"
        assert "Speaker 1: hello" in generated_texts[0]
        artifact = Path(finished.out_dir) / "meeting.brief.json"
        artifact_before_get = artifact.read_bytes()
        current_before_rename = client.get(f"/api/jobs/{finished.id}/brief")
        assert current_before_rename.status_code == 200
        assert current_before_rename.json()["source_status"] == "current"

        renamed = client.post(f"/api/jobs/{finished.id}/speakers", json={
            "names": {"Speaker 1": "Anna"},
        })
        assert renamed.status_code == 200
        current = client.get(f"/api/jobs/{finished.id}/brief")

        assert current.status_code == 200
        assert current.json()["source_status"] == "stale"
        assert current.json()["transcript_source"]["job_id"] == finished.id
        assert len(generated_texts) == 1, "reading a stale brief must not trigger a provider call"
        assert artifact.read_bytes() == artifact_before_get, "GET adds status without rewriting the brief"

    @staticmethod
    def write_brief(job, **extra):
        tasks = [{"text": "Send", "owner": None, "due": None}, {"text": "Book", "owner": None, "due": None}]
        record = {"schema": "brief/sections-v1", "generated_at": "t1",
                  "sections": [{"title": "Tasks", "items": ["Send", "Book"], "tasks": tasks}], **extra}
        (Path(job.out_dir) / f"{job.stem}.brief.json").write_text(json.dumps(record))

    def test_a_ticked_task_is_saved_and_can_be_unticked(self, client, finished):
        self.write_brief(finished)
        url, body = f"/api/jobs/{finished.id}/brief/tasks", {"key": "0:1", "generated_at": "t1"}
        assert client.post(url, json={**body, "done": True}).json()["done"] == ["0:1"]
        assert client.get(f"/api/jobs/{finished.id}/brief").json()["done"] == ["0:1"]
        assert client.post(url, json={**body, "done": False}).json()["done"] == []
        assert client.post(url, json={**body, "key": "0:9", "done": True}).status_code == 404

    def test_protocol_actions_can_be_ticked(self, client, finished):
        self.write_brief(finished, schema="brief/v1", sections=None, actions=[{"action": "Send"}])
        reply = client.post(f"/api/jobs/{finished.id}/brief/tasks",
                            json={"key": "actions:0", "done": True, "generated_at": "t1"})
        assert reply.json()["done"] == ["actions:0"]

    def test_ticking_an_outdated_brief_is_refused(self, client, finished):
        self.write_brief(finished, generated_at="t2")
        reply = client.post(f"/api/jobs/{finished.id}/brief/tasks",
                            json={"key": "0:0", "done": True, "generated_at": "t1"})
        assert reply.status_code == 409
        assert "done" not in client.get(f"/api/jobs/{finished.id}/brief").json()

    def test_ticking_while_the_brief_is_being_written_is_refused(self, client, finished):
        self.write_brief(finished)
        finished.brief_generating = True
        reply = client.post(f"/api/jobs/{finished.id}/brief/tasks",
                            json={"key": "0:0", "done": True, "generated_at": "t1"})
        assert reply.status_code == 409

    def test_a_tick_that_cannot_be_saved_says_so_and_keeps_the_brief(self, client, finished, monkeypatch):
        self.write_brief(finished)
        path = Path(finished.out_dir) / f"{finished.stem}.brief.json"
        before = path.read_bytes()

        def full_disk(*args):
            raise OSError("No space left on device")

        monkeypatch.setattr("os.replace", full_disk)
        reply = client.post(f"/api/jobs/{finished.id}/brief/tasks",
                            json={"key": "0:0", "done": True, "generated_at": "t1"})
        assert reply.status_code == 500
        assert reply.json()["detail"] == "Could not save the tick. The brief is unchanged."
        assert path.read_bytes() == before
        assert not list(path.parent.glob("*.tmp"))

    def test_local_brief_generation_uses_the_shared_local_ai_model(self, client, finished, monkeypatch):
        from types import SimpleNamespace

        client.app_state.settings.set({"llm_local_model": "old:1b"})
        client.app_state.dictation_prefs.update({"local_model": "shared:8b"})
        built = []
        monkeypatch.setattr("parello.api.routes.brief.build_provider",
                            lambda opts: built.append(opts["llm_local_model"]) or SimpleNamespace(model="x"))
        monkeypatch.setattr("parello.api.routes.brief.generate", lambda *_a: (_ for _ in ()).throw(
            __import__("parello.llm", fromlist=["LLMError"]).LLMError("stop")))
        client.post(f"/api/jobs/{finished.id}/brief")
        assert built == ["shared:8b"]

    def test_brief_names_the_meeting_by_its_renamed_title(self, client, finished, monkeypatch):
        from types import SimpleNamespace

        titles = []
        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _opts: SimpleNamespace(model="x"))
        monkeypatch.setattr("parello.api.routes.brief.generate", lambda _p, _s, context, *_a, **_k: (
            titles.append(context.title), (_ for _ in ()).throw(
                __import__("parello.llm", fromlist=["LLMError"]).LLMError("stop")))[1])
        client.post(f"/api/jobs/{finished.id}/title", json={"title": "Q4 v1.2 planning"})
        client.post(f"/api/jobs/{finished.id}/brief")
        assert titles == ["Q4 v1.2 planning"]

    @pytest.mark.parametrize(("origin", "expected"), [
        ("live", ("2026-12-03", "09:05")),
        ("upload", ("", "")),   # nobody knows when an imported file was recorded
    ])
    def test_brief_tells_when_the_recording_started(self, client, finished, monkeypatch, origin, expected):
        from types import SimpleNamespace

        finished.origin = origin
        if origin == "live":
            finished.recorded_at = datetime(2026, 12, 3, 9, 5).timestamp()   # written up later, or transcribed again
        times = []
        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _opts: SimpleNamespace(model="x"))
        monkeypatch.setattr("parello.api.routes.brief.generate", lambda _p, _s, context, *_a, **_k: (
            times.append((context.date, context.time)), (_ for _ in ()).throw(
                __import__("parello.llm", fromlist=["LLMError"]).LLMError("stop")))[1])
        client.post(f"/api/jobs/{finished.id}/brief")
        assert times == [expected]

    def test_legacy_brief_source_is_unknown_and_artifact_is_not_rewritten(self, client, finished):
        path = Path(finished.out_dir) / "meeting.brief.json"
        path.write_text(json.dumps({"schema": "brief/v1", "summary": ["Older brief"]}), encoding="utf-8")
        before = path.read_bytes()

        response = client.get(f"/api/jobs/{finished.id}/brief")

        assert response.status_code == 200
        assert response.json()["source_status"] == "unknown"
        assert response.json()["summary"] == ["Older brief"]
        assert path.read_bytes() == before

    def test_failed_brief_regeneration_preserves_both_saved_artifacts(self, client, finished, monkeypatch):
        from types import SimpleNamespace

        from parello.llm import LLMError

        folder = Path(finished.out_dir)
        previous = {
            "meeting.brief.md": b"# Previously saved brief",
            "meeting.brief.json": b'{"summary": ["Previously saved brief"]}',
        }
        for name, content in previous.items():
            (folder / name).write_bytes(content)

        def fail(*_args):
            raise LLMError("Provider unavailable")

        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _opts: SimpleNamespace(model="test"))
        monkeypatch.setattr("parello.api.routes.brief.generate", fail)
        assert client.post(f"/api/jobs/{finished.id}/brief").status_code == 502
        assert {name: (folder / name).read_bytes() for name in previous} == previous

    def test_failed_write_keeps_the_previous_brief_pair(self, client, finished, monkeypatch):
        from types import SimpleNamespace

        from parello.llm.base import LLMResponse

        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _o: SimpleNamespace(
            model="m", complete=lambda *_a, **_k: LLMResponse(content="{}")))
        folder = Path(finished.out_dir)
        previous = {"meeting.brief.md": b"# Previous", "meeting.brief.json": b'{"summary": ["Previous"]}'}
        for name, content in previous.items():
            (folder / name).write_bytes(content)
        real, calls = os.replace, []

        def flaky(src, dst):
            calls.append(dst)
            if len(calls) == 2:
                raise OSError("disk full")
            return real(src, dst)

        monkeypatch.setattr("parello.api.routes.brief.os.replace", flaky)
        r = client.post(f"/api/jobs/{finished.id}/brief", json={"template": "stand-up"})
        assert r.status_code == 500 and "unchanged" in r.json()["detail"]
        assert {name: (folder / name).read_bytes() for name in previous} == previous
        assert not list(folder.glob("*.tmp"))

    def test_local_brief_is_refused_while_another_task_owns_inference(
        self, client, finished, monkeypatch
    ):
        from parello.core.inference import InferenceCoordinator
        from parello.llm.base import LLMError

        calls = []

        def unexpected_generation(*_args, **_kwargs):
            calls.append("generate")
            raise LLMError("local brief generation was reached")

        monkeypatch.setattr("parello.api.routes.brief.generate", unexpected_generation)
        lease = InferenceCoordinator().try_acquire("dictation")
        try:
            response = client.post(f"/api/jobs/{finished.id}/brief")
        finally:
            lease.release()

        assert response.status_code == 409
        assert "dictation" in response.json()["detail"]
        assert calls == []
        assert finished.brief_generating is False

class TestFileIsolation:
    def test_folder_location_follows_title_changes_and_keeps_exports(self, client, finished):
        location = f"/api/jobs/{finished.id}/folder-location"
        original = Path(client.get(location).json()["path"])
        response = client.post(f"/api/jobs/{finished.id}/title", json={"title": "Weekly Team Sync"})
        assert response.status_code == 200
        assert client.get(location).json() == {"path": str(original.with_name("Weekly Team Sync"))}
        assert not original.exists()
        transcript = client.get(f"/api/jobs/{finished.id}/files/meeting.diarized.txt")
        assert transcript.status_code == 200 and b"Speaker 1: hello" in transcript.content

    @pytest.mark.skipif(not hasattr(os, "chflags"), reason="only macOS can hide a file from Finder")
    def test_edited_results_stay_hidden_in_finder(self, client, finished, monkeypatch):
        """A saved edit replaces the file, and the new one must be hidden again."""
        from helpers import shown_in_finder

        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _opts: None)
        monkeypatch.setattr("parello.api.routes.brief.generate", lambda *_a: {
            "schema": "brief/sections-v1", "generated_at": "t1", "template": {"id": "tasks", "name": "Tasks"},
            "meeting": {"title": "Talk", "date": None, "time": None, "participants": [], "diarized": True},
            "sections": [{"title": "Tasks", "items": ["Send"],
                          "tasks": [{"text": "Send", "owner": None, "due": None}]}]})
        for action, body in (
            ("speakers", {"names": {"Speaker 1": "Anna"}}),
            ("brief", None),
            ("brief/tasks", {"key": "0:0", "done": True, "generated_at": "t1"}),
            ("speakers/reset", None),
        ):
            reply = client.post(f"/api/jobs/{finished.id}/{action}", json=body)
            assert reply.status_code == 200, (action, reply.text)
            shown = shown_in_finder(Path(finished.out_dir))
            assert not [name for name in shown if name.endswith((".json", ".rttm"))], action
        assert shown == ["meeting.brief.md", "meeting.diarized.srt", "meeting.diarized.txt"]

    def test_folder_location_does_not_follow_a_replaced_output_symlink(self, client, finished, tmp_path):
        directory = Path(finished.out_dir)
        directory.rename(tmp_path / "moved")
        directory.symlink_to(tmp_path / "moved", target_is_directory=True)
        assert client.get(f"/api/jobs/{finished.id}/folder-location").status_code == 404

    def test_file_location_returns_an_existing_job_output_path(self, client, finished):
        response = client.get(
            f"/api/jobs/{finished.id}/file-location",
            params={"name": "meeting.diarized.txt"},
        )

        assert response.status_code == 200, response.text
        assert response.json() == {
            "path": str((Path(finished.out_dir) / "meeting.diarized.txt").resolve())
        }

    def test_file_location_rejects_paths_outside_the_job_output(self, client, finished):
        response = client.get(
            f"/api/jobs/{finished.id}/file-location",
            params={"name": "../in/meeting.wav"},
        )

        assert response.status_code == 404

    def test_download_serves_an_output_file(self, client, finished):
        r = client.get(f"/api/jobs/{finished.id}/files/meeting.diarized.txt")
        assert r.status_code == 200 and b"Speaker 1: hello" in r.content

    def test_version_exports_keep_unicode_timestamps_and_job_provenance(self, client, finished):
        out = Path(finished.out_dir)
        finished.origin = "live"
        finished.retry_of = "previous-version"
        transcript = {
            "schema": "transcribe/v1",
            "audio": finished.source,
            "duration": 3662.5,
            "segments": [{
                "start": 3661.25, "end": 3662.5, "speaker": "Jörg",
                "text": "Nicht 13, sondern 30 Grüße.", "live_segment_ids": ["live-segment-7"],
            }],
        }
        (out / "meeting.json").write_text(json.dumps(transcript, ensure_ascii=False), encoding="utf-8")
        (out / "meeting.srt").write_text(
            "1\n01:01:01,250 --> 01:01:02,500\nJörg: Nicht 13, sondern 30 Grüße.\n", encoding="utf-8",
        )
        (out / "meeting.vtt").write_text(
            "WEBVTT\n\n01:01:01.250 --> 01:01:02.500\nNicht 13, sondern 30 Grüße.\n", encoding="utf-8",
        )
        (out / "meeting.meta.json").write_text(json.dumps({
            "schema": "meta/v1", "job_id": finished.id, "retry_of": finished.retry_of,
            "origin": finished.origin, "filename": finished.filename,
        }), encoding="utf-8")
        finished.outputs = jobs.collect_outputs(out)

        json_response = client.get(f"/api/jobs/{finished.id}/files/meeting.json")
        srt_response = client.get(f"/api/jobs/{finished.id}/files/meeting.srt")
        vtt_response = client.get(f"/api/jobs/{finished.id}/files/meeting.vtt")
        meta_response = client.get(f"/api/jobs/{finished.id}/files/meeting.meta.json")

        assert json_response.status_code == srt_response.status_code == 200
        assert vtt_response.status_code == meta_response.status_code == 200
        payload = json_response.json()
        assert payload["segments"][0]["live_segment_ids"] == ["live-segment-7"]
        assert payload["segments"][0]["start"] == 3661.25
        assert "Jörg: Nicht 13, sondern 30 Grüße." in srt_response.text
        assert "01:01:01,250 --> 01:01:02,500" in srt_response.text
        assert "01:01:01.250 --> 01:01:02.500" in vtt_response.text
        assert "Nicht 13, sondern 30 Grüße." in vtt_response.text
        assert meta_response.json() == {
            "schema": "meta/v1", "job_id": finished.id, "retry_of": "previous-version",
            "origin": "live", "filename": "meeting.wav",
        }

    def test_text_download_declares_utf8_and_keeps_attachment_disposition(self, client, finished):
        text = "Für den nächsten Tag — café"
        (Path(finished.out_dir) / "meeting.utf8.txt").write_text(text, encoding="utf-8")

        r = client.get(f"/api/jobs/{finished.id}/files/meeting.utf8.txt")

        assert r.status_code == 200
        assert r.headers["content-type"] == "text/plain; charset=utf-8"
        assert r.headers["content-disposition"].startswith("attachment;")
        assert r.content == text.encode("utf-8")

    @pytest.mark.parametrize("attack", [
        "../../../etc/passwd", "%2e%2e%2f%2e%2e%2fetc%2fpasswd", "/etc/passwd", "..%2Fsecret",
    ])
    def test_traversal_is_refused(self, client, finished, attack):
        assert client.get(f"/api/jobs/{finished.id}/files/{attack}").status_code in (404, 400)

    def test_text_endpoint_returns_the_whole_file(self, client, finished):
        r = client.get(f"/api/jobs/{finished.id}/text/meeting.diarized.txt")
        assert r.status_code == 200
        assert r.json()["text"] == "Speaker 1: hello\n\nSpeaker 2: hi\n"

    def test_audio_endpoint_serves_the_source(self, client, finished):
        assert client.get(f"/api/jobs/{finished.id}/audio").status_code == 200

    def test_audio_404s_once_the_source_is_gone(self, client, finished):
        Path(finished.source).unlink()
        assert client.get(f"/api/jobs/{finished.id}/audio").status_code == 404


class TestTranscript:
    def test_returns_speaker_labelled_lines(self, client, finished):
        body = client.get(f"/api/jobs/{finished.id}/transcript").json()
        assert body["kind"] == "diarized"
        assert body["speakers"] == ["Speaker 1", "Speaker 2"]
        assert [l["text"] for l in body["lines"]] == ["hello", "hi"]

    def test_returns_live_provenance_for_speaker_labelled_lines(self, client, finished):
        path = Path(finished.out_dir) / "meeting.diarized.json"
        payload = json.loads(path.read_text(encoding="utf-8"))
        payload["utterances"][0]["live_segment_ids"] = ["draft-1"]
        path.write_text(json.dumps(payload), encoding="utf-8")

        body = client.get(f"/api/jobs/{finished.id}/transcript").json()

        assert body["lines"][0]["live_segment_ids"] == ["draft-1"]

    def test_falls_back_to_plain_segments(self, client, finished):
        out = Path(finished.out_dir)
        (out / "meeting.diarized.json").unlink()
        (out / "meeting.speakers.json").unlink()
        (out / "meeting.json").write_text(json.dumps({
            "language": "en",
            "segments": [{"start": 0, "end": 1, "text": "just words"}]}), encoding="utf-8")
        body = client.get(f"/api/jobs/{finished.id}/transcript").json()
        assert body["kind"] == "plain" and body["speakers"] == []

    def test_no_results_is_not_an_error(self, client, finished):
        shutil.rmtree(finished.out_dir)
        assert client.get(f"/api/jobs/{finished.id}/transcript").json()["kind"] == "none"

    def test_live_job_serves_its_saved_draft_until_final_result_exists(self, client, tmp_path):
        source = tmp_path / "in" / "meeting.wav"
        source.write_bytes(b"audio")
        draft_path = tmp_path / "in" / "meeting.live.json"
        draft_path.write_text(json.dumps({
            "schema": "live/v1",
            "segments": [{"start": 0.0, "end": 1.5, "text": "live words"}],
        }), encoding="utf-8")
        job = jobs.new_job(
            source=source, filename=source.name, mode="transcribe", language="en",
            origin="live", live_transcript_path=str(draft_path),
        )
        job.status, job.stage = "running", "transcribing"
        job.out_dir = str(tmp_path / "out" / "meeting_run")
        Path(job.out_dir).mkdir(parents=True)
        (Path(job.out_dir) / "meeting.json").write_text(json.dumps({
            "segments": [{"start": 0.0, "end": 1.5, "text": "partial final"}],
        }), encoding="utf-8")
        with client.app_state.store._lock:
            client.app_state.store._jobs[job.id] = job
            client.app_state.store._order.insert(0, job.id)

        response = client.get(f"/api/jobs/{job.id}/transcript")

        assert response.status_code == 200
        assert response.json() == {
            "kind": "live", "lines": [{
                "start": 0.0, "end": 1.5, "speaker": None, "text": "live words",
            }], "speakers": [],
        }

    def test_live_job_prefers_final_result_but_keeps_draft_after_failure(self, client, tmp_path):
        source = tmp_path / "in" / "meeting.wav"
        source.write_bytes(b"audio")
        out = tmp_path / "out" / "meeting_run"
        out.mkdir(parents=True)
        (out / "meeting.live.json").write_text(json.dumps({
            "schema": "live/v1",
            "segments": [{"start": 0.0, "end": 1.5, "text": "live words"}],
        }), encoding="utf-8")
        job = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                           language="en", origin="live")
        job.status, job.stage = "done", "done"
        job.out_dir = str(out)
        (out / "meeting.json").write_text(json.dumps({
            "segments": [{"start": 0.0, "end": 1.8, "text": "final words"}],
        }), encoding="utf-8")
        with client.app_state.store._lock:
            client.app_state.store._jobs[job.id] = job
            client.app_state.store._order.insert(0, job.id)

        url = f"/api/jobs/{job.id}/transcript"
        assert client.get(url).json()["lines"][0]["text"] == "final words"

        (out / "meeting.json").unlink()
        job.status, job.stage = "error", "error"
        assert client.get(url).json()["lines"][0]["text"] == "live words"

    def test_completed_live_job_can_read_saved_draft_without_changing_default(self, client, tmp_path):
        source = tmp_path / "in" / "meeting.wav"
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_bytes(b"audio")
        out = tmp_path / "out" / "meeting_run"
        out.mkdir(parents=True)
        (out / "meeting.live.json").write_text(json.dumps({
            "schema": "live/v1",
            "segments": [{"start": 0.0, "end": 1.5, "text": "live words"}],
        }), encoding="utf-8")
        (out / "meeting.json").write_text(json.dumps({
            "segments": [{"start": 0.0, "end": 1.8, "text": "final words"}],
        }), encoding="utf-8")
        job = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                           language="en", origin="live")
        job.status, job.stage = "done", "done"
        job.out_dir = str(out)
        with client.app_state.store._lock:
            client.app_state.store._jobs[job.id] = job
            client.app_state.store._order.insert(0, job.id)

        url = f"/api/jobs/{job.id}/transcript"
        assert client.get(url).json()["lines"][0]["text"] == "final words"
        draft = client.get(url, params={"version": "draft"})
        assert draft.status_code == 200
        assert draft.json()["kind"] == "draft"
        assert draft.json()["lines"][0]["text"] == "live words"


class TestRename:
    def test_renames_and_rewrites_outputs(self, client, finished):
        r = client.post(f"/api/jobs/{finished.id}/speakers",
                        json={"names": {"Speaker 1": "Anna"}})
        assert r.status_code == 200 and r.json()["speakers"] == ["Anna", "Speaker 2"]
        text = (Path(finished.out_dir) / "meeting.diarized.txt").read_text()
        assert text.startswith("Anna: hello")

    def test_rejects_an_unknown_speaker(self, client, finished):
        r = client.post(f"/api/jobs/{finished.id}/speakers", json={"names": {"Ghost": "X"}})
        assert r.status_code == 400 and "not a speaker" in r.json()["detail"]

    def test_rejects_a_collision(self, client, finished):
        r = client.post(f"/api/jobs/{finished.id}/speakers",
                        json={"names": {"Speaker 1": "Speaker 2"}})
        assert r.status_code == 400 and "same name" in r.json()["detail"]

    def test_merges_only_when_allowed(self, client, finished):
        url = f"/api/jobs/{finished.id}/speakers"
        out = Path(finished.out_dir)
        r = client.post(url, json={"names": {"Speaker 1": "Speaker 2"}, "allow_merge": True})
        assert r.status_code == 200 and r.json()["speakers"] == ["Speaker 2"]
        assert (out / "meeting.diarized.txt").read_text().startswith("Speaker 2: hello")
        assert json.loads((out / "meeting.speakers.json").read_text())["speakers"] == ["Speaker 2"]

    def test_renames_a_live_recording_title_and_persists_it(self, client, tmp_path):
        source = tmp_path / "in" / "meeting-2026-11-17.wav"
        source.write_bytes(b"disposable audio")
        job = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                           language="en", origin="live")
        job.status = "done"
        with client.app_state.store._lock:
            client.app_state.store._jobs[job.id] = job
            client.app_state.store._order.insert(0, job.id)

        response = client.post(f"/api/jobs/{job.id}/title", json={"title": "Planning sync"})

        assert response.status_code == 200
        assert response.json() == {"ok": True, "title": "Planning sync"}
        assert client.get(f"/api/jobs/{job.id}").json()["title"] == "Planning sync"
        assert job.filename == source.name and source.read_bytes() == b"disposable audio"

    @pytest.mark.parametrize("title", ["  ", "x" * 121, "bad\u0000title", "bad\u0085title"])
    def test_rejects_invalid_live_recording_titles(self, client, tmp_path, title):
        source = tmp_path / "in" / "meeting.wav"
        source.write_bytes(b"disposable audio")
        job = jobs.new_job(source=source, filename=source.name, mode="transcribe",
                           language="en", origin="live")
        with client.app_state.store._lock:
            client.app_state.store._jobs[job.id] = job
            client.app_state.store._order.insert(0, job.id)

        response = client.post(f"/api/jobs/{job.id}/title", json={"title": title})

        assert response.status_code == 400

    def test_an_uploaded_recording_can_be_renamed_and_retries_share_the_title(self, client, finished):
        store = client.app_state.store
        retry = jobs.new_job(source=Path(finished.source), filename=finished.filename,
                             mode="transcribe", language="en", retry_of=finished.id)
        with store._lock:
            store._jobs[retry.id] = retry
            store._order.insert(0, retry.id)

        response = client.post(f"/api/jobs/{finished.id}/title", json={"title": "Project sync"})

        assert response.status_code == 200
        assert client.get(f"/api/jobs/{finished.id}").json()["title"] == "Project sync"
        assert client.get(f"/api/jobs/{retry.id}").json()["title"] == "Project sync"
        assert finished.origin != "live" and finished.filename == "meeting.wav"

    def test_refuses_on_an_unfinished_job(self, client, finished):
        finished.status = "running"
        r = client.post(f"/api/jobs/{finished.id}/speakers", json={"names": {"Speaker 1": "A"}})
        assert r.status_code == 409


class TestLifecycle:
    def test_delete_can_keep_or_remove_the_files(self, client, finished):
        out = Path(finished.out_dir)
        assert client.delete(f"/api/jobs/{finished.id}?files=false").status_code == 200
        assert out.exists(), "files=false must leave results on disk"

    def test_delete_with_files_removes_outputs_and_source(self, client, finished):
        out, src = Path(finished.out_dir), Path(finished.source)
        assert client.delete(f"/api/jobs/{finished.id}?files=true").status_code == 200
        assert not out.exists() and not src.exists()

    def test_running_jobs_cannot_be_deleted(self, client, finished):
        finished.status = "running"
        assert client.delete(f"/api/jobs/{finished.id}").status_code == 409

    def test_finished_jobs_cannot_be_cancelled(self, client, finished):
        assert client.post(f"/api/jobs/{finished.id}/cancel").status_code == 409

    def test_a_queued_job_can_be_cancelled(self, client, finished):
        finished.status, finished.stage = "queued", "queued"
        assert client.post(f"/api/jobs/{finished.id}/cancel").status_code == 200
        assert client.get(f"/api/jobs/{finished.id}").json()["status"] == "cancelled"


class TestDamagedResults:
    """A run killed mid-write, or a hand-edited file, must degrade to "nothing to
    show" -- not a 500 on every poll of the job."""

    def test_unparseable_json_is_not_a_server_error(self, client, finished, tmp_path):
        (tmp_path / "out" / "meeting_run" / "meeting.diarized.json").write_text("{ truncated")
        r = client.get(f"/api/jobs/{finished.id}/transcript")
        assert r.status_code == 200
        # Falls through to the next readable result rather than failing.
        assert r.json()["kind"] == "turns"

    def test_every_result_damaged_reports_nothing_to_show(self, client, finished, tmp_path):
        out = tmp_path / "out" / "meeting_run"
        for name in ("meeting.diarized.json", "meeting.speakers.json"):
            (out / name).write_text("{ truncated")
        r = client.get(f"/api/jobs/{finished.id}/transcript")
        assert r.status_code == 200 and r.json() == {"kind": "none", "lines": [], "speakers": []}

    def test_rows_without_a_usable_span_are_dropped(self, client, finished, tmp_path):
        (tmp_path / "out" / "meeting_run" / "meeting.diarized.json").write_text(json.dumps({
            "utterances": [
                {"start": 0.0, "end": 2.0, "speaker": "Speaker 1", "text": "kept"},
                {"speaker": "Speaker 2", "text": "no timestamps"},
                "not even a row",
            ]}), encoding="utf-8")
        lines = client.get(f"/api/jobs/{finished.id}/transcript").json()["lines"]
        assert [l["text"] for l in lines] == ["kept"]


class TestMeetingRefinement:
    @pytest.fixture(autouse=True)
    def prepare_shared_model(self, monkeypatch):
        from parello.core import asr, catalog
        monkeypatch.setattr(asr, "module_available", lambda _: True)
        monkeypatch.setattr(catalog, "is_ready", lambda *_: True)

    def add_live_job(self, client, tmp_path, *, status="error", source_exists=True):
        store = client.app_state.store
        source = tmp_path / "in" / "meeting.wav"
        source.parent.mkdir(parents=True, exist_ok=True)
        if source_exists:
            source.write_bytes(b"saved meeting audio")
        out_dir = tmp_path / "out" / "meeting_previous"
        out_dir.mkdir(parents=True, exist_ok=True)
        live_path = out_dir / "meeting.live.json"
        live_path.write_text(json.dumps({"segments": [
            {"id": "draft-1", "start": 0.0, "end": 1.0, "text": "live words"},
        ]}), encoding="utf-8")

        job = jobs.new_job(
            source=source, filename="meeting.wav", mode="both", language="de",
            num_speakers=2, speaker_names=["Speaker 1", "Speaker 2"],
            initial_prompt="Project Atlas", timestamps=True, origin="live",
            asr_backend="mlx", asr_model="current-final-model",
            diarization_model="current-speaker-model",
            live_backend="parakeet", live_model="current-live-model",
            capture={"journal_id": "meeting-session"}, recorded_at=123.0,
        )
        job.status = status
        job.stage = "done" if status == "done" else "failed"
        job.out_dir = str(out_dir)
        job.speakers = ["Anna", "Ben"] if status == "done" else []
        final_path = out_dir / "meeting.diarized.txt"
        final_path.write_text("Anna: corrected final words\n", encoding="utf-8")
        job.outputs = jobs.collect_outputs(out_dir)
        with store._lock:
            store._jobs[job.id] = job
            store._order.insert(0, job.id)
        return job, live_path, final_path

    def test_failed_finalization_keeps_the_readable_live_draft(self, client, tmp_path):
        job, _, _ = self.add_live_job(client, tmp_path)

        response = client.get(f"/api/jobs/{job.id}/transcript")

        assert response.status_code == 200
        assert response.json() == {
            "kind": "draft",
            "lines": [{"start": 0.0, "end": 1.0, "speaker": None, "text": "live words"}],
            "speakers": [],
            "language": None,
            "file_name": "meeting.live.json",
        }

    def test_failed_finalization_prefers_the_draft_over_a_partial_final(self, client, tmp_path):
        job, _, _ = self.add_live_job(client, tmp_path)
        (Path(job.out_dir) / "meeting.diarized.json").write_text(json.dumps({
            "utterances": [{"start": 0.0, "end": 1.0, "speaker": "Speaker 1",
                            "text": "partial final"}],
        }), encoding="utf-8")

        response = client.get(f"/api/jobs/{job.id}/transcript")

        assert response.status_code == 200
        assert response.json()["kind"] == "draft"
        assert response.json()["lines"][0]["text"] == "live words"

    def test_queued_retry_reads_its_separate_saved_draft(self, client, tmp_path):
        job, _, _ = self.add_live_job(client, tmp_path)
        job.status = "queued"
        job.out_dir = None
        retry_draft = tmp_path / "in" / "retry-version.live.json"
        retry_draft.write_text(json.dumps({"segments": [
            {"id": "draft-2", "start": 0.0, "end": 1.0, "text": "retry draft"},
        ]}), encoding="utf-8")
        job.live_transcript_path = str(retry_draft)

        response = client.get(f"/api/jobs/{job.id}/transcript")

        assert response.status_code == 200
        assert response.json()["kind"] == "live"
        assert response.json()["lines"][0]["text"] == "retry draft"

    def test_reader_uses_persisted_draft_when_refinement_never_started(self, client, tmp_path):
        job, output_draft, _ = self.add_live_job(client, tmp_path)
        input_draft = tmp_path / "in" / "meeting.live.json"
        shutil.copy2(output_draft, input_draft)
        job.out_dir = None
        job.live_transcript_path = str(input_draft)

        response = client.get(f"/api/jobs/{job.id}/transcript")

        assert response.status_code == 200
        assert response.json()["kind"] == "draft"
        assert response.json()["lines"][0]["text"] == "live words"

    def test_finder_location_resolves_the_persisted_draft(self, client, tmp_path):
        job, output_draft, _ = self.add_live_job(client, tmp_path)
        input_draft = tmp_path / "in" / "meeting.live.json"
        shutil.copy2(output_draft, input_draft)
        job.out_dir = None
        job.live_transcript_path = str(input_draft)

        response = client.get(
            f"/api/jobs/{job.id}/file-location",
            params={"name": "meeting.live.json"},
        )

        assert response.status_code == 200
        assert response.json()["path"] == str(input_draft.resolve())

    def test_retry_creates_a_new_version_from_saved_audio_and_retains_manual_speaker_names(
        self, client, tmp_path, monkeypatch,
    ):
        job, live_path, final_path = self.add_live_job(client, tmp_path, status="done")
        submitted = []
        monkeypatch.setattr(client.app_state.store, "submit_retry",
                            lambda retry: submitted.append(retry) or True)

        response = client.post(f"/api/jobs/{job.id}/retry")

        assert response.status_code == 201, response.text
        retried = submitted[0]
        assert response.json()["id"] == retried.id
        assert retried.retry_of == job.id
        assert client.app_state.store._spec(retried)["earlier_out_dir"] == job.out_dir
        assert retried.source == job.source and Path(retried.source).is_file()
        assert retried.language == "de" and retried.mode == "both"
        assert retried.speaker_names == ["Anna", "Ben"]
        assert retried.initial_prompt == "Project Atlas" and retried.timestamps is True
        assert retried.asr_backend == "parakeet" and retried.asr_model == "mlx-community/parakeet-tdt-0.6b-v3"
        assert retried.diarization_model == "current-speaker-model"
        assert retried.live_backend == "parakeet" and retried.live_model == "current-live-model"
        assert retried.capture == {"journal_id": "meeting-session"} and retried.recorded_at == 123.0
        assert retried.live_transcript_path != str(live_path)
        assert Path(retried.live_transcript_path).read_text(encoding="utf-8") == live_path.read_text(encoding="utf-8")
        assert live_path.is_file() and final_path.read_text(encoding="utf-8") == "Anna: corrected final words\n"

    def test_retry_with_a_model_override_runs_that_model(self, client, tmp_path, monkeypatch):
        from parello.core import asr, catalog
        job, _, _ = self.add_live_job(client, tmp_path, status="done")
        submitted = []
        monkeypatch.setattr(client.app_state.store, "submit_retry",
                            lambda retry: submitted.append(retry) or True)
        monkeypatch.setattr(asr, "module_available", lambda name: True)
        monkeypatch.setattr(catalog, "is_ready", lambda family, model: True)

        response = client.post(f"/api/jobs/{job.id}/retry", json={"model": catalog.PARAKEET_ID})

        assert response.status_code == 201, response.text
        assert submitted[0].asr_backend == "parakeet" and submitted[0].asr_model == catalog.PARAKEET_ID

    def test_retry_with_an_unknown_or_unready_model_is_refused(self, client, tmp_path, monkeypatch):
        from parello.core import asr, catalog
        job, _, _ = self.add_live_job(client, tmp_path, status="done")
        submitted = []
        monkeypatch.setattr(client.app_state.store, "submit_retry",
                            lambda retry: submitted.append(retry) or True)
        monkeypatch.setattr(asr, "module_available", lambda name: True)
        monkeypatch.setattr(catalog, "is_ready", lambda family, model: False)

        assert client.post(f"/api/jobs/{job.id}/retry", json={"model": "nope/nothing"}).status_code == 400
        assert client.post(f"/api/jobs/{job.id}/retry", json={"model": catalog.PARAKEET_ID}).status_code == 409
        default_retry = client.post(f"/api/jobs/{job.id}/retry")
        assert default_retry.status_code == 409 and "Settings" in default_retry.json()["detail"]
        assert submitted == []

    def test_retry_refuses_to_queue_when_saved_audio_is_missing(self, client, tmp_path, monkeypatch):
        job, _, _ = self.add_live_job(client, tmp_path, source_exists=False)
        submitted = []
        monkeypatch.setattr(client.app_state.store, "submit", submitted.append)

        response = client.post(f"/api/jobs/{job.id}/retry")

        assert response.status_code == 409
        assert submitted == []

    def test_retry_removes_its_draft_copy_when_atomic_admission_rejects_it(
        self, client, tmp_path, monkeypatch,
    ):
        job, _, _ = self.add_live_job(client, tmp_path, status="done")
        monkeypatch.setattr(client.app_state.store, "submit_retry", lambda _retry: False)

        response = client.post(f"/api/jobs/{job.id}/retry")

        assert response.status_code == 409
        assert list((tmp_path / "in").glob("*.live.json")) == []


def _disk_full(*_args, **_kwargs):
    raise OSError(errno.ENOSPC, "No space left on device", "/somewhere/private")


class TestFullDiskImport:
    def _import(self, client):
        return client.post("/api/jobs", files={"file": ("a.wav", b"x")}, data={"mode": "transcribe"})

    @pytest.mark.parametrize("call", [
        "starlette.formparsers.MultiPartParser.parse",  # the upload itself
        "parello.api.routes.jobs.reserve_path",
    ])
    def test_an_import_on_a_full_disk_says_so(self, client, monkeypatch, call):
        from parello.core.model_preparation import DISK_FULL

        async def full_upload(_self):
            _disk_full()

        monkeypatch.setattr("parello.core.audio.require_ffprobe", lambda: None)
        monkeypatch.setattr(call, full_upload if call.endswith("parse") else _disk_full)

        response = self._import(client)

        assert (response.status_code, response.json()) == (507, {"detail": DISK_FULL})

    def test_other_errors_keep_their_own_message(self, client):
        response = client.get("/api/jobs/nope")

        assert response.status_code == 404
        assert response.json()["detail"] != "Not Found"


class TestUploadNaming:
    def test_same_name_twice_does_not_overwrite(self, client, tmp_path, tone_wav):
        content = tone_wav.read_bytes()
        for _ in range(2):
            r = client.post("/api/jobs", files={"file": ("talk.wav", content)},
                            data={"mode": "transcribe"})
            assert r.status_code == 201, r.text
        names = sorted(p.name for p in (tmp_path / "in").glob("*.wav"))
        assert names == ["talk-2.wav", "talk.wav"]


class TestPathIsolation:
    def test_a_nested_path_is_refused(self, client, finished, tmp_path):
        nested = tmp_path / "out" / "meeting_run" / "sub"
        nested.mkdir()
        (nested / "secret.txt").write_text("nope")
        assert client.get(f"/api/jobs/{finished.id}/files/sub%2Fsecret.txt").status_code == 404


class FakeLiveSession:
    """Stands in for live.LiveSession: the same start/feed/poll/stop/cancel
    protocol, no model. Counts fed chunks and echoes that count back as the
    transcript, so a test can tell the audio actually got through."""

    def __init__(self, opts, inference_lease=None):
        self.opts = opts
        self.chunks = 0

    def start(self):
        return {"backend": "parakeet", "model": "fake-model"}

    def feed(self, chunk, *, audio_end_s=None):
        self.chunks += 1
        return True

    def poll(self):
        return []

    def stop(self):
        text = f"heard {self.chunks} chunks"
        return {"backend": "parakeet", "model": "fake-model", "text": text,
                "segments": [{"id": 0, "start": 0.0, "end": 1.0, "text": text, "words": []}],
                "elapsed": 1.0}

    def cancel(self):
        pass


@pytest.fixture
def live_ready(monkeypatch):
    """Live transcription reports as installed and backed by a model-free fake."""
    monkeypatch.setattr("parello.core.live.available", lambda: True)
    monkeypatch.setattr("parello.core.live.LiveSession", FakeLiveSession)
    monkeypatch.setattr(
        "parello.core.models.resolve_inference_model",
        lambda backend, model: Path("/prepared/fake-model"),
    )


def _pcm(seconds=0.1, rate=16_000) -> bytes:
    return np.zeros(int(seconds * rate), dtype="float32").tobytes()


def test_live_partial_delta_replaces_only_the_changed_segment_suffix():
    previous = [
        {"id": "live-0", "text": "Hello", "state": "committed"},
        {"id": "live-1", "text": " world", "state": "provisional"},
    ]
    current = [
        previous[0],
        {"id": "live-1", "text": " world", "state": "committed"},
        {"id": "live-2", "text": " again", "state": "provisional"},
    ]

    replace_from, suffix = _live_segment_delta(previous, current)

    assert replace_from == 1
    assert suffix == current[1:]


@pytest.mark.parametrize(
    ("capture_audio_s", "processed_audio_s", "expected"),
    [(12.5, 9.25, 3.25), (3.0, 3.5, 0.0), (0.0, 0.0, 0.0)],
)
def test_live_lag_is_nonnegative_capture_minus_processed_audio(
    capture_audio_s, processed_audio_s, expected,
):
    assert _estimate_live_lag(capture_audio_s, processed_audio_s) == expected


def test_live_socket_sends_changed_segment_suffix_and_lag(client, live_ready, monkeypatch):
    original_poll = FakeLiveSession.poll

    def poll_after_audio(self):
        if self.chunks and not getattr(self, "partial_sent", False):
            self.partial_sent = True
            return [("partial", {
                "segments": [
                    {"id": "live-0", "start": 0.0, "end": 0.05,
                     "text": "hello", "state": "committed"},
                    {"id": "live-1", "start": 0.05, "end": 0.1,
                     "text": " world", "state": "provisional"},
                ],
                "chunk_sequence": 1,
                "audio_processed_s": 0.05,
                "emitted_monotonic_s": 1.0,
            })]
        return original_poll(self)

    monkeypatch.setattr(FakeLiveSession, "poll", poll_after_audio)
    sources = [{"id": "microphone", "label": "Test microphone", "sample_rate": 16_000}]
    with client.websocket_connect("/api/live", headers=TestLiveSocket.LOOPBACK) as ws:
        ws.send_json({"type": "start", "protocol": 2, "sample_rate": 16_000, "sources": sources})
        capture_ready = ws.receive_json()
        assert capture_ready["type"] == "capture_ready"
        assert ws.receive_json()["type"] == "ready"
        ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 0,
                      "timestamp_s": 0.0, "sample_rate": 16_000,
                      "capture_epoch": capture_ready["capture_epoch"]})
        ws.send_bytes(_pcm())
        assert ws.receive_json()["type"] == "ack"

        partial = ws.receive_json()
        assert partial["type"] == "partial"
        assert partial["replace_from"] == 0
        assert partial["segments"][-1]["state"] == "provisional"
        assert "finalized" not in partial and "draft" not in partial
        assert partial["capture_audio_s"] == pytest.approx(0.1)
        assert partial["lag_seconds"] == pytest.approx(0.05)
        ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 1},
                      "capture_epoch": capture_ready["capture_epoch"]})
        job = ws.receive_json()
    client.app_state.store._queue.queue.clear()
    assert job["type"] == "job"


def test_live_worker_error_keeps_durable_capture_active(client, live_ready, monkeypatch):
    events = [("error", "decoder stopped")]  # once, like the real worker; repeats could overtake the job
    monkeypatch.setattr(FakeLiveSession, "poll", lambda self: [events.pop()] if events else [])
    with client.websocket_connect("/api/live", headers=TestLiveSocket.LOOPBACK) as ws:
        ws.send_json({"type": "start", "sample_rate": 16_000})
        assert ws.receive_json()["type"] == "capture_ready"
        assert ws.receive_json()["type"] == "ready"
        error = ws.receive_json()
        assert error["type"] == "error"
        assert error["capture_continues"] is True
        ws.send_bytes(_pcm())
        assert ws.receive_json()["type"] == "ack"
        ws.send_json({"type": "stop", "mode": "transcribe"})
        job = ws.receive_json()
    client.app_state.store._queue.queue.clear()
    assert job["type"] == "job"


class TestLiveSocket:
    """/api/live: the mutual-exclusion guard and the live-to-job handoff.

    Host pinning already applies to the app as a whole (TestHostPinning), so
    every call here passes an accepted Host explicitly.
    """

    LOOPBACK = {"host": "127.0.0.1"}

    def test_capture_admission_is_released_before_final_job_is_announced(
        self, client, live_ready, monkeypatch,
    ):
        from starlette.websockets import WebSocket

        store = client.app_state.store
        store._queue.queue.clear()
        monkeypatch.setattr(store, "submit", lambda job: job)
        active_at_job_announcement = []
        original_send_json = WebSocket.send_json

        async def observe_job_announcement(ws, data, mode="text"):
            if data.get("type") == "job":
                active_at_job_announcement.append(client.app_state.live_active)
            await original_send_json(ws, data, mode=mode)

        monkeypatch.setattr(WebSocket, "send_json", observe_job_announcement)

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            assert ws.receive_json()["type"] == "capture_ready"
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({"type": "stop", "mode": "transcribe"})
            assert ws.receive_json()["type"] == "job"

        store._queue.queue.clear()
        assert active_at_job_announcement == [False]

    @pytest.mark.parametrize("where", ["header", "audio", "source failure", "end", "draft"])
    def test_a_full_disk_ends_the_recording_with_one_plain_sentence(
        self, client, live_ready, monkeypatch, where,
    ):
        from starlette.websockets import WebSocket

        from parello.api.routes.live import list_live_recoveries
        from parello.core import recording_journal

        # The page asks for the interrupted recordings as soon as it hears the message.
        listed_then = []
        send_json = WebSocket.send_json

        async def observe(ws, data, mode="text"):
            if data.get("type") == "capture_error":
                listed_then.extend(list_live_recoveries(client.app_state)["sessions"])
            await send_json(ws, data, mode=mode)

        monkeypatch.setattr(WebSocket, "send_json", observe)
        journal = client.app_state.recording_journal
        no_room = ("There is not enough free disk space to finish this recording. "
                   "Free some space, then try again.")
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            session_id = ws.receive_json()["session_id"]
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"

            if where == "end":
                def no_space(*_args, **_kwargs):
                    raise recording_journal.JournalNotice(no_room)

                monkeypatch.setattr(journal, "materialize", no_space)
                ws.send_json({"type": "stop", "mode": "transcribe"})
            elif where == "draft":
                def half_written(path, _data):
                    path.write_text('{"segments": [{"text": "what the person sa')
                    _disk_full()

                monkeypatch.setattr("parello.core.formats.write_json", half_written)
                ws.send_json({"type": "stop", "mode": "transcribe"})
            else:
                write, failed = recording_journal._atomic_json, []

                def full_once(path, value):
                    if not failed:
                        failed.append(path)
                        _disk_full()
                    write(path, value)

                monkeypatch.setattr(recording_journal, "_atomic_json", full_once)
                if where == "header":
                    ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 1,
                                  "timestamp_s": 0.1, "sample_rate": 16_000})
                elif where == "audio":
                    ws.send_bytes(_pcm())
                else:
                    ws.send_json({"type": "source_failure", "source_id": "microphone",
                                  "timestamp_s": 0.1, "message": "Microphone disconnected"})

            message = ws.receive_json()
            assert ws.receive()["type"] == "websocket.close"

        expected = {"type": "capture_error", "message": no_room if where == "end" else
                    "The disk of this Mac is full, so the recording was stopped."}
        listed = client.get("/api/live/recoveries").json()["sessions"]
        for rows in (listed_then, listed):
            assert [(row["id"], row["status"]) for row in rows] == [(session_id, "interrupted")]
        assert message == expected
        assert list(client.app_state.input_dir.glob("*.wav")) == []
        assert list(client.app_state.input_dir.glob("*.live.json")) == []

    def test_after_an_unexpected_error_the_recording_can_be_continued(
        self, client, live_ready, monkeypatch,
    ):
        def fail(*_args, **_kwargs):
            raise RuntimeError("/private/detail")

        monkeypatch.setattr(client.app_state.recording_journal, "materialize", fail)
        start = {"type": "start", "protocol": 2, "sample_rate": 16_000}
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json(start)
            initial = ws.receive_json()
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 0,
                          "timestamp_s": 0.0, "sample_rate": 16_000,
                          "capture_epoch": initial["capture_epoch"]})
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({"type": "stop", "mode": "transcribe",
                          "capture_epoch": initial["capture_epoch"]})
            assert ws.receive_json() == {"type": "error", "message": "The recording was interrupted."}

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({**start, "resume_session_id": initial["session_id"]})
            resumed = ws.receive_json()
        assert resumed["type"] == "capture_ready" and resumed["resumed"] is True

    @pytest.mark.parametrize(("error", "message"), [
        (OSError(errno.ENOSPC, "No space left on device"),
         "There is not enough free disk space. Free some space, then try again."),
        (RuntimeError("/private/detail"), "The recording could not start. Try again. "
         "If it keeps happening, quit Parello and open it again."),
    ])
    def test_a_recording_that_cannot_start_says_so_plainly(
        self, client, live_ready, monkeypatch, error, message,
    ):
        def fail(*_args, **_kwargs):
            raise error

        monkeypatch.setattr(client.app_state.recording_journal, "create_session", fail)
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            assert ws.receive_json() == {"type": "error", "message": message}

    @pytest.mark.parametrize(("call", "error", "status", "detail"), [
        ("reserve", OSError(errno.ENOSPC, "No space left on device"), 507,
         "There is not enough free disk space. Free some space, then try again."),
        ("materialize", OSError(errno.ENOSPC, "No space left on device"), 507,
         "There is not enough free disk space. Free some space, then try again."),
        ("materialize", "notice", 409, "No audio could be recovered."),
        ("materialize", RuntimeError("/private/detail"), 500,
         "This recording could not be recovered. Its audio is still on this Mac. Try again."),
    ])
    def test_a_failed_recovery_says_why_and_keeps_the_recording(
        self, client, monkeypatch, call, error, status, detail,
    ):
        from parello.core.recording_journal import JournalNotice

        journal = client.app_state.recording_journal
        session = journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="kept-meeting")
        session.append(source_id="microphone", sequence=0, timestamp_s=0,
                       samples=np.zeros(16_000, dtype=np.float32))
        journal.mark_status("kept-meeting", "interrupted")

        def fail(*_args, **_kwargs):
            raise JournalNotice(detail) if error == "notice" else error

        if call == "reserve":
            monkeypatch.setattr("parello.api.routes.live.reserve_path", fail)
        else:
            monkeypatch.setattr(journal, "materialize", fail)

        response = client.post("/api/live/recoveries/kept-meeting")

        assert (response.status_code, response.json()) == (status, {"detail": detail})
        listed = client.get("/api/live/recoveries").json()["sessions"]
        assert [(row["id"], row["status"]) for row in listed] == [("kept-meeting", "interrupted")]
        assert list(client.app_state.input_dir.glob("*.wav")) == []

    def test_interrupted_recording_is_listed_and_submitted_for_refinement(self, client):
        journal = client.app_state.recording_journal
        session = journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="recovered-meeting")
        session.append(
            source_id="microphone", sequence=0, timestamp_s=0,
            samples=np.ones(16_000, dtype=np.float32) * 0.2,
        )
        journal.mark_status("recovered-meeting", "interrupted")
        started = datetime(2026, 12, 3, 9, 5, 59)
        manifest = journal.root / "recovered-meeting" / "manifest.json"
        manifest.write_text(json.dumps({**json.loads(manifest.read_text()),
                                        "created_at": started.astimezone(timezone.utc).isoformat()}))

        listed = client.get("/api/live/recoveries").json()["sessions"]
        assert [row["id"] for row in listed] == ["recovered-meeting"]

        recovered = client.post("/api/live/recoveries/recovered-meeting")
        assert recovered.status_code == 200
        job = recovered.json()
        assert job["type"] == "job"
        assert job["capture"]["recovered"] is True
        assert job["title"] == "Recording 3 Dec 2026, 09:05"
        saved = client.app_state.store.get(job["id"])
        assert saved.recorded_at == started.timestamp()
        assert Path(saved.source).is_file()
        assert Path(saved.source).name == saved.filename == "Recording 3 Dec 2026, 09.05.wav"
        assert journal.get_session("recovered-meeting")["status"] == "stopped"
        recovered_again = client.post("/api/live/recoveries/recovered-meeting")
        assert recovered_again.status_code == 200
        assert recovered_again.json()["id"] == job["id"]
        assert sum(
            item.origin == "live" and (item.capture or {}).get("journal_id") == "recovered-meeting"
            for item in client.app_state.store.list()
        ) == 1
        client.app_state.store._queue.queue.clear()

    def test_resume_legacy_language_refuses_transcription_without_discarding_audio(self, client, live_ready):
        journal = client.app_state.recording_journal
        sources = [{"id": "microphone", "label": "Microphone", "sample_rate": 16_000}]
        session_id = "legacy-language"
        session = journal.create_session(sources, session_id=session_id, metadata={"language": "ar"})
        session.append(source_id="microphone", sequence=0, timestamp_s=0,
                       samples=np.ones(16_000, dtype=np.float32) * 0.2)
        journal.mark_status(session_id, "interrupted")

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "protocol": 2, "sample_rate": 16_000, "sources": sources,
                          "language": "en", "resume_session_id": session_id})
            message = ws.receive_json()
            assert message == {"type": "error", "message": "The speech model does not support this language."}

        assert journal.get_session(session_id)["status"] == "interrupted"
        recovered = client.post(f"/api/live/recoveries/{session_id}")
        assert recovered.status_code == 200
        job = client.app_state.store.get(recovered.json()["id"])
        assert job.language == "ar" and Path(job.source).is_file()
        client.app_state.store._queue.queue.clear()

    def test_corrupt_recovery_journal_is_visible_without_offering_recovery(self, client):
        journal = client.app_state.recording_journal
        journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="unreadable-meeting")
        (journal.root / "unreadable-meeting" / "manifest.json").write_text("{broken", encoding="utf-8")

        response = client.get("/api/live/recoveries")

        assert response.status_code == 200
        rows = response.json()["sessions"]
        assert len(rows) == 1
        assert rows[0]["id"] == "unreadable-meeting"
        assert rows[0]["status"] == "unreadable"
        assert "could not be checked" in rows[0]["error"]

    def test_interrupted_recording_can_be_discarded(self, client):
        journal = client.app_state.recording_journal
        discarded = journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="discard-me")
        discarded.append(source_id="microphone", sequence=0, timestamp_s=0,
                         samples=np.ones(16_000, dtype=np.float32) * 0.2)
        journal.mark_status("discard-me", "interrupted")
        preserved = journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="keep-me")
        journal.mark_status("keep-me", "interrupted")

        response = client.delete("/api/live/recoveries/discard-me")

        assert response.status_code == 200
        assert response.json() == {"ok": True}
        assert not discarded.path.exists()
        assert preserved.path.is_dir()
        assert [row["id"] for row in client.get("/api/live/recoveries").json()["sessions"]] == ["keep-me"]

    def test_active_recording_cannot_be_discarded(self, client):
        session = client.app_state.recording_journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="still-recording")

        response = client.delete("/api/live/recoveries/still-recording")

        assert response.status_code == 409
        assert session.path.is_dir()

    def test_unreadable_recording_can_be_discarded(self, client):
        session = client.app_state.recording_journal.create_session([
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000}
        ], session_id="unreadable-discard")
        (session.path / "manifest.json").write_text("{broken", encoding="utf-8")

        response = client.delete("/api/live/recoveries/unreadable-discard")

        assert response.status_code == 200
        assert not session.path.exists()

    def test_reports_plainly_when_the_extra_is_not_installed(self, client, monkeypatch):
        monkeypatch.setattr("parello.core.live.available", lambda: False)
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            assert ws.receive_json()["type"] == "capture_ready"
            msg = ws.receive_json()
        assert msg["type"] == "error" and "Live text isn’t available" in msg["message"]
        assert msg["capture_continues"] is True

    def test_happy_path_produces_a_live_origin_job(self, client, live_ready):
        store = client.app_state.store
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000, "channels": 1,
                          "device": "MacBook Pro Microphone", "language": "en"})
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ready = ws.receive_json()
            assert ready == {"type": "ready", "backend": "parakeet", "model": "fake-model"}

            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({"type": "stop", "mode": "transcribe"})
            job_msg = ws.receive_json()
        store._queue.queue.clear()   # never let the real worker pick this up

        assert job_msg["type"] == "job", job_msg
        assert job_msg["origin"] == "live"
        assert job_msg["mode"] == "transcribe"
        assert job_msg["live_backend"] == "parakeet" and job_msg["live_model"] == "fake-model"
        assert job_msg["capture"]["device"] == "MacBook Pro Microphone"
        assert job_msg["capture"]["source"] == "mic"

        job = store.get(job_msg["id"])
        assert job is not None
        wav = Path(job.source)
        assert wav.is_file()
        assert job_msg["title"] == jobs.recording_title(job.recorded_at)
        assert wav.name == job.filename == job.title.replace(":", ".") + ".wav"
        assert job.live_transcript_path is not None
        assert Path(job.live_transcript_path).is_file()

    def test_live_frames_are_acknowledged_only_after_journal_commit(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({
                "type": "start", "sample_rate": 16_000,
                "sources": [{"id": "microphone", "label": "Mac microphone", "sample_rate": 16_000}],
            })
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ws.receive_json()  # ready
            ws.send_json({
                "type": "audio", "source_id": "microphone", "sequence": 0,
                "timestamp_s": 0.0, "sample_rate": 16_000,
            })
            ws.send_bytes(_pcm())
            ack = ws.receive_json()
            assert ack == {"type": "ack", "source_id": "microphone", "sequence": 0, "durable": True}
            journal = client.app_state.recording_journal.get_session(capture_ready["session_id"])
            assert journal["sources"][0]["committed_sequences"] == [0]
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 2}})
            job = ws.receive_json()

        assert job["type"] == "job"
        assert job["capture"]["gaps"] == [
            {"source_id": "microphone", "from_sequence": 1, "to_sequence": 1, "reason": "unacknowledged"}
        ]
        client.app_state.store._queue.queue.clear()

    def test_live_protocol_rejects_frames_from_a_stale_capture_epoch(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "protocol": 2, "sample_rate": 16_000})
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            assert capture_ready["capture_epoch"]
            ws.receive_json()  # ready
            ws.send_json({
                "type": "audio", "source_id": "microphone", "sequence": 0,
                "timestamp_s": 0.0, "sample_rate": 16_000, "capture_epoch": "old-epoch",
            })
            ws.send_bytes(_pcm())
            message = ws.receive_json()

        assert message["type"] == "error"
        assert "stale capture connection" in message["message"]

    def test_live_socket_resumes_the_same_journal_and_accepts_exact_duplicate_frames(self, client, live_ready):
        sources = [{"id": "microphone", "label": "Test microphone", "sample_rate": 16_000}]
        payload = _pcm()
        start = {"type": "start", "protocol": 2, "sample_rate": 16_000,
                 "sources": sources, "language": "en"}

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json(start)
            initial = ws.receive_json()
            assert initial["type"] == "capture_ready"
            assert initial["protocol"] == 2 and initial["capture_epoch"]
            assert initial["next_sequences"] == {"microphone": 0}
            ws.receive_json()  # ready
            ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 0,
                          "timestamp_s": 0.0, "sample_rate": 16_000,
                          "capture_epoch": initial["capture_epoch"]})
            ws.send_bytes(payload)
            assert ws.receive_json()["type"] == "ack"

        journal = client.app_state.recording_journal
        assert journal.get_session(initial["session_id"])["status"] == "interrupted"

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({**start, "resume_session_id": initial["session_id"]})
            resumed = ws.receive_json()
            assert resumed["type"] == "capture_ready"
            assert resumed["session_id"] == initial["session_id"]
            assert resumed["resumed"] is True
            assert resumed["next_sequences"] == {"microphone": 1}
            assert resumed["capture_epoch"] != initial["capture_epoch"]
            ws.receive_json()  # ready; verified journal audio is replayed to this fresh worker

            # The prior ack could have been lost even though the chunk committed.
            ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 0,
                          "timestamp_s": 0.0, "sample_rate": 16_000,
                          "capture_epoch": resumed["capture_epoch"]})
            ws.send_bytes(payload)
            assert ws.receive_json() == {
                "type": "ack", "source_id": "microphone", "sequence": 0, "durable": True,
                "capture_epoch": resumed["capture_epoch"],
            }
            ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 1,
                          "timestamp_s": 0.1, "sample_rate": 16_000,
                          "capture_epoch": resumed["capture_epoch"]})
            ws.send_bytes(payload)
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 2},
                          "capture_epoch": resumed["capture_epoch"]})
            job = ws.receive_json()

        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job"
        summary = journal.get_session(initial["session_id"])
        assert summary["status"] == "stopped"
        assert summary["sources"][0]["committed_sequences"] == [0, 1]
        completed = client.app_state.store.get(job["id"])
        live_result = json.loads(Path(completed.live_transcript_path).read_text(encoding="utf-8"))
        assert live_result["segments"][0]["text"] == "heard 2 chunks"

    def test_live_socket_saves_microphone_and_system_audio_as_one_recording(self, client, live_ready):
        sources = [
            {"id": "microphone", "label": "Built-in microphone", "sample_rate": 16_000},
            {"id": "system", "label": "System audio", "sample_rate": 16_000},
        ]
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000, "sources": sources, "language": "de"})
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ws.receive_json()  # ready
            for source in ("microphone", "system"):
                ws.send_json({
                    "type": "audio", "source_id": source, "sequence": 0,
                    "timestamp_s": 0.0, "sample_rate": 16_000,
                })
                ws.send_bytes(_pcm())
                assert ws.receive_json() == {
                    "type": "ack", "source_id": source, "sequence": 0, "durable": True,
                }
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 1, "system": 1}})
            job = ws.receive_json()

        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job"
        assert job["language"] == "de"
        assert job["capture"]["gaps"] == []
        recording = Path(client.app_state.store.get(job["id"]).source)
        assert [p.name for p in recording.parent.glob("**/*.wav")] == [recording.name]

    def test_live_text_gets_both_sides_in_full_although_one_starts_later(self, client, live_ready, monkeypatch):
        """Each source sends a second when it is over, so one is always ahead. That must not cost the other its words."""
        heard = []
        monkeypatch.setattr(FakeLiveSession, "feed", lambda self, chunk, *, audio_end_s=None: heard.append(chunk) or True)
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000, "sources": [
                {"id": "microphone", "label": "Microphone", "sample_rate": 16_000},
                {"id": "system", "label": "System audio", "sample_rate": 16_000},
            ]})
            assert ws.receive_json()["type"] == "capture_ready"
            assert ws.receive_json()["type"] == "ready"
            for source, sequence, start, loudness in (
                ("microphone", 0, 0.0, 0.5), ("system", 0, 0.5, 0.25), ("microphone", 1, 1.0, 0.5), ("system", 1, 1.5, 0.25),
            ):
                ws.send_json({"type": "audio", "source_id": source, "sequence": sequence,
                              "timestamp_s": start, "sample_rate": 16_000})
                ws.send_bytes(np.full(16_000, loudness, dtype="float32").tobytes())
                assert ws.receive_json()["type"] == "ack"
                time.sleep(0.4)  # in a call the next one comes half a second later
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 2, "system": 2}})
            job = ws.receive_json()

        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job"
        sound = np.concatenate(heard)
        assert len(sound) == 40_000
        # Where both speak the live text gets the mean of the two.
        assert [round(float(half.mean()), 3) for half in np.split(sound, 5)] == [0.5, 0.375, 0.375, 0.375, 0.25]

    def test_live_text_goes_on_without_a_side_that_fails_while_it_is_ahead(self, client, live_ready, monkeypatch):
        heard, more = [], threading.Event()

        def feed(self, chunk, *, audio_end_s=None):
            heard.append(audio_end_s)
            more.set()
            return True

        def send(source, sequence, start):
            ws.send_json({"type": "audio", "source_id": source, "sequence": sequence,
                          "timestamp_s": start, "sample_rate": 16_000})
            ws.send_bytes(_pcm(seconds=1))
            assert ws.receive_json()["type"] == "ack"

        monkeypatch.setattr(FakeLiveSession, "feed", feed)
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000, "sources": [
                {"id": "microphone", "label": "Microphone", "sample_rate": 16_000},
                {"id": "system", "label": "System audio", "sample_rate": 16_000},
            ]})
            assert ws.receive_json()["type"] == "capture_ready"
            assert ws.receive_json()["type"] == "ready"
            send("microphone", 0, 0.0)
            send("system", 0, 0.5)
            assert more.wait(1)
            more.clear()
            ws.send_json({"type": "source_failure", "source_id": "system", "timestamp_s": 1.5, "message": "It went away."})
            time.sleep(0.2)
            send("microphone", 1, 1.0)
            assert more.wait(1), "the microphone waited for system audio that never comes"
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 2, "system": 1}})
            job = ws.receive_json()
        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job"
        assert heard == pytest.approx([1.0, 2.0])

    def test_live_session_uses_the_live_language_not_the_file_language(self, client, live_ready):
        client.app_state.settings.set({**client.app_state.settings.get(), "language": "en", "live_language": "fr"})
        sources = [{"id": "microphone", "label": "Built-in microphone", "sample_rate": 16_000}]
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000, "sources": sources})
            ws.receive_json()  # capture_ready
            ws.receive_json()  # ready
            ws.send_json({"type": "audio", "source_id": "microphone", "sequence": 0,
                          "timestamp_s": 0.0, "sample_rate": 16_000})
            ws.send_bytes(_pcm())
            ws.receive_json()  # ack
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"microphone": 1}})
            job = ws.receive_json()
        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job" and job["language"] == "fr"

    def test_live_socket_rejects_sample_rates_the_asr_path_cannot_preserve(self, client):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 48_000})
            message = ws.receive_json()
        assert message["type"] == "error"
        assert "16 kHz" in message["message"]

    def test_live_socket_records_a_native_source_failure_with_meeting_time(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({
                "type": "start", "sample_rate": 16_000,
                "sources": [{"id": "system", "label": "System audio", "sample_rate": 16_000}],
            })
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ws.receive_json()  # ready
            ws.send_json({
                "type": "audio", "source_id": "system", "sequence": 0,
                "timestamp_s": 0.0, "sample_rate": 16_000,
            })
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({
                "type": "source_failure", "source_id": "system", "timestamp_s": 12.5,
                "message": "System audio capture stopped after sleep.",
            })
            ws.send_json({"type": "stop", "mode": "transcribe", "last_sequences": {"system": 1}})
            job = ws.receive_json()

        client.app_state.store._queue.queue.clear()
        assert job["type"] == "job"
        assert job["capture"]["gaps"] == [{
            "source_id": "system", "reason": "source_failure", "timestamp_s": 12.5,
            "message": "System audio capture stopped after sleep.",
        }]

    def test_live_socket_acknowledges_a_durable_source_failure(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "protocol": 2, "sample_rate": 16_000})
            capture_ready = ws.receive_json()
            ws.receive_json()  # ready
            ws.send_json({
                "type": "source_failure", "source_id": "microphone", "timestamp_s": 0.5,
                "message": "Microphone disconnected", "capture_epoch": capture_ready["capture_epoch"],
            })
            # Force a response after source_failure so the receive below fails
            # deterministically against servers that do not acknowledge it.
            ws.send_json({
                "type": "source_failure", "source_id": "unselected", "timestamp_s": 0.5,
                "message": "Invalid fixture", "capture_epoch": capture_ready["capture_epoch"],
            })
            acknowledgement = ws.receive_json()

        assert acknowledgement == {
            "type": "source_failure_ack", "source_id": "microphone",
            "capture_epoch": capture_ready["capture_epoch"],
        }

    def test_live_socket_resumes_when_one_of_multiple_sources_failed(self, client, live_ready):
        sources = [
            {"id": "microphone", "label": "Microphone", "sample_rate": 16_000},
            {"id": "system", "label": "System audio", "sample_rate": 16_000},
        ]
        start = {"type": "start", "protocol": 2, "sample_rate": 16_000, "sources": sources}
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json(start)
            initial = ws.receive_json()
            ws.receive_json()  # ready
            ws.send_json({
                "type": "source_failure", "source_id": "microphone", "timestamp_s": 0.5,
                "message": "Microphone disconnected", "capture_epoch": initial["capture_epoch"],
            })
            assert ws.receive_json()["type"] == "source_failure_ack"

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({**start, "resume_session_id": initial["session_id"]})
            resumed = ws.receive_json()

        assert resumed["type"] == "capture_ready"
        assert resumed["session_id"] == initial["session_id"]
        assert resumed["failed_sources"] == ["microphone"]

    def test_disconnect_after_frame_header_surfaces_unacknowledged_gap(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            capture_ready = ws.receive_json()
            ws.receive_json()  # ready
            ws.send_json({
                "type": "audio", "source_id": "microphone", "sequence": 0,
                "timestamp_s": 0.0, "sample_rate": 16_000,
            })

        interrupted = client.app_state.recording_journal.get_session(capture_ready["session_id"])
        assert interrupted["status"] == "interrupted"
        assert interrupted["sources"][0]["committed_chunks"] == 0
        assert interrupted["sources"][0]["gaps"] == [
            {"from_sequence": 0, "to_sequence": 0, "reason": "unacknowledged", "timestamp_s": 0.0}
        ]

    def test_missing_live_model_returns_preparation_guidance_before_capture(self, client, monkeypatch):
        monkeypatch.setattr("parello.core.live.available", lambda: True)
        monkeypatch.setattr("parello.core.live.LiveSession", FakeLiveSession)

        def missing_model(_backend, _model):
            raise RuntimeError("Prepare this model in Settings before live transcription.")

        monkeypatch.setattr("parello.core.models.resolve_inference_model", missing_model)

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            response = ws.receive_json()

        assert response["type"] == "error"
        assert "prepare" in response["message"].lower()
        assert "download" not in response["message"].lower()

    def test_a_prepared_model_starts_without_a_download_notice(self, client, live_ready):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            assert ws.receive_json()["type"] == "capture_ready"
            assert ws.receive_json()["type"] == "ready"

    def test_capture_starts_while_a_job_runs_then_live_asr_catches_up(
        self, client, live_ready, monkeypatch,
    ):
        store = client.app_state.store
        job = jobs.new_job(source=Path("/tmp/a.wav"), filename="a.wav",
                           mode="transcribe", language="auto")
        with store._lock:
            store._jobs[job.id] = job
            store._order.insert(0, job.id)
        job.status = "running"
        submitted = []
        monkeypatch.setattr(store, "submit", lambda final_job: submitted.append(final_job) or final_job)

        worker_started = threading.Event()
        audio_fed = threading.Event()

        class TrackingLiveSession(FakeLiveSession):
            def start(self):
                worker_started.set()
                return super().start()

            def feed(self, chunk, *, audio_end_s=None):
                result = super().feed(chunk, audio_end_s=audio_end_s)
                audio_fed.set()
                return result

        monkeypatch.setattr("parello.core.live.LiveSession", TrackingLiveSession)

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            assert not worker_started.wait(0.05)

            with store._lock:
                job.status = "completed"
            assert ws.receive_json()["type"] == "ready"
            assert audio_fed.wait(2), "the live worker did not replay committed audio"
            ws.send_json({"type": "stop", "mode": "transcribe"})
            result = ws.receive_json()

        assert result["type"] == "job"
        assert len(submitted) == 1
        assert client.app_state.live_active is False

    def test_stop_while_live_asr_waits_still_queues_final_refinement(
        self, client, live_ready, monkeypatch,
    ):
        store = client.app_state.store
        previous = jobs.new_job(source=Path("/tmp/a.wav"), filename="a.wav",
                                mode="transcribe", language="auto")
        previous.status = "running"
        with store._lock:
            store._jobs[previous.id] = previous
            store._order.insert(0, previous.id)

        submitted = []
        monkeypatch.setattr(store, "submit", lambda job: submitted.append(job) or job)
        worker_started = threading.Event()

        class TrackingLiveSession(FakeLiveSession):
            def start(self):
                worker_started.set()
                return super().start()

        monkeypatch.setattr("parello.core.live.LiveSession", TrackingLiveSession)

        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            capture_ready = ws.receive_json()
            assert capture_ready["type"] == "capture_ready"
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            ws.send_json({"type": "stop", "mode": "transcribe"})
            result = ws.receive_json()

        assert result["type"] == "job"
        assert len(submitted) == 1
        assert submitted[0].live_backend is None
        assert Path(submitted[0].source).is_file()
        journal = client.app_state.recording_journal.get_session(
            submitted[0].capture["journal_id"]
        )
        assert journal["status"] == "stopped"
        assert journal["sources"][0]["committed_chunks"] == 1
        assert not worker_started.is_set()
        assert client.app_state.live_active is False

    def test_capture_continues_while_another_local_task_owns_inference(
        self, client, live_ready, monkeypatch,
    ):
        from parello.core.inference import InferenceCoordinator

        store = client.app_state.store
        submitted = []
        monkeypatch.setattr(store, "submit", lambda final_job: submitted.append(final_job) or final_job)
        worker_started = threading.Event()
        audio_fed = threading.Event()

        class TrackingLiveSession(FakeLiveSession):
            def start(self):
                worker_started.set()
                return super().start()

            def feed(self, chunk, *, audio_end_s=None):
                result = super().feed(chunk, audio_end_s=audio_end_s)
                audio_fed.set()
                return result

        monkeypatch.setattr("parello.core.live.LiveSession", TrackingLiveSession)
        lease = InferenceCoordinator().try_acquire("brief")
        try:
            with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
                ws.send_json({"type": "start", "sample_rate": 16_000})
                capture_ready = ws.receive_json()
                assert capture_ready["type"] == "capture_ready"
                ws.send_bytes(_pcm())
                assert ws.receive_json()["type"] == "ack"
                assert not worker_started.wait(0.05)
                lease.release()
                assert ws.receive_json()["type"] == "ready"
                assert audio_fed.wait(2), "the live worker did not replay committed audio"
                ws.send_json({"type": "stop", "mode": "transcribe"})
                result = ws.receive_json()
        finally:
            lease.release()

        assert result["type"] == "job"
        assert len(submitted) == 1
        assert client.app_state.live_active is False

    def test_file_upload_is_refused_while_a_live_session_is_active(self, client):
        client.app_state.live_active = True
        r = client.post("/api/jobs", files={"file": ("a.wav", b"x")}, data={"mode": "transcribe"})
        assert r.status_code == 409
        client.app_state.live_active = False

    def test_live_admission_waits_for_an_upload_already_in_progress(
        self, client, live_ready, monkeypatch, tmp_path
    ):
        from starlette.datastructures import UploadFile

        client.app_state.store._queue.queue.clear()
        upload_paused, resume_upload = threading.Event(), threading.Event()
        original_read = UploadFile.read

        async def slow_read(upload, size=-1):
            if upload.filename == "race.wav" and not upload_paused.is_set():
                upload_paused.set()
                await asyncio.to_thread(resume_upload.wait, 5)
            return await original_read(upload, size)

        monkeypatch.setattr(UploadFile, "read", slow_read)
        monkeypatch.setattr("parello.api.routes.jobs.audio.probe_duration", lambda _path: None)

        try:
            with ThreadPoolExecutor(max_workers=1) as pool:
                upload = pool.submit(
                    client.post,
                    "/api/jobs",
                    files={"file": ("race.wav", b"not audio")},
                    data={"mode": "transcribe"},
                )
                assert upload_paused.wait(5), "upload did not reach its slow read"

                with client.websocket_connect(
                    "/api/live", headers={"host": "127.0.0.1"}
                ) as ws:
                    ws.send_json({"type": "start", "sample_rate": 16_000})
                    message = ws.receive_json()

                assert message == {"type": "busy", "message": "A file is being added. Try again in a moment."}
        finally:
            resume_upload.set()

        response = upload.result(timeout=10)
        assert response.status_code == 400
        assert list((tmp_path / "in").glob("race*.wav")) == []

    def test_a_dropped_connection_leaves_no_orphan_job_or_file(self, client, live_ready, tmp_path):
        with client.websocket_connect("/api/live", headers=self.LOOPBACK) as ws:
            ws.send_json({"type": "start", "sample_rate": 16_000})
            assert ws.receive_json()["type"] == "capture_ready"
            ws.receive_json()
            ws.send_bytes(_pcm())
            assert ws.receive_json()["type"] == "ack"
            # exits without ever sending "stop" -- a plain disconnect

        assert client.app_state.live_active is False
        assert client.app_state.store.list() == []
        assert list((tmp_path / "in").glob("*.wav")) == []
        interrupted = client.app_state.recording_journal.list_sessions(statuses=("interrupted",))
        assert len(interrupted) == 1
        assert interrupted[0]["sources"][0]["committed_chunks"] == 1

    def test_a_foreign_host_header_is_refused_on_the_socket(self, client):
        from starlette.testclient import WebSocketDenialResponse

        with pytest.raises(WebSocketDenialResponse) as exc_info:
            with client.websocket_connect("/api/live", headers={"host": "evil.example.com"}):
                pass
        assert exc_info.value.status_code == 400


class TestDictionary:
    def test_add_and_list_a_plain_term(self, client):
        r = client.post("/api/dictionary", json={"term": "Kubernetes"})
        assert r.status_code == 201
        entry = r.json()
        assert entry["term"] == "Kubernetes"
        assert entry["expansion"] is None

        listed = client.get("/api/dictionary").json()["entries"]
        assert listed == [entry]

    def test_add_an_expansion_pair(self, client):
        r = client.post("/api/dictionary", json={"term": "k8s", "expansion": "Kubernetes"})
        assert r.status_code == 201
        assert r.json()["expansion"] == "Kubernetes"

    def test_empty_term_is_rejected(self, client):
        r = client.post("/api/dictionary", json={"term": "   "})
        assert r.status_code == 400

    def test_delete_removes_it(self, client):
        entry = client.post("/api/dictionary", json={"term": "Grafana"}).json()
        assert client.delete(f"/api/dictionary/{entry['id']}").status_code == 200
        assert client.get("/api/dictionary").json()["entries"] == []

    def test_deleting_an_unknown_id_is_404(self, client):
        assert client.delete("/api/dictionary/doesnotexist").status_code == 404

    def test_entries_feed_the_transcription_prompt(self, client, monkeypatch):
        client.post("/api/dictionary", json={"term": "Kubernetes"})
        client.post("/api/dictionary", json={"term": "k8s", "expansion": "Kubernetes"})

        store = client.app_state.store
        store._queue.queue.clear()  # never let the real worker pick this up
        monkeypatch.setattr("parello.api.routes.jobs.audio.probe_duration", lambda p: 1.0)

        r = client.post("/api/jobs", files={"file": ("clip.wav", b"x")},
                        data={"mode": "transcribe"})
        assert r.status_code == 201
        job = store.get(r.json()["id"])
        assert job.initial_prompt == "Kubernetes, k8s (Kubernetes)"


class TestInsights:
    def _add_done_job(self, store, *, mode, origin, duration, elapsed):
        job = jobs.new_job(source=Path("/tmp/x.wav"), filename="x.wav",
                           mode=mode, language="en", origin=origin)
        job.status, job.stage = "done", "done"
        job.duration = duration
        job.started_at = time.time() - elapsed
        job.finished_at = time.time()
        with store._lock:
            store._jobs[job.id] = job
            store._order.insert(0, job.id)
        return job

    def test_totals_and_breakdowns(self, client):
        store = client.app_state.store
        self._add_done_job(store, mode="transcribe", origin="upload", duration=60.0, elapsed=10.0)
        self._add_done_job(store, mode="both", origin="live", duration=120.0, elapsed=20.0)

        data = client.get("/api/insights").json()
        assert data["jobs_done"] == 2
        assert data["jobs_transcript_only"] == 1
        assert data["jobs_with_speakers"] == 1
        assert data["total_hours"] == round((60.0 + 120.0) / 3600, 1)
        assert data["avg_speed"] == 6.0  # both jobs run at 6x realtime
        assert data["origin"] == {"live": 1, "upload": 1}

    def test_daily_activity_includes_today_and_a_streak(self, client):
        store = client.app_state.store
        self._add_done_job(store, mode="transcribe", origin="upload", duration=10.0, elapsed=5.0)

        data = client.get("/api/insights").json()
        assert data["daily"][-1]["count"] == 1  # today, the last bucket
        assert data["streak"]["current"] >= 1
        assert data["streak"]["longest"] >= 1

    def test_empty_history_reports_zeros_not_errors(self, client):
        data = client.get("/api/insights").json()
        assert data["jobs_done"] == 0
        assert data["avg_speed"] is None
        assert data["streak"] == {"current": 0, "longest": 0}


class TestInsightsWeek:
    class _History:
        def __init__(self, items):
            self.items = items

        def list(self, query="", before=None, limit=25):
            return {"items": self.items, "next_cursor": None}

    def _dictation(self, days_ago, text, seconds):
        from datetime import datetime, timedelta, timezone
        when = datetime.now(timezone.utc) - timedelta(days=days_ago)
        return {"created_at": when.isoformat().replace("+00:00", "Z"), "final_text": text,
                "raw_text": text, "duration_s": seconds}

    def test_week_daily14_and_streak_count_dictations(self, client):
        from parello.api.routes.insights import compute
        store = client.app_state.store
        TestInsights()._add_done_job(store, mode="transcribe", origin="live", duration=3600.0, elapsed=10.0)
        history = self._History([
            self._dictation(0, "one two three", 30),
            self._dictation(1, "four five", 30),
            self._dictation(20, "old words here", 30),
        ])
        data = compute(store, history)
        assert data["week"]["dictation_words"] == 5
        assert data["week"]["wpm"] == 5
        assert data["week"]["transcribed_hours"] == 1.0
        assert (data["week"]["meetings"], data["week"]["imports"]) == (1, 0)
        assert len(data["daily14"]) == 14
        assert data["daily14"][-1]["dictation_words"] == 3
        assert data["daily14"][-1]["transcribed_minutes"] == 60.0
        assert data["streak"] == {"current": 2, "longest": 2}  # yesterday dictation + today

    def test_empty_history_and_short_audio(self, client):
        from parello.api.routes.insights import compute
        data = compute(client.app_state.store, self._History([]))
        assert data["week"]["dictation_words"] == 0 and data["week"]["wpm"] is None
        assert len(data["daily14"]) == 14
        short = compute(client.app_state.store, self._History([self._dictation(0, "a b", 10)]))
        assert short["week"]["wpm"] is None


class TestSpeakerCorrection:
    def edit_line(self, client, job, index, speaker):
        return client.post(f"/api/jobs/{job.id}/speakers/line", json={"index": index, "speaker": speaker})

    def test_reassigns_one_line_and_splits_turns(self, client, finished):
        out = Path(finished.out_dir)
        (out / "meeting.speakers.json").write_text(json.dumps({
            "audio": "meeting.wav", "speakers": ["Speaker 1"],
            "turns": [{"start": 0.0, "end": 4.0, "speaker": "Speaker 1"}]}), encoding="utf-8")
        r = self.edit_line(client, finished, 1, "Ben")   # utterance 2.5-4.0
        assert r.status_code == 200 and r.json()["speakers"] == ["Speaker 1", "Ben"]
        turns = json.loads((out / "meeting.speakers.json").read_text())["turns"]
        assert [(t["start"], t["end"], t["speaker"]) for t in turns] == [
            (0.0, 2.5, "Speaker 1"), (2.5, 4.0, "Ben")]
        assert "Ben: hi" in (out / "meeting.diarized.txt").read_text()
        assert "Ben" in (out / "meeting.rttm").read_text()
        assert "Ben: hi" in (out / "meeting.diarized.srt").read_text()
        assert client.get(f"/api/jobs/{finished.id}/transcript").json()["lines"][1]["index"] == 1

    def test_line_validation(self, client, finished):
        assert self.edit_line(client, finished, 9, "A").status_code == 400
        assert self.edit_line(client, finished, 0, "  ").status_code == 400
        assert self.edit_line(client, finished, 0, "x" * 61).status_code == 400

    def test_reset_restores_originals_saved_once(self, client, finished):
        out = Path(finished.out_dir)
        files = ["meeting.diarized.json", "meeting.speakers.json"]
        before = {n: (out / n).read_bytes() for n in files}
        assert client.get(f"/api/jobs/{finished.id}/transcript").json()["speaker_edits"] is False
        assert client.post(f"/api/jobs/{finished.id}/speakers/reset").status_code == 409
        client.post(f"/api/jobs/{finished.id}/speakers", json={"names": {"Speaker 1": "Anna"}})
        self.edit_line(client, finished, 1, "Anna")
        client.post(f"/api/jobs/{finished.id}/speakers",
                    json={"names": {"Anna": "Zed"}, "allow_merge": True})
        assert client.get(f"/api/jobs/{finished.id}/transcript").json()["speaker_edits"] is True
        names = [f["name"] for f in client.get(f"/api/jobs/{finished.id}").json()["outputs"]]
        assert not any(n.endswith(".original.json") for n in names)
        for n in files:   # first edit's copy survived the later edits
            assert (out / n.replace(".json", ".original.json")).read_bytes() == before[n]

        r = client.post(f"/api/jobs/{finished.id}/speakers/reset")
        assert r.status_code == 200 and r.json()["speakers"] == ["Speaker 1", "Speaker 2"]
        assert {n: (out / n).read_bytes() for n in files} == before
        assert not list(out.glob("*.original.json"))
        assert (out / "meeting.diarized.txt").read_text().startswith("Speaker 1: hello")
        assert client.get(f"/api/jobs/{finished.id}/transcript").json()["speaker_edits"] is False



class TestBriefTemplates:
    def _fake(self, monkeypatch, client, captured):
        from parello.llm.base import LLMResponse


        class Provider:
            model = "fake"

            def complete(self, system, user, json_mode=False, schema=None):
                captured.append(system)
                return LLMResponse(content='{"sections": [{"title": "Done", "items": ["Ann shipped it"]}]}')

        monkeypatch.setattr("parello.api.routes.brief.build_provider", lambda _s: Provider())

    def test_template_route_writes_sections_record_and_markdown(self, client, finished, monkeypatch):
        captured = []
        self._fake(monkeypatch, client, captured)
        r = client.post(f"/api/jobs/{finished.id}/brief", json={"template": "stand-up"})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["schema"] == "brief/sections-v1"
        assert [s["title"] for s in body["sections"]] == ["Done", "Planned", "Blockers"]
        assert body["sections"][0]["items"] == ["Ann shipped it"]
        assert "Write in English." in captured[0]   # transcript language "en"
        md = (Path(finished.out_dir) / "meeting.brief.md").read_text()
        assert md.startswith("# Stand-up") and "## Planned" in md

    def test_request_language_wins_over_the_saved_setting(self, client, finished, monkeypatch):
        captured = []
        self._fake(monkeypatch, client, captured)
        client.app_state.settings.set({"brief_language": "de"})
        client.post(f"/api/jobs/{finished.id}/brief", json={"template": "lecture", "language": "en"})
        assert client.get(f"/api/jobs/{finished.id}/brief").json()["language"] == "en"
        client.post(f"/api/jobs/{finished.id}/brief", json={"template": "lecture", "language": "auto"})
        assert "Write in English." in captured[0] and "Write in English." in captured[1]
        assert client.post(f"/api/jobs/{finished.id}/brief",
                           json={"template": "lecture", "language": "fr"}).status_code == 400

    def test_edited_protocol_uses_sections_and_default_protocol_the_rich_path(
            self, client, finished, monkeypatch):
        captured = []
        self._fake(monkeypatch, client, captured)
        assert client.post(f"/api/jobs/{finished.id}/brief").json()["schema"] == "brief/v1"
        client.put("/api/brief-templates/protocol", json={"name": "Meeting protocol", "prompt": "Be terse.\n\n## Done\nx"})
        body = client.post(f"/api/jobs/{finished.id}/brief").json()
        assert body["schema"] == "brief/sections-v1" and body["template"]["id"] == "protocol"
        assert "Additional instructions: Be terse." in captured[1]
        md = (Path(finished.out_dir) / "meeting.brief.md").read_text()
        assert md.startswith("# Meeting protocol")

    def test_language_pref_overrides_the_meeting_language(self, client, finished, monkeypatch):
        captured = []
        self._fake(monkeypatch, client, captured)
        client.app_state.settings.set({"brief_language": "de"})
        client.post(f"/api/jobs/{finished.id}/brief", json={"template": "lecture"})
        assert "Write in German." in captured[0]

    def test_auto_language_falls_back_to_the_text_language(self, client, finished, monkeypatch):
        # Parakeet reports no language; the job's text-derived language must still win over English.
        captured = []
        self._fake(monkeypatch, client, captured)
        path = Path(finished.out_dir) / "meeting.diarized.json"
        path.write_text(json.dumps({**json.loads(path.read_text()), "language": None}), encoding="utf-8")
        finished.detected_language, finished.transcript_language = None, "de"
        client.post(f"/api/jobs/{finished.id}/brief", json={"template": "lecture"})
        assert "Write in German." in captured[0]

    def test_unknown_template_is_404_and_no_body_means_protocol(self, client, finished, monkeypatch):
        captured = []
        self._fake(monkeypatch, client, captured)
        assert client.post(f"/api/jobs/{finished.id}/brief", json={"template": "nope"}).status_code == 404
        assert captured == []
        r = client.post(f"/api/jobs/{finished.id}/brief")
        assert r.status_code == 200 and r.json()["schema"] == "brief/v1"

    def test_template_crud_routes(self, client):
        listed = client.get("/api/brief-templates").json()["templates"]
        assert listed[0]["id"] == "protocol" and all(t["builtin"] for t in listed)
        created = client.post("/api/brief-templates", json={"name": "Retro", "prompt": "## Wins\ngood"})
        assert created.status_code == 201
        tid = created.json()["id"]
        assert client.put(f"/api/brief-templates/{tid}", json={"name": "Retro 2", "prompt": "## Wins"}
                          ).json()["name"] == "Retro 2"
        assert client.post("/api/brief-templates", json={"name": "", "prompt": "x"}).status_code == 400
        old = client.post("/api/brief-templates",
                          json={"name": "Old", "sections": [{"title": "Wins", "instruction": "good"}]})
        assert old.status_code == 201 and old.json()["prompt"].endswith("## Wins\ngood")
        edited = client.put("/api/brief-templates/stand-up", json={"name": "Daily", "prompt": "## Done"}).json()
        assert edited["builtin"] and edited["edited"] and edited["name"] == "Daily"
        assert client.delete("/api/brief-templates/stand-up").status_code == 400
        assert client.delete(f"/api/brief-templates/{tid}").status_code == 200
        assert client.delete(f"/api/brief-templates/{tid}").status_code == 404


def test_settings_file_from_the_api_provider_era_still_loads(tmp_path):
    from parello.api.stores.prefs import Prefs

    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"llm_provider": "api", "llm_api_model": "x/y",
                                "llm_local_model": "mine:1b"}), encoding="utf-8")
    loaded = Prefs(path).get()
    assert loaded["llm_local_model"] == "mine:1b"
    assert "llm_provider" not in loaded and "llm_api_model" not in loaded
