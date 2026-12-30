"""The streaming module: PCM/wav conversion and the session state machine.

No model ever runs here -- `_child_main` is swapped for a fake in
`tests/helpers.py` that speaks the same ready/partial/final protocol, the way
`test_jobs.py`'s TestCancellation swaps in a fake worker for JobStore.
"""

import time
import wave
import queue

import pytest

from parello.core import live


class FakeSession(live.LiveSession):
    """A LiveSession whose child is `helpers.fake_live_child` instead of the
    real parakeet-mlx worker."""

    def __init__(self, target, opts=None):
        super().__init__(opts)
        self._target = target

    def _start_child(self):
        proc = self._ctx.Process(target=self._target, args=(self._audio_q, self._out_q),
                                 daemon=True)
        proc.start()
        return proc


class TestAvailable:
    def test_is_a_bool(self):
        assert isinstance(live.available(), bool)


class TestRecording:
    def test_writes_a_readable_mono_16k_wav(self, tmp_path):
        import numpy as np

        path = tmp_path / "live.wav"
        rec = live.Recording(path, sample_rate=16_000)
        rec.append(np.zeros(16_000, dtype="float32"))          # 1s of silence
        rec.append(np.full(8_000, 0.5, dtype="float32"))        # 0.5s at half scale
        rec.close()

        assert rec.duration == pytest.approx(1.5, abs=1e-6)
        with wave.open(str(path), "rb") as w:
            assert w.getnchannels() == 1
            assert w.getsampwidth() == 2
            assert w.getframerate() == 16_000
            assert w.getnframes() == 24_000

    def test_clips_out_of_range_samples_instead_of_wrapping(self, tmp_path):
        import numpy as np

        path = tmp_path / "hot.wav"
        rec = live.Recording(path, sample_rate=16_000)
        rec.append(np.array([2.0, -2.0], dtype="float32"))
        rec.close()

        with wave.open(str(path), "rb") as w:
            raw = w.readframes(2)
        import struct
        first, second = struct.unpack("<hh", raw)
        assert first == 32767
        assert second == -32767


class Token:
    def __init__(self, text, start=None, end=None):
        self.text, self.start, self.end = text, start, end


class TestExtractText:
    """The two token lists live on the transcriber (StreamingParakeet); the
    AlignedResult it returns carries only the combined `.text`. Reading them
    off the result yields no draft at all, silently."""

    def test_takes_the_split_from_the_transcriber_not_the_result(self):
        class Transcriber:
            finalized_tokens = [Token("hello "), Token("world")]
            draft_tokens = [Token("...")]

        class Result:
            text = "hello world..."

        finalized, draft = live._extract_text(Transcriber(), Result())
        assert finalized == "hello world"
        assert draft == "..."

    def test_falls_back_to_the_result_text_when_the_lists_are_absent(self):
        class Transcriber:
            pass

        class Result:
            text = "  a plain sentence  "

        finalized, draft = live._extract_text(Transcriber(), Result())
        assert finalized == "a plain sentence"
        assert draft == ""

    def test_missing_draft_tokens_degrades_to_no_draft(self):
        class Transcriber:
            finalized_tokens = [Token("only this")]

        finalized, draft = live._extract_text(Transcriber(), object())
        assert finalized == "only this"
        assert draft == ""


class TestLiveSegments:
    def test_live_sentence_ids_stay_stable_when_provisional_tokens_commit(self):
        before = live._live_segments_from_tokens(
            [Token("Hello", 0.0, 0.3)],
            [Token(" world.", 0.3, 0.7)],
        )
        after = live._live_segments_from_tokens(
            [Token("Hello", 0.0, 0.3), Token(" world.", 0.3, 0.7)],
            [Token(" Next", 0.8, 1.0)],
        )

        assert before == [
            {"id": "live-0", "start": 0.0, "end": 0.7, "text": "Hello world.", "state": "provisional"},
        ]
        assert after == [
            {"id": "live-0", "start": 0.0, "end": 0.7, "text": "Hello world.", "state": "committed"},
            {"id": "live-1", "start": 0.8, "end": 1.0, "text": " Next", "state": "provisional"},
        ]

    def test_live_segments_split_multiple_sentences_inside_one_token(self):
        segments = live._live_segments_from_tokens(
            [Token("First sentence. Second sentence!", 0.0, 1.2)], [],
        )

        assert [segment["text"] for segment in segments] == ["First sentence.", " Second sentence!"]
        assert [segment["id"] for segment in segments] == ["live-0", "live-1"]

    def test_a_space_that_is_its_own_token_stays(self):
        """The model writes " $12." as four tokens: a lone space, "$", "12" and "."."""
        settled = [Token(text, n, n + 1) for n, text in enumerate([" It", " is", " ", "$", "12", ".", " ", "90", " days", ".", " In", " "])]

        segments = live._live_segments_from_tokens(settled, [])
        still_open = live._live_segments_from_tokens(settled, [Token("7", 12, 13)])

        assert [segment["text"] for segment in segments] == [" It is $12.", " 90 days.", " In"]
        assert [segment["start"] for segment in segments] == [0, 7, 10]
        assert still_open[-1] == {"id": "live-2", "start": 10, "end": 13, "text": " In 7", "state": "provisional"}


class TestOpenStream:
    def test_each_call_creates_a_fresh_model_stream_context(self):
        calls = []

        class Model:
            def transcribe_stream(self, context_size):
                context = object()
                calls.append((context_size, context))
                return context

        model = Model()
        first = live.open_stream(model)
        second = live.open_stream(model, context_size=(128, 128))

        assert first is not second
        assert calls[0][0] == live.DEFAULT_CONTEXT_SIZE
        assert calls[1][0] == (128, 128)


class TestSegmentsFromTokens:
    def test_builds_one_segment_with_word_timing(self):
        tokens = [Token("hi", 0.0, 0.4), Token("there", 0.4, 0.9)]
        segments = live._segments_from_tokens(tokens, "hi there", duration=1.0)
        assert len(segments) == 1
        seg = segments[0]
        assert seg["start"] == 0.0 and seg["end"] == 0.9
        assert seg["text"] == "hi there"
        assert [w["word"] for w in seg["words"]] == ["hi", "there"]

    def test_falls_back_to_a_single_untimed_segment_without_tokens(self):
        segments = live._segments_from_tokens(None, "just text", duration=2.5)
        assert segments == [{"id": 0, "start": 0.0, "end": 2.5, "text": "just text", "words": []}]

    def test_empty_text_yields_no_segments(self):
        assert live._segments_from_tokens(None, "   ", duration=1.0) == []


class TestChildContract:
    """`_child_main` talks to parakeet-mlx directly, so the shape of that call
    is only ever exercised against the real library. These pin the two things
    that were wrong the first time it ran for real."""

    def run_child(self, monkeypatch, chunks, *, benchmark_timing=False):
        """Drive _child_main in-process against a stand-in parakeet-mlx."""
        import queue as q_mod
        import sys
        import types
        from parello.core import models

        seen = {"added": [], "converted": []}

        mlx = types.ModuleType("mlx")
        core = types.ModuleType("mlx.core")

        class MXArray:
            def __init__(self, data): self.data = data

        def mx_array(data):
            seen["converted"].append(data)
            return MXArray(data)

        core.array = mx_array
        core.set_cache_limit = lambda _limit: None
        mlx.core = core
        monkeypatch.setitem(sys.modules, "mlx", mlx)
        monkeypatch.setitem(sys.modules, "mlx.core", core)
        monkeypatch.setattr(
            models, "resolve_inference_model", lambda _backend, _model: "/cached/parakeet",
            raising=False,
        )

        class Result:
            text = "settled provisional"

        class Transcriber:
            finalized_tokens = [Token("settled", 0.0, 1.0)]
            draft_tokens = [Token(" provisional", 1.0, 2.0)]

            def __enter__(self): return self
            def __exit__(self, *a): return False

            def add_audio(self, audio):
                assert isinstance(audio, MXArray), f"add_audio got {type(audio).__name__}"
                seen["added"].append(audio)

            @property
            def result(self): return Result()

        class Model:
            def transcribe_stream(self, context_size=None): return Transcriber()

        pk = types.ModuleType("parakeet_mlx")
        pk.from_pretrained = lambda name: Model()
        monkeypatch.setitem(sys.modules, "parakeet_mlx", pk)

        audio_q, out_q = q_mod.Queue(), q_mod.Queue()
        for c in chunks:
            audio_q.put(c)
        audio_q.put(None)
        live._child_main({
            "model": "some/model",
            "context_size": [256, 256],
            "benchmark_timing": benchmark_timing,
        }, audio_q, out_q)

        messages = []
        while not out_q.empty():
            messages.append(out_q.get())
        return seen, messages

    def test_audio_is_converted_before_it_reaches_add_audio(self, monkeypatch):
        """add_audio concatenates onto its own mx buffer and cannot take the
        numpy array that comes off the socket -- it fails inside mx.concat."""
        import numpy as np

        chunks = [np.zeros(4, dtype="float32"), np.ones(4, dtype="float32")]
        seen, messages = self.run_child(monkeypatch, chunks)

        assert len(seen["added"]) == 2
        assert len(seen["converted"]) == 2, "each chunk must go through mx.array"
        assert [kind for kind, _ in messages][:1] == ["ready"]

    def test_partials_carry_the_finalized_draft_split(self, monkeypatch):
        import numpy as np

        _, messages = self.run_child(monkeypatch, [np.zeros(4, dtype="float32")])
        partials = [p for kind, p in messages if kind == "partial"]
        assert partials, "a partial should follow every chunk"
        assert partials[0]["finalized"] == "settled"
        assert partials[0]["draft"] == "provisional"
        assert partials[0]["chunk_sequence"] == 1
        assert partials[0]["audio_processed_s"] == pytest.approx(4 / 16_000)
        assert partials[0]["emitted_monotonic_s"] > 0

    def test_benchmark_timing_reports_monotonic_chunk_positions(self, monkeypatch):
        import numpy as np

        monkeypatch.setattr(live, "_peak_rss_bytes", lambda: 9876, raising=False)
        _, messages = self.run_child(
            monkeypatch,
            [np.zeros(4, dtype="float32"), np.zeros(8, dtype="float32")],
            benchmark_timing=True,
        )
        partials = [payload for kind, payload in messages if kind == "partial"]

        assert [payload["chunk_sequence"] for payload in partials] == [1, 2]
        assert [payload["audio_processed_s"] for payload in partials] == pytest.approx([
            4 / 16_000,
            12 / 16_000,
        ])
        assert all(payload["emitted_monotonic_s"] > 0 for payload in partials)
        assert partials[1]["emitted_monotonic_s"] >= partials[0]["emitted_monotonic_s"]
        final = [payload for kind, payload in messages if kind == "final"]
        assert final[0]["worker_peak_rss_bytes"] == 9876

    def test_partial_segments_are_sent_as_deltas(self, monkeypatch):
        import numpy as np

        _, messages = self.run_child(
            monkeypatch,
            [np.zeros(4, dtype="float32"), np.zeros(4, dtype="float32")],
        )
        partials = [payload for kind, payload in messages if kind == "partial"]

        assert partials[0]["replace_from"] == 0
        assert partials[0]["segments"]
        assert partials[1]["replace_from"] == len(partials[0]["segments"])
        assert partials[1]["segments"] == []

    def test_processed_audio_uses_capture_timeline_after_a_gap(self, monkeypatch):
        import numpy as np

        _, messages = self.run_child(
            monkeypatch,
            [(np.zeros(4, dtype="float32"), 0.1), (np.zeros(4, dtype="float32"), 10.1)],
        )
        partials = [payload for kind, payload in messages if kind == "partial"]

        assert [payload["audio_processed_s"] for payload in partials] == pytest.approx([0.1, 10.1])

    def test_the_final_payload_includes_the_provisional_tail(self, monkeypatch):
        """Whatever is still draft when the audio stops is as final as it gets,
        so it belongs in the saved text rather than being dropped."""
        import numpy as np

        _, messages = self.run_child(monkeypatch, [np.zeros(4, dtype="float32")])
        final = [p for kind, p in messages if kind == "final"]
        assert final and final[0]["text"] == "settled provisional"
        assert final[0]["segments"][0]["text"] == "settled provisional"
        assert [w["word"] for w in final[0]["segments"][0]["words"]] == ["settled", "provisional"]

    def test_missing_model_fails_before_the_remote_parakeet_loader(self, monkeypatch):
        import queue
        import sys
        import types

        def unavailable(*_args, **_kwargs):
            raise RuntimeError("Prepare this model in Settings before live transcription.")

        def forbidden(_model):
            pytest.fail("missing live model reached network-capable loader")

        monkeypatch.setattr("parello.core.models.resolve_inference_model", unavailable, raising=False)
        pk = types.ModuleType("parakeet_mlx")
        pk.from_pretrained = forbidden
        monkeypatch.setitem(sys.modules, "parakeet_mlx", pk)
        audio_q, out_q = queue.Queue(), queue.Queue()

        live._run_child({"model": "mlx-community/parakeet-tdt-0.6b-v3"}, audio_q, out_q)

        kind, message = out_q.get_nowait()
        assert kind == "error"
        assert "prepare" in message.lower()

    @pytest.mark.parametrize(("breaks", "message"), [
        ("load", "Live text could not start."), ("stream", "Live text stopped."),
    ])
    def test_a_model_that_breaks_is_said_in_plain_words(self, monkeypatch, breaks, message):
        import queue
        import sys
        import types

        def load(_model):
            if breaks == "load":
                raise RuntimeError("[metal::malloc] technical detail")
            return object()

        def broken_stream(*_args, **_kwargs):
            raise RuntimeError("[metal::malloc] technical detail")

        monkeypatch.setattr("parello.core.models.resolve_inference_model", lambda *_args: "/cached/parakeet")
        for name in ("mlx", "mlx.core", "parakeet_mlx"):
            monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
        sys.modules["mlx"].core = sys.modules["mlx.core"]
        sys.modules["mlx.core"].set_cache_limit = lambda _limit: None
        sys.modules["parakeet_mlx"].from_pretrained = load
        monkeypatch.setattr(live, "open_stream", broken_stream)
        audio_q, out_q = queue.Queue(), queue.Queue()

        live._run_child({"model": "mlx-community/parakeet-tdt-0.6b-v3"}, audio_q, out_q)

        assert list(out_q.queue)[-1] == ("error", message)


class TestOutputQueue:
    def test_bounded_output_queue_replaces_stale_partials_and_keeps_control_messages(self):
        out = queue.Queue(maxsize=3)
        out.put_nowait(("partial", {"chunk_sequence": 1}))
        out.put_nowait(("ready", {"backend": "parakeet"}))
        out.put_nowait(("partial", {"chunk_sequence": 2}))

        live._put_partial_snapshot(out, {"chunk_sequence": 3})

        assert [out.get_nowait(), out.get_nowait()] == [
            ("ready", {"backend": "parakeet"}),
            ("partial", {"chunk_sequence": 3}),
        ]

    def test_replacing_queued_deltas_promotes_the_newest_partial_to_a_full_snapshot(self):
        out = queue.Queue(maxsize=2)
        out.put_nowait(("partial", {"replace_from": 0, "segments": [{"text": "old"}]}))
        out.put_nowait(("partial", {"replace_from": 1, "segments": [{"text": "new"}]}))
        delta = {"replace_from": 2, "segments": [{"text": "tail"}]}
        full = {"replace_from": 0, "segments": [{"text": "complete"}]}

        live._put_partial_snapshot(out, delta, full_payload=full)

        assert out.get_nowait() == ("partial", full)

    def test_live_session_output_queue_stays_bounded(self):
        session = live.LiveSession()
        try:
            for sequence in range(session._out_q._maxsize):
                session._out_q.put_nowait(("partial", {"chunk_sequence": sequence}))
            with pytest.raises(queue.Full):
                session._out_q.put_nowait(("partial", {"chunk_sequence": 99}))
        finally:
            session.cancel()


class TestStartBudget:
    def test_start_uses_the_model_load_budget_without_download_wait(self, monkeypatch):
        import helpers

        monkeypatch.setattr(live, "START_TIMEOUT", 0.2)
        session = FakeSession(helpers.fake_live_child_silent)
        monkeypatch.setattr(
            session, "needs_download",
            lambda: pytest.fail("live inference must not select a download wait budget"),
            raising=False,
        )
        began = time.monotonic()
        with pytest.raises(TimeoutError):
            session.start()
        wait = time.monotonic() - began
        session.cancel()

        assert wait < 1.0

    def test_an_explicit_timeout_still_wins(self, monkeypatch):
        import helpers

        session = FakeSession(helpers.fake_live_child_silent)
        began = time.monotonic()
        with pytest.raises(TimeoutError):
            session.start(timeout=0.2)
        assert time.monotonic() - began < 1.0
        session.cancel()


class TestLiveSession:
    """State machine: start -> feed -> stop, driven against a fake child."""

    def test_start_blocks_until_ready_and_returns_backend_info(self):
        import helpers

        session = FakeSession(helpers.fake_live_child)
        try:
            ready = session.start(timeout=10.0)
            assert ready == {"backend": "parakeet", "model": "fake-model"}
        finally:
            session.cancel()

    def test_feed_and_stop_round_trip_the_chunk_count(self):
        import helpers
        import numpy as np

        session = FakeSession(helpers.fake_live_child)
        session.start(timeout=10.0)
        for _ in range(3):
            session.feed(np.zeros(4000, dtype="float32"))
        final = session.stop(timeout=10.0)
        assert final["text"] == "heard 3 chunks"
        assert final["segments"][0]["text"] == "heard 3 chunks"

    def test_stop_cleans_up_when_the_full_audio_queue_cannot_accept_its_sentinel(self, monkeypatch):
        session = live.LiveSession()

        class StalledProcess:
            alive = True

            def is_alive(self):
                return self.alive

            def terminate(self):
                self.alive = False

            def join(self, _timeout=None):
                return None

            def kill(self):
                self.alive = False

        process = StalledProcess()
        session._proc = process

        def full_queue(*_args, **_kwargs):
            raise queue.Full

        monkeypatch.setattr(session._audio_q, "put", full_queue)
        began = time.monotonic()
        with pytest.raises(RuntimeError, match="did not accept Stop"):
            session.stop(timeout=0.05)

        assert time.monotonic() - began < 1.0
        assert not process.is_alive()
        assert session._queues_disposed

    def test_poll_drains_partials_without_blocking(self):
        import helpers
        import numpy as np

        session = FakeSession(helpers.fake_live_child)
        session.start(timeout=10.0)
        session.feed(np.zeros(1000, dtype="float32"))

        deadline = time.time() + 10
        seen = []
        while not seen and time.time() < deadline:
            seen = session.poll()
            if not seen:
                time.sleep(0.02)
        session.stop(timeout=10.0)

        assert any(kind == "partial" for kind, _ in seen)

    def test_start_raises_when_the_child_reports_an_error(self):
        import helpers

        session = FakeSession(helpers.fake_live_child_error)
        with pytest.raises(RuntimeError, match="could not load"):
            session.start(timeout=10.0)
        assert session._proc is not None and not session._proc.is_alive()
        assert session._queues_disposed

    def test_start_raises_when_the_child_dies_before_ready(self):
        import helpers

        session = FakeSession(helpers.fake_live_child_crashes)
        with pytest.raises(RuntimeError, match="Live text could not start"):
            session.start(timeout=10.0)

    def test_cancel_does_not_hang_on_a_session_that_never_started(self):
        session = FakeSession(lambda *a: None)
        session.cancel()   # must not raise even though _proc is None

    def test_cancel_kills_a_busy_child_promptly(self):
        """Cancelling must terminate, not wait out the grace period first --
        a dropped socket cleans up through here, and so does a model download
        nobody is waiting for any more."""
        import helpers

        session = FakeSession(helpers.fake_live_child_silent)
        session._proc = session._start_child()

        began = time.monotonic()
        session.cancel()
        assert time.monotonic() - began < live.TERMINATE_GRACE, "cancel waited out the grace period"

    def test_cancelled_session_with_queued_audio_does_not_hold_process_exit(self):
        import subprocess
        import sys
        from pathlib import Path

        repo = Path(__file__).parents[1]
        program = f"""
import sys
sys.path.insert(0, {str(repo / 'backend')!r})
sys.path.insert(0, {str(repo / 'tests')!r})
from parello.core import live
import helpers
session = live.LiveSession()
child = session._ctx.Process(
    target=helpers.fake_live_child_silent,
    args=(session._audio_q, session._out_q),
    daemon=True,
)
child.start()
session._proc = child
for _ in range(8):
    session.feed(b"x" * 1024 * 1024)
session.cancel()
print("cancel returned", flush=True)
"""

        completed = subprocess.run(
            [sys.executable, "-c", program],
            cwd=repo,
            capture_output=True,
            text=True,
            timeout=5,
            check=True,
        )

        assert "cancel returned" in completed.stdout
