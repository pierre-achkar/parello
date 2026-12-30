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


RATE = 16_000


def sound(*parts):
    """(seconds, level) pairs as one sound. Every level stands for a word of its own, 0 is a pause."""
    import numpy as np

    return np.concatenate([np.full(round(seconds * RATE), level, dtype="float32") for seconds, level in parts])


def words_in(samples):
    """What a perfect speech model hears in `sound`: every word a sentence, timed from the start of the piece."""
    import numpy as np

    edges = [0, *(np.flatnonzero(np.diff(samples)) + 1), len(samples)]
    return [Token(f" word{samples[start] * 1000:.0f}.", start / RATE, end / RATE)
            for start, end in zip(edges, edges[1:]) if samples[start]]


class TestLiveText:
    """Live text reads whole pieces that are cut at the pauses, as the finished transcript does."""

    def test_every_word_comes_once_at_its_time_and_settled_words_stay(self):
        levels = [0.1 + n / 100 for n in range(40)]
        talk = sound(*(part for level in levels for part in ((1.3, level), (0.5, 0))))
        text, settled = live.LiveText(words_in), []
        for start in range(0, len(talk), RATE):
            text.add_audio(talk[start:start + RATE])
            assert text.finalized_tokens[:len(settled)] == settled
            settled = list(text.finalized_tokens)

        heard = text.finalized_tokens + text.draft_tokens
        assert [token.text for token in heard] == [f" word{level * 1000:.0f}." for level in levels]
        assert [token.start for token in heard] == pytest.approx([n * 1.8 for n in range(40)], abs=0.001)
        assert [token.end for token in heard] == pytest.approx([n * 1.8 + 1.3 for n in range(40)], abs=0.001)
        assert len(settled) > 35

    def test_someone_who_never_pauses_is_read_in_pieces_too(self):
        lengths = []

        def read(samples):
            lengths.append(len(samples) / RATE)
            return words_in(samples)

        text = live.LiveText(read)
        for _ in range(90):
            text.add_audio(sound((1, 0.2)))

        assert max(lengths) <= 21

    def test_a_silent_room_is_not_read(self):
        """The model invents whole sentences from room noise."""
        text = live.LiveText(lambda _samples: [Token(" invented", 0.0, 1.0)])
        for _ in range(30):
            text.add_audio(sound((1, 0.001)))
        assert text.finalized_tokens + text.draft_tokens == []

        text.add_audio(sound((1, 0.1)))
        assert [token.text for token in text.draft_tokens] == [" invented"]

    def test_a_beginning_too_short_for_the_model_waits_for_more(self):
        text = live.LiveText(words_in)
        text.add_audio(sound((0.1, 0.1)))
        assert text.draft_tokens == []

        text.add_audio(sound((0.4, 0.1)))
        assert [(token.text, token.start, token.end) for token in text.draft_tokens] == [(" word100.", 0.0, 0.5)]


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

    def test_a_period_inside_a_number_does_not_end_the_line(self):
        tokens = [Token(text, n, n + 1) for n, text in enumerate([" It", " is", " ", "3", ".", "5", " million", ".", " Good", "."])]

        segments = live._live_segments_from_tokens(tokens, [])

        assert [segment["text"] for segment in segments] == [" It is 3.5 million.", " Good."]


class TestChildContract:
    """`_child_main` talks to parakeet-mlx directly, so the shape of that call
    is only ever exercised against the real library."""

    # One settled word, a pause, and one that is still open.
    TALK = ((4, 0.1), (0.6, 0), (0.4, 0.2))

    def run_child(self, monkeypatch, chunks, *, benchmark_timing=False):
        """Drive _child_main in-process against a stand-in parakeet-mlx."""
        import queue as q_mod
        import sys
        import types
        from parello.core import models

        mlx, core = types.ModuleType("mlx"), types.ModuleType("mlx.core")

        class MXArray:
            def __init__(self, data): self.data = data

        core.array = MXArray
        core.set_cache_limit = lambda _limit: None
        mlx.core = core
        monkeypatch.setitem(sys.modules, "mlx", mlx)
        monkeypatch.setitem(sys.modules, "mlx.core", core)
        monkeypatch.setattr(
            models, "resolve_inference_model", lambda _backend, _model: "/cached/parakeet",
            raising=False,
        )

        class Model:
            preprocessor_config = "the model's own"

            def generate(self, mel): return [types.SimpleNamespace(tokens=words_in(mel))]

        def get_logmel(samples, config):
            assert isinstance(samples, MXArray), f"the library got {type(samples).__name__}"
            assert config == Model.preprocessor_config
            return samples.data

        pk, pk_audio = types.ModuleType("parakeet_mlx"), types.ModuleType("parakeet_mlx.audio")
        pk.from_pretrained = lambda name: Model()
        pk_audio.get_logmel = get_logmel
        monkeypatch.setitem(sys.modules, "parakeet_mlx", pk)
        monkeypatch.setitem(sys.modules, "parakeet_mlx.audio", pk_audio)

        audio_q, out_q = q_mod.Queue(), q_mod.Queue()
        for c in chunks:
            audio_q.put(c)
        audio_q.put(None)
        live._child_main({
            "model": "some/model",
            "benchmark_timing": benchmark_timing,
        }, audio_q, out_q)

        messages = []
        while not out_q.empty():
            messages.append(out_q.get())
        return messages

    def test_partials_carry_the_finalized_draft_split(self, monkeypatch):
        messages = self.run_child(monkeypatch, [sound(*self.TALK)])
        assert [kind for kind, _ in messages] == ["ready", "partial", "final"]
        partial = messages[1][1]
        assert partial["finalized"] == "word100."
        assert partial["draft"] == "word200."
        assert partial["chunk_sequence"] == 1
        assert partial["audio_processed_s"] == pytest.approx(5)
        assert partial["emitted_monotonic_s"] > 0

    def test_benchmark_timing_reports_monotonic_chunk_positions(self, monkeypatch):
        import numpy as np

        monkeypatch.setattr(live, "_peak_rss_bytes", lambda: 9876, raising=False)
        messages = self.run_child(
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

        messages = self.run_child(
            monkeypatch,
            [sound(*self.TALK), sound((1, 0))],
        )
        partials = [payload for kind, payload in messages if kind == "partial"]

        assert partials[0]["replace_from"] == 0
        assert partials[0]["segments"]
        assert partials[1]["replace_from"] == len(partials[0]["segments"])
        assert partials[1]["segments"] == []

    def test_processed_audio_uses_capture_timeline_after_a_gap(self, monkeypatch):
        import numpy as np

        messages = self.run_child(
            monkeypatch,
            [(np.zeros(4, dtype="float32"), 0.1), (np.zeros(4, dtype="float32"), 10.1)],
        )
        partials = [payload for kind, payload in messages if kind == "partial"]

        assert [payload["audio_processed_s"] for payload in partials] == pytest.approx([0.1, 10.1])

    def test_the_saved_text_keeps_its_lines_and_the_provisional_tail(self, monkeypatch):
        """Whatever is still draft when the audio stops is as final as it gets,
        so it belongs in the saved text rather than being dropped."""
        messages = self.run_child(monkeypatch, [sound(*self.TALK)])
        final = messages[-1][1]
        assert final["text"] == "word100. word200."
        assert [(s["start"], s["end"], s["text"].strip(), s["state"]) for s in final["segments"]] == [
            (0, 4, "word100.", "committed"), (4.6, 5, "word200.", "committed"),
        ]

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
        ("load", "Live text could not start."), ("read", "Live text stopped."),
    ])
    def test_a_model_that_breaks_is_said_in_plain_words(self, monkeypatch, breaks, message):
        import queue
        import sys
        import types

        def load(_model):
            if breaks == "load":
                raise RuntimeError("[metal::malloc] technical detail")
            return types.SimpleNamespace(preprocessor_config=None)

        def broken_read(*_args):
            raise RuntimeError("[metal::malloc] technical detail")

        monkeypatch.setattr("parello.core.models.resolve_inference_model", lambda *_args: "/cached/parakeet")
        for name in ("mlx", "mlx.core", "parakeet_mlx", "parakeet_mlx.audio"):
            monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
        sys.modules["mlx"].core = sys.modules["mlx.core"]
        sys.modules["mlx.core"].set_cache_limit = lambda _limit: None
        sys.modules["mlx.core"].array = list
        sys.modules["parakeet_mlx"].from_pretrained = load
        sys.modules["parakeet_mlx.audio"].get_logmel = broken_read
        audio_q, out_q = queue.Queue(), queue.Queue()
        audio_q.put(sound((1, 0.1)))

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
