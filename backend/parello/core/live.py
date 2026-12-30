"""Streaming speech-to-text for the live-recording path.

Live transcription uses `parakeet-mlx`, a streaming TDT model with an
explicit `transcribe_stream` API, rather than the pause-aligned batch path in
`asr.py`. This module owns
that path end to end and is never touched by `pipeline.py` or `asr.py` --
when a live recording stops, its audio is handed to the *existing* pipeline
for the accurate transcript. What lives here only produces the draft text a
person watches while they talk, kept afterwards as `<stem>.live.json`
provenance, never as the final answer.

The model runs in a spawned subprocess for the same two reasons `jobs.py`
spawns one: a native crash must not take the server down, and terminating a
process is the only reliable way to stop a blocking C-extension call. Kept
entirely out of `JobStore`'s queue on purpose -- a live session is long-lived
and interactive, not a one-shot heavy job.
"""

from __future__ import annotations

import logging
import multiprocessing as mp
import os
import queue
import re
import time
import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from .inference import close_duplicate_handle

from . import asr, audio, catalog

log = logging.getLogger(__name__)

DEFAULT_LIVE_MODEL = "mlx-community/parakeet-tdt-0.6b-v3"
DEFAULT_CONTEXT_SIZE = (256, 256)
# How much audio the client batches per message. Every message re-encodes the
# retained context, so this is the dominant cost -- and the model gets that
# much less to condition on. Measured against a reference transcript of the same
# 40 s clip: at 0.25 s the decode costs 1.13 s per second of speech (it can
# never catch up, so the lag grows for as long as you talk) and lands 0.46
# similarity; at 1 s it costs 0.24 and lands 0.60. Raise it further and text
# only arrives in longer, later bursts.
CHUNK_SECONDS = 1.0
START_TIMEOUT = 120.0         # loading cached weights off disk
STOP_TIMEOUT = 30.0
CHILD_POLL = 0.5
TERMINATE_GRACE = 5.0
LIVE_AUDIO_QUEUE_CHUNKS = 16
LIVE_OUTPUT_QUEUE_MESSAGES = 8


def _put_partial_snapshot(out_q, payload: dict, *, full_payload: dict | None = None) -> None:
    """Keep only the newest replaceable partial when the bounded pipe is full."""
    message = ("partial", payload)
    try:
        out_q.put_nowait(message)
        return
    except queue.Full:
        pass
    preserved = []
    while True:
        try:
            previous = out_q.get_nowait()
        except queue.Empty:
            break
        if not isinstance(previous, tuple) or not previous or previous[0] != "partial":
            preserved.append(previous)
    for previous in preserved:
        try:
            out_q.put_nowait(previous)
        except queue.Full:
            break
    replacement = ("partial", full_payload if full_payload is not None else payload)
    try:
        out_q.put_nowait(replacement)
    except queue.Full:
        pass


def _live_segment_delta(previous: list[dict], current: list[dict]) -> tuple[int, list[dict]]:
    """Return the first changed segment and only the suffix the client replaces."""
    common = 0
    while common < min(len(previous), len(current)) and previous[common] == current[common]:
        common += 1
    return common, current[common:]


def available() -> bool:
    return asr.module_available("parakeet_mlx")


def _peak_rss_bytes() -> int:
    """Return this worker's process high-water RSS in bytes."""
    import platform
    import resource

    peak = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return peak if platform.system() == "Darwin" else peak * 1024


@dataclass
class LiveOptions:
    """Everything the streaming backend reads off `opts`."""

    model: str = DEFAULT_LIVE_MODEL
    context_size: tuple[int, int] = DEFAULT_CONTEXT_SIZE
    chunk_seconds: float = CHUNK_SECONDS
    benchmark_timing: bool = False


# --- the recording -----------------------------------------------------

class Recording:
    """Incrementally writes captured PCM to a 16 kHz mono wav file.

    A plain stdlib `wave` writer, not `audio.decode`'s ffmpeg path: capture
    already arrives as raw PCM from the browser, so there is nothing to decode
    -- only to persist, chunk by chunk, as it comes in.
    """

    def __init__(self, path: Path, sample_rate: int = audio.SAMPLE_RATE):
        self.path = path
        self.sample_rate = sample_rate
        self._frames = 0
        self._wav = wave.open(str(path), "wb")
        self._wav.setnchannels(1)
        self._wav.setsampwidth(2)
        self._wav.setframerate(sample_rate)

    def append(self, pcm) -> None:
        """`pcm` is float32 mono in [-1, 1]."""
        import numpy as np

        clipped = np.clip(pcm, -1.0, 1.0)
        ints = (clipped * 32767.0).astype(np.int16)
        self._wav.writeframes(ints.tobytes())
        self._frames += len(ints)

    @property
    def duration(self) -> float:
        return self._frames / self.sample_rate

    def close(self) -> Path:
        self._wav.close()
        return self.path


# --- the child process ---------------------------------------------------

def _extract_text(transcriber, result) -> tuple[str, str]:
    """Split a streaming session into settled and provisional text.

    The two token lists hang off the *transcriber* (`StreamingParakeet`), not
    off the `AlignedResult` it hands back -- that only carries the combined
    `.text`. Reading them from the result instead silently yields no draft at
    all, so the split is taken from the transcriber and the result is only the
    fallback, which also keeps a version bump degrading to "no draft" rather
    than crashing the child.
    """
    finalized = getattr(transcriber, "finalized_tokens", None)
    draft = getattr(transcriber, "draft_tokens", None)
    if finalized is not None or draft is not None:
        return _tokens_to_text(finalized), _tokens_to_text(draft)
    return (getattr(result, "text", "") or "").strip(), ""


def _tokens_to_text(tokens) -> str:
    if not tokens:
        return ""
    parts = [getattr(tok, "text", None) or str(tok) for tok in tokens]
    return "".join(parts).strip()


def _live_segments_from_tokens(finalized_tokens, draft_tokens, *, finalized_text="", draft_text=""):
    """Return stable, timestamped sentence snapshots with explicit state."""
    segments = []
    current_text: list[str] = []
    current_start = None
    current_end = None
    current_state = "committed"

    def flush() -> None:
        nonlocal current_text, current_start, current_end, current_state
        text = "".join(current_text)
        if text.strip():
            segments.append({
                "id": f"live-{len(segments)}",
                "start": round(float(current_start), 3) if current_start is not None else None,
                "end": round(float(current_end), 3) if current_end is not None else None,
                "text": text,
                "state": current_state,
            })
        current_text = []
        current_start = current_end = None
        current_state = "committed"

    def append_text(text: str, start, end, state: str) -> None:
        nonlocal current_start, current_end, current_state
        # Sentence-sized segments let the reader window long transcripts
        # without rebuilding every token bubble on each partial update.
        for piece in re.split(r"(?<=[.!?])(?=\s|$)", text):
            if not piece:
                continue
            if not current_text:
                current_start = start
            if state == "provisional":
                current_state = "provisional"
            current_text.append(piece)
            if end is not None:
                current_end = end
            if re.search(r"[.!?]\s*$", piece):
                flush()

    found_tokens = False
    space = ""  # can be a token of its own, for example before "$12"; it goes with the next one
    for tokens, state in (
        (finalized_tokens or [], "committed"),
        (draft_tokens or [], "provisional"),
    ):
        for token in tokens:
            text = getattr(token, "text", None) or str(token)
            if not text.strip():
                space = text
                continue
            found_tokens = True
            append_text(space + text, getattr(token, "start", None), getattr(token, "end", None), state)
            space = ""
    if not found_tokens:
        # Older streaming-library versions may provide only the text snapshot.
        append_text(finalized_text or "", None, None, "committed")
        append_text(draft_text or "", None, None, "provisional")
    flush()
    return segments


def open_stream(model, context_size=DEFAULT_CONTEXT_SIZE):
    """Create a fresh Parakeet streaming context for one utterance.

    The model owns reusable weights; this context owns one recording's token
    state. Desktop dictation uses the same boundary so consecutive sessions
    cannot inherit finalized or provisional tokens from one another.
    """
    return model.transcribe_stream(context_size=context_size)


def _segments_from_tokens(tokens, fallback_text: str, duration: float) -> list[dict]:
    """One best-effort segment for the live draft -- the real segmentation
    comes from the final pass that follows. Word timing is kept when the
    backend provides it, since the UI can still use it to seek while live."""
    words = []
    for tok in tokens or []:
        start, end = getattr(tok, "start", None), getattr(tok, "end", None)
        text = (getattr(tok, "text", None) or str(tok)).strip()
        if not text or start is None or end is None:
            continue
        words.append({"start": round(float(start), 3), "end": round(float(end), 3),
                      "word": text, "score": 0.0})

    text = fallback_text.strip()
    if not text:
        return []
    if words:
        return [{"id": 0, "start": words[0]["start"], "end": words[-1]["end"],
                 "text": text, "words": words}]
    return [{"id": 0, "start": 0.0, "end": round(duration, 3), "text": text, "words": []}]


def _child_main(spec: dict, audio_q, out_q, inference_lock=None) -> None:
    """Entry point for the live worker subprocess. Must stay importable for spawn."""
    # The parent serializes a deferred descriptor transfer during Process.start;
    # its reducer detaches the handle before this target is called.
    lock_fd = inference_lock
    try:
        _run_child(spec, audio_q, out_q)
    finally:
        if lock_fd is not None:
            os.close(lock_fd)


def _run_child(spec: dict, audio_q, out_q) -> None:
    try:
        from . import models

        model_path = models.resolve_inference_model("parakeet", spec["model"])
    except Exception as exc:
        out_q.put(("error", str(exc) or exc.__class__.__name__))
        return

    try:
        import mlx.core as mx
        import parakeet_mlx  # noqa: F401 -- not installed is another problem than a model that does not load
    except Exception as exc:
        log.warning("parakeet-mlx is not installed: %s", exc, exc_info=True)
        out_q.put(("error", catalog.SPEECH_UNAVAILABLE))
        return

    try:
        model = asr.load_parakeet(model_path)
    except Exception as exc:
        log.warning("Could not load %s: %s", spec["model"], exc, exc_info=True)
        out_q.put(("error", "Live text could not start."))
        return

    out_q.put(("ready", {"backend": "parakeet", "model": spec["model"]}))

    context_size = tuple(spec.get("context_size") or DEFAULT_CONTEXT_SIZE)
    benchmark_timing = bool(spec.get("benchmark_timing", False))
    started = time.monotonic()
    chunk_sequence = 0
    processed_samples = 0
    processed_audio_s = 0.0
    previous_segments: list[dict] = []
    text = ""
    tokens = None
    try:
        with open_stream(model, context_size=context_size) as transcriber:
            while True:
                packet = audio_q.get()
                if packet is None:   # stop sentinel
                    break
                if isinstance(packet, tuple) and len(packet) == 2:
                    chunk, audio_end_s = packet
                else:
                    chunk, audio_end_s = packet, None
                # add_audio takes an mx.array and concatenates it onto its own
                # buffer; handing it the numpy array straight off the socket
                # fails inside mx.concat rather than converting for us.
                transcriber.add_audio(mx.array(chunk))
                chunk_sequence += 1
                processed_samples += len(chunk)
                if audio_end_s is None:
                    processed_audio_s += len(chunk) / audio.SAMPLE_RATE
                else:
                    processed_audio_s = max(processed_audio_s, float(audio_end_s))
                finalized, draft = _extract_text(transcriber, transcriber.result)
                segments = _live_segments_from_tokens(
                    getattr(transcriber, "finalized_tokens", None),
                    getattr(transcriber, "draft_tokens", None),
                    finalized_text=finalized,
                    draft_text=draft,
                )
                replace_from, segment_delta = _live_segment_delta(previous_segments, segments)
                payload = {
                    "finalized": finalized,
                    "draft": draft,
                    "replace_from": replace_from,
                    "segments": segment_delta,
                    "elapsed": round(time.monotonic() - started, 1),
                    "chunk_sequence": chunk_sequence,
                    "audio_processed_s": processed_audio_s,
                    "emitted_monotonic_s": time.monotonic(),
                }
                if benchmark_timing:
                    payload["worker_peak_rss_bytes"] = _peak_rss_bytes()
                full_payload = {**payload, "replace_from": 0, "segments": segments}
                _put_partial_snapshot(out_q, payload, full_payload=full_payload)
                previous_segments = segments

            # Whatever is still provisional at the end is as final as it gets,
            # so the closing text is the combined result rather than the
            # settled half alone.
            result = transcriber.result
            text = (getattr(result, "text", "") or "").strip()
            tokens = (list(getattr(transcriber, "finalized_tokens", None) or [])
                      + list(getattr(transcriber, "draft_tokens", None) or []))
    except Exception as exc:
        log.warning("Live transcription failed: %s", exc, exc_info=True)
        out_q.put(("error", "Live text stopped."))
        return

    elapsed = time.monotonic() - started
    finalized = text
    segments = _segments_from_tokens(tokens, text, elapsed)
    final_payload = {
        "backend": "parakeet",
        "model": spec["model"],
        "text": finalized,
        "segments": segments,
        "elapsed": round(elapsed, 3),
    }
    if benchmark_timing:
        final_payload.update({
            "chunk_sequence": chunk_sequence,
            "audio_processed_s": processed_audio_s,
            "emitted_monotonic_s": time.monotonic(),
            "worker_peak_rss_bytes": _peak_rss_bytes(),
        })
    out_q.put(("final", final_payload))


# --- the parent-side session ----------------------------------------------

class LiveSession:
    """A resident streaming-ASR child process, fed audio chunks from outside.

    `start()`/`stop()` block briefly on the ready/final handshake; `feed()` and
    `poll()` do not block, so a caller (the WebSocket route) can drive this from
    an event loop without a dedicated reader thread of its own for the common
    case -- `poll()` is cheap enough to call after every inbound frame.
    """

    def __init__(self, opts: Optional[LiveOptions] = None, inference_lease=None):
        self.opts = opts or LiveOptions()
        self.inference_lease = inference_lease
        self._ctx = mp.get_context("spawn")
        # Audio is durably journaled before reaching this queue.  A slow or
        # stuck decoder must not turn a long meeting into unbounded RAM growth.
        self._audio_q = self._ctx.Queue(maxsize=LIVE_AUDIO_QUEUE_CHUNKS)
        self._out_q = self._ctx.Queue(maxsize=LIVE_OUTPUT_QUEUE_MESSAGES)
        self._proc: Optional[Any] = None
        self._queues_disposed = False

    def _start_child(self):
        spec = {
            "model": self.opts.model,
            "context_size": list(self.opts.context_size),
            "benchmark_timing": self.opts.benchmark_timing,
        }
        lock_handle = self.inference_lease.duplicate_handle() if self.inference_lease else None
        try:
            proc = self._ctx.Process(
                target=_child_main,
                args=(spec, self._audio_q, self._out_q, lock_handle),
                daemon=True,
            )
            proc.start()
        except BaseException:
            close_duplicate_handle(lock_handle)
            raise
        return proc

    def start(self, timeout: Optional[float] = None) -> dict:
        """Spawn the child and block until it reports "ready"; returns
        {"backend": ..., "model": ...}."""
        if timeout is None:
            timeout = START_TIMEOUT
        self._proc = self._start_child()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                kind, payload = self._out_q.get(timeout=CHILD_POLL)
            except queue.Empty:
                if not self._proc.is_alive():
                    log.warning("The live transcription worker exited before starting.")
                    raise RuntimeError("Live text could not start.")
                continue
            if kind == "ready":
                return payload
            if kind == "error":
                self._join()
                self._dispose_queues(discard=True)
                raise RuntimeError(payload)
        log.warning("Timed out waiting for the live transcription model to load.")
        raise TimeoutError("Live text could not start.")

    def feed(self, pcm, *, audio_end_s: float | None = None) -> bool:
        """Queue PCM without blocking; false means draft ASR is behind."""
        try:
            packet = (pcm, audio_end_s) if audio_end_s is not None else pcm
            self._audio_q.put_nowait(packet)
            return True
        except queue.Full:
            return False

    def poll(self) -> list[tuple[str, Any]]:
        """Drain whatever partial/error messages have arrived, without blocking."""
        out = []
        while True:
            try:
                out.append(self._out_q.get_nowait())
            except queue.Empty:
                break
        return out

    def stop(self, timeout: float = STOP_TIMEOUT) -> dict:
        """Signal end-of-audio and block for the final transcript payload."""
        deadline = time.monotonic() + timeout
        try:
            self._audio_q.put(None, timeout=max(0.0, deadline - time.monotonic()))
        except queue.Full as exc:
            self.cancel()
            raise RuntimeError("The live worker did not accept Stop before the deadline.") from exc
        final = None
        while time.monotonic() < deadline:
            try:
                kind, payload = self._out_q.get(timeout=min(CHILD_POLL, max(0.0, deadline - time.monotonic())))
            except queue.Empty:
                if not self._proc.is_alive():
                    break
                continue
            if kind == "final":
                final = payload
                break
            if kind == "error":
                self._join()
                self._dispose_queues(discard=True)
                raise RuntimeError(payload)
        if final is None:
            self.cancel()
            raise RuntimeError("The live session ended without a final transcript.")
        self._join()
        self._dispose_queues(discard=False)
        return final

    def cancel(self) -> None:
        """Kill the child now, discarding whatever it had.

        Terminates first rather than waiting out the grace period: cancelling
        means the answer is no longer wanted, and the caller is often a
        dropped socket being cleaned up, or a model download nobody is
        waiting for any more. Waiting first would stall that by seconds.
        """
        if self._proc is not None and self._proc.is_alive():
            self._proc.terminate()
        self._reap()
        self._dispose_queues(discard=True)

    def _dispose_queues(self, *, discard: bool) -> None:
        """Close queues after worker exit; cancellation must abandon feeder joins."""
        if self._queues_disposed:
            return
        self._queues_disposed = True
        for work_queue in (self._audio_q, self._out_q):
            try:
                if discard:
                    # The worker is gone, so pending audio can never be read.
                    # Do not let the parent's queue feeder wait for its pipe.
                    work_queue.cancel_join_thread()
                work_queue.close()
                if not discard and work_queue is self._audio_q:
                    work_queue.join_thread()
            except (AttributeError, OSError, ValueError):
                pass

    def _join(self) -> None:
        """Let the child finish on its own, then make sure it is gone."""
        if self._proc is None:
            return
        self._proc.join(TERMINATE_GRACE)
        if self._proc.is_alive():
            self._proc.terminate()
        self._reap()

    def _reap(self) -> None:
        if self._proc is None:
            return
        self._proc.join(TERMINATE_GRACE)
        if self._proc.is_alive():
            self._proc.kill()
            self._proc.join(TERMINATE_GRACE)
