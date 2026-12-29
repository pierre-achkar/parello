"""Top-level helpers for tests that spawn a real subprocess.

`multiprocessing`'s spawn start method pickles the target by module and name, so
it has to live in an importable module rather than inside a test function.
"""

import os
import stat
import time


def shown_in_finder(folder):
    """What Finder shows of a folder. Only macOS knows this mark."""
    return sorted(p.name for p in folder.iterdir() if not p.stat().st_flags & stat.UF_HIDDEN)


def chatty(q, marker):
    """Stream messages with no pause, forever.

    This is the case the job loop used to get wrong: cancellation was only
    noticed when the message queue went idle, so a backend that logs steadily
    could not be cancelled at all.
    """
    marker.write_text("started")
    while True:
        q.put(("log", "still working"))
        time.sleep(0.001)


def crash_hard(q):
    """Die the way a segfault in a Metal kernel does: no result, no exception."""
    q.put(("log", "about to die"))
    os._exit(139)


def crash_after_transcription(q, out_dir):
    import json
    from pathlib import Path

    marker = Path(out_dir) / ".recovery" / "speech.json"
    marker.parent.mkdir(parents=True)
    marker.write_text(json.dumps({
        "speakers": [], "detected_language": "en", "duration": 1.0,
        "outputs": [{"name": "a.txt", "size": 20}], "speaker_labels_failed": True,
    }))
    (marker.parent.parent / "a.txt").write_text("completed transcript")
    os._exit(139)


def models_then_done(q):
    """Report resolved models before finishing, the way `_do_work` does."""
    q.put(("models", {"asr_backend": "parakeet",
                      "asr_model": "mlx-community/parakeet-tdt-0.6b-v3",
                      "diarization_model": None}))
    q.put(("done", {"speakers": [], "detected_language": "en", "duration": 1.0,
                    "outputs": []}))


def fake_live_child(audio_q, out_q):
    """Stand in for live._child_main: same ready/partial/final protocol, no
    model. Counts the chunks it is fed and echoes that back as the transcript,
    so a test can assert the session actually delivered the audio."""
    out_q.put(("ready", {"backend": "parakeet", "model": "fake-model"}))
    seen = 0
    while True:
        chunk = audio_q.get()
        if chunk is None:
            break
        seen += 1
        out_q.put(("partial", {"finalized": f"chunk {seen}", "draft": "", "elapsed": 0.1 * seen}))
    out_q.put(("final", {"backend": "parakeet", "model": "fake-model",
                         "text": f"heard {seen} chunks",
                         "segments": [{"id": 0, "start": 0.0, "end": 1.0,
                                      "text": f"heard {seen} chunks", "words": []}],
                         "elapsed": 0.1 * seen}))


def fake_live_child_crashes(audio_q, out_q):
    """A live worker that dies before ever reporting ready."""
    os._exit(139)


def fake_live_child_error(audio_q, out_q):
    """A live worker whose model fails to load."""
    out_q.put(("error", "could not load the model"))


def fake_live_child_silent(audio_q, out_q):
    """A live worker that stays alive but never reports ready -- what a long
    model download looks like from the parent's side."""
    time.sleep(30)
