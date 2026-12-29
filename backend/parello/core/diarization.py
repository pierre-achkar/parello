"""Speaker diarization with pyannote.audio 4.

Model: pyannote/speaker-diarization-community-1, the current open-weights SOTA.
It clusters speaker embeddings with VBx rather than agglomerative clustering,
which meaningfully improves speaker counting on meeting audio, and it emits an
*exclusive* (overlap-free) diarization specifically meant for reconciling
fine-grained speaker turns with coarser ASR timestamps. That exclusive track is
what `parello.merge` consumes.

Audio arrives as an already-decoded waveform and is handed to the pipeline in
memory, so pyannote's torchcodec-based loader is never touched.
"""

from __future__ import annotations

import logging
import contextlib
import os
import threading
import time
from itertools import count
from pathlib import Path
from typing import Any, Optional

from . import models
from .audio import SAMPLE_RATE
from .env import default_env_files, read_env_var

log = logging.getLogger(__name__)

# pyannote.audio 4 sends usage metrics to otel.pyannote.ai unless this is "false".
# It reads the variable at call time, so setting it here covers every later use.
os.environ["PYANNOTE_METRICS_ENABLED"] = "false"

DEFAULT_MODEL = "pyannote/speaker-diarization-community-1"
FALLBACK_MODEL = "pyannote/speaker-diarization-3.1"

TOKEN_VARS = ("HF_TOKEN", "HUGGINGFACE_TOKEN", "HUGGING_FACE_HUB_TOKEN")

# --- credentials and runtime ---------------------------------------------

def resolve_token(explicit: Optional[str], env_files: tuple[Path, ...] = ()) -> str:
    if explicit:
        return explicit.strip()

    token = read_env_var(TOKEN_VARS, env_files)
    if token:
        return token

    raise RuntimeError(
        "No Hugging Face token. Put HF_TOKEN=hf_... in .env or export it.\n"
        "Create one at https://huggingface.co/settings/tokens (read access is enough)."
    )


def pick_device(requested: str) -> str:
    import torch

    if requested != "auto":
        return requested
    if torch.cuda.is_available():
        return "cuda"
    mps = getattr(torch.backends, "mps", None)
    if mps is not None and mps.is_available():
        return "mps"
    return "cpu"


def as_waveform(samples):
    """(samples,) float32 numpy -> (1, samples) float32 torch tensor.

    Shares memory with `samples` when it can. `audio.decode` returns a freshly
    allocated writable array, so no copy is needed -- and on a long recording a
    copy is not cheap: an hour of 16 kHz float32 is 230 MB, held alongside the
    original for the whole run.
    """
    import torch

    if not samples.flags.writeable or not samples.flags.c_contiguous:
        samples = samples.copy()
    return torch.from_numpy(samples).unsqueeze(0)


def is_gated_error(exc: Exception) -> bool:
    text = f"{type(exc).__name__} {exc}".lower()
    return any(marker in text for marker in
               ("gatedrepo", "cannot access gated repo", "awaiting a review", "401", "403"))


# --- memory --------------------------------------------------------------
# Both frameworks keep freed GPU memory for reuse. On a 10-minute recording that held
# 8.9 GB at the peak; releasing it holds 4.4 GB for 3 s more work (measured 2026-12-13).

def release_speech_cache() -> None:
    """Hand back what MLX cached during transcription before the speaker model loads."""
    try:
        import mlx.core as mx

        mx.clear_cache()
    except Exception:  # no MLX, or an older one without clear_cache
        pass


def release_gpu_cache() -> None:
    """Hand back the GPU blocks PyTorch has freed but kept."""
    import torch

    mps = getattr(torch.backends, "mps", None)
    if mps is not None and mps.is_available():
        torch.mps.empty_cache()


# --- pipeline ------------------------------------------------------------

class ProgressLogger:
    """pyannote hook that reports progress through the logger, not just a TTY."""

    def __init__(self, interval: float = 15.0):
        self.interval = interval
        self.step: Optional[str] = None
        self.last = 0.0

    def __call__(self, step_name, step_artifact, file=None, total=None, completed=None):
        release_gpu_cache()  # pyannote calls this after every batch
        now = time.monotonic()
        if step_name != self.step:
            self.step = step_name
            self.last = now
            log.info("  [%s]", step_name)
            return
        if completed is not None and total and now - self.last >= self.interval:
            self.last = now
            log.info("  [%s] %d/%d (%.0f%%)", step_name, completed, total, 100 * completed / total)


# pyannote starts a 10 s analysis window every 1 s. Every 1.5 s means a third fewer voice
# fingerprints, the slowest step. On the 16 AMI test meetings (2026-12-13) words given to the
# wrong speaker went 2.26% -> 2.15% and the right speaker count 12 -> 14 of 16. At 2 s one
# meeting lost two of its four speakers; at 2.5 s a constructed conversation lost one.
WINDOW_STEP_S = 1.5


def widen_window_step(pipeline) -> None:
    segmentation = getattr(pipeline, "_segmentation", None)
    if segmentation is None:  # a pipeline shape this was not measured on: leave its default
        return
    segmentation.step = WINDOW_STEP_S
    pipeline.segmentation_step = WINDOW_STEP_S / segmentation.duration


def warm_imports() -> None:
    """Import the speaker libraries on a spare thread while the transcript is being made.

    The import alone takes 3-4 s, a third of the speaker step on a short recording.
    """
    def work() -> None:
        with contextlib.suppress(Exception):  # the real import reports any failure
            import pyannote.audio  # noqa: F401

    threading.Thread(target=work, daemon=True, name="speaker-imports").start()


def load_pipeline(model: str, token: str, device: str, *, local_directory: Optional[Path] = None):
    """Return (pipeline, resolved_model, resolved_device), falling back where needed."""
    import torch
    from pyannote.audio import Pipeline

    def build(name: str):
        if local_directory is not None:
            return Pipeline.from_pretrained(local_directory)
        # A cached pipeline loads from its snapshot folder: loading by Hub name
        # re-checks every file with huggingface.co on each run.
        cached = models.resolve_cached_path(name, required_files=("config.yaml",))
        pipeline = Pipeline.from_pretrained(str(cached) if cached else name, token=token)
        if pipeline is None:
            raise RuntimeError(f"pyannote returned no pipeline for {name!r}.")
        return pipeline

    try:
        pipeline = build(model)
    except Exception as exc:
        if local_directory is not None or not (is_gated_error(exc) and model == DEFAULT_MODEL):
            raise
        log.warning("Cannot access %s (%s). Trying %s.", model, type(exc).__name__, FALLBACK_MODEL)
        try:
            pipeline = build(FALLBACK_MODEL)
            model = FALLBACK_MODEL
        except Exception as fallback_exc:
            raise RuntimeError(
                "Cannot access either diarization model with this token. Accept the terms at\n"
                f"  https://huggingface.co/{DEFAULT_MODEL}\n"
                f"  https://huggingface.co/{FALLBACK_MODEL}\n"
                "while signed in as the token's owner, then re-run."
            ) from fallback_exc

    widen_window_step(pipeline)
    try:
        pipeline.to(torch.device(device))
    except Exception as exc:
        if device == "cpu":
            raise
        log.warning("Could not move the pipeline to %s (%s). Staying on CPU.", device, exc)
        pipeline.to(torch.device("cpu"))
        device = "cpu"
    return pipeline, model, device


def run(pipeline, waveform, uri: str, num_speakers: Optional[int] = None,
        min_speakers: Optional[int] = None, max_speakers: Optional[int] = None):
    """Return (diarization, exclusive_diarization | None)."""
    payload = {"waveform": waveform, "sample_rate": SAMPLE_RATE, "uri": uri}
    kwargs: dict[str, Any] = {"hook": ProgressLogger()}
    if num_speakers:
        kwargs["num_speakers"] = num_speakers
    else:
        if min_speakers:
            kwargs["min_speakers"] = min_speakers
        if max_speakers:
            kwargs["max_speakers"] = max_speakers

    output = pipeline(payload, **kwargs)

    # pyannote 4 returns a DiarizeOutput; 3.x returns a bare Annotation.
    return getattr(output, "speaker_diarization", output), \
        getattr(output, "exclusive_speaker_diarization", None)


# --- turns ---------------------------------------------------------------

def to_turns(annotation) -> list[dict]:
    turns = [
        {"start": round(float(segment.start), 3),
         "end": round(float(segment.end), 3),
         "speaker": str(label)}
        for segment, _, label in annotation.itertracks(yield_label=True)
    ]
    turns.sort(key=lambda t: (t["start"], t["end"]))
    return turns


def label_speakers(turns: list[dict], names: list[str], kept: Optional[dict[str, str]] = None) -> dict[str, str]:
    """Map raw pyannote labels to the names they `kept`; without any, to `names` and
    Speaker 1..N in order of first appearance."""
    mapping = dict(kept or {})
    for turn in turns:
        raw, index = turn["speaker"], len(mapping)
        if raw in mapping:
            continue
        if not kept and index < len(names):
            mapping[raw] = names[index]
        else:
            numbered = (f"Speaker {n}" for n in count(index + 1))
            mapping[raw] = next(name for name in numbered if name not in mapping.values())
    return mapping


def summarise(turns: list[dict], duration: float) -> None:
    from .formats import clock

    totals: dict[str, float] = {}
    for turn in turns:
        totals[turn["speaker"]] = totals.get(turn["speaker"], 0.0) + turn["end"] - turn["start"]
    speech = sum(totals.values())

    log.info("Found %d speaker(s) across %d turns:", len(totals), len(turns))
    for speaker, seconds in sorted(totals.items(), key=lambda kv: -kv[1]):
        share = 100 * seconds / speech if speech else 0.0
        log.info("  %-12s %8s  (%4.1f%% of speech)", speaker, clock(seconds), share)
    if duration:
        log.info("  %-12s %8s  (%.0f%% of the file)", "total speech", clock(speech),
                 100 * speech / duration)
