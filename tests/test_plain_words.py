"""Sentences that reach people: plain words, and each one names the next step."""

from __future__ import annotations

import errno
import logging
import queue

import pytest

from parello.core import audio
from parello.core.inference import BusyError
from parello.jobs import worker


@pytest.mark.parametrize("owner, first", [
    ("live", "A recording is running."),
    ("file", "Parello is transcribing a recording."),
    ("transcribe", "Parello is transcribing a recording."),
    ("diarize", "Parello is transcribing a recording."),
    ("dictation", "A dictation is running."),
    ("brief", "Parello is writing a brief."),
    ("polish", "Parello is polishing a transcript."),
    ("model-load", "The local AI model is loading."),
    ("model-removal", "Parello is busy with another task."),
    (None, "Parello is busy with another task."),
])
def test_busy_names_the_reason(owner, first):
    assert str(BusyError(owner)) == f"{first} Try again when it is finished."


@pytest.mark.parametrize("error, expected", [
    (OSError(errno.ENOSPC, "No space left on device"),
     "There is not enough free disk space. Free some space, then try again."),
    (OSError(errno.EACCES, "denied"), "[Errno 13] denied"),
])
def test_a_full_disk_is_said_in_plain_words(monkeypatch, error, expected):
    def fail(spec, q):
        raise error

    monkeypatch.setattr(worker, "_do_work", fail)
    log = logging.getLogger("parello")
    saved = log.handlers[:], log.level, log.propagate
    q: queue.Queue = queue.Queue()
    try:
        worker._child_main({}, q)
    finally:
        log.handlers[:], log.level, log.propagate = saved
    assert list(q.queue)[-1] == ("error", expected)


def test_missing_audio_tools_ask_for_a_reinstall(monkeypatch):
    monkeypatch.setattr(audio.shutil, "which", lambda _name: None)
    monkeypatch.setattr(audio, "_SYSTEM_BINARY_DIRS", ())
    for require in (audio.require_ffmpeg, audio.require_ffprobe):
        with pytest.raises(RuntimeError) as caught:
            require()
        assert str(caught.value) == "Parello’s audio tools are missing. Reinstall Parello."
