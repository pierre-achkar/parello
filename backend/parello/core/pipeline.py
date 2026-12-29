"""The two pipelines, transcription and diarization.

This module holds the orchestration -- decode, run the model, write the output
files -- so there is exactly one code path per pipeline. The job runner builds
an options object and calls in here.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from . import asr, audio, diarization, formats, models
from . import merge as merge_mod

log = logging.getLogger(__name__)

DEFAULT_FORMATS = ("json", "txt", "srt")


# --- options -------------------------------------------------------------

@dataclass
class TranscribeOptions:
    """Everything the ASR backends read off `opts`."""

    backend: str = "parakeet"
    model: Optional[str] = None
    language: str = "auto"
    initial_prompt: Optional[str] = None
    formats: tuple[str, ...] = DEFAULT_FORMATS

    def resolve(self) -> "TranscribeOptions":
        """Fill in the default model."""
        self.model = self.model or asr.DEFAULT_MODELS[self.backend]
        return self


@dataclass
class DiarizeOptions:
    token: str = ""
    model: str = diarization.DEFAULT_MODEL
    device: str = "auto"
    num_speakers: Optional[int] = None
    min_speakers: Optional[int] = None
    max_speakers: Optional[int] = None
    speaker_names: list[str] = field(default_factory=list)
    # Who speaks when in the transcript this one replaces, with the names people gave.
    earlier: list[dict] = field(default_factory=list)
    timestamps: bool = False
    max_gap: float = 2.0
    split_gap: float = 1.5
    smoothing: bool = True
    uri: Optional[str] = None
    local_directory: Optional[Path] = None


# --- results -------------------------------------------------------------

@dataclass
class TranscribeResult:
    payload: dict[str, Any]
    written: list[Path]
    json_path: Optional[Path]
    duration: Optional[float]
    elapsed: float


@dataclass
class DiarizeResult:
    turns: list[dict]
    utterances: list[dict]
    written: list[Path]
    duration: float
    device: str
    elapsed: float


# --- transcription -------------------------------------------------------

def run_transcription(source: Path, out_dir: Path, opts: TranscribeOptions,
                     samples=None) -> TranscribeResult:
    """`samples` lets a caller that already decoded the audio avoid doing it twice."""
    started = time.monotonic()
    opts.resolve()
    models.resolve_inference_model(opts.backend, opts.model)
    language = asr.resolve_language(opts.language)

    duration = audio.probe_duration(source)
    log.info("Input    : %s (%s)", source, formats.clock(duration) if duration else "unknown length")
    log.info("Backend  : %s | model=%s | language=%s", opts.backend, opts.model, language or "auto-detect")
    log.info("Output   : %s", out_dir)

    if samples is None:
        log.info("Decoding audio to 16 kHz mono...")
        samples = audio.decode(source)
    log.info("Transcribing on the Apple GPU, one pause-aligned piece at a time...")
    segments, detected = asr.run_parakeet_at_pauses(samples, opts, language)

    no_speech = not asr.has_content(segments)
    if no_speech:
        log.warning("No speech detected in %s; writing an empty transcript.", source)
        segments = []
    else:
        asr.report_quality(segments, duration)

    payload = {
        "schema": "transcribe/v1",
        "audio": str(source),
        "duration": round(duration, 3) if duration else None,
        "language": detected or language,
        "backend": opts.backend,
        "model": opts.model,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "segments": segments,
        **({"no_speech": True} if no_speech else {}),
    }

    wanted = set(opts.formats)
    written: list[Path] = []
    json_path: Optional[Path] = None
    if "json" in wanted:
        json_path = formats.write_json(out_dir / f"{source.stem}.json", payload)
        written.append(json_path)
    if "txt" in wanted:
        written.append(formats.write(out_dir / f"{source.stem}.txt", formats.paragraphs(segments) + "\n"))
    if "srt" in wanted:
        written.append(formats.write_srt(out_dir / f"{source.stem}.srt", segments))
    if "vtt" in wanted:
        written.append(formats.write_vtt(out_dir / f"{source.stem}.vtt", segments))

    elapsed = time.monotonic() - started
    speed = f" ({duration / elapsed:.1f}x realtime)" if duration and elapsed > 0 else ""
    log.info("Transcription done in %s%s | %d segments | language=%s",
             formats.clock(elapsed), speed, len(segments), payload["language"])
    for path in written:
        log.info("  wrote %s", path)

    return TranscribeResult(payload, written, json_path, duration, elapsed)


# --- diarization ---------------------------------------------------------

def run_diarization(source: Path, out_dir: Path, opts: DiarizeOptions,
                    transcript: Optional[dict] = None, samples=None) -> DiarizeResult:
    """`samples` lets a caller that already decoded the audio avoid doing it twice."""
    started = time.monotonic()
    uri = opts.uri or source.stem
    device = diarization.pick_device(opts.device)

    log.info("Input    : %s", source)
    log.info("Model    : %s on %s", opts.model, device.upper())
    log.info("Output   : %s", out_dir)

    note = models.download_note(opts.model) if opts.local_directory is None else None
    if note:
        log.info(note)

    if samples is None:
        log.info("Decoding audio to 16 kHz mono...")
        samples = audio.decode(source)
    duration = len(samples) / audio.SAMPLE_RATE
    waveform = diarization.as_waveform(samples)
    log.info("Loaded %s of audio", formats.clock(duration))

    diarization.release_speech_cache()
    log.info("Loading the diarization pipeline...")
    local = {"local_directory": opts.local_directory} if opts.local_directory is not None else {}
    pipeline, model, device = diarization.load_pipeline(opts.model, opts.token, device, **local)

    log.info("Diarizing (roughly 18x realtime on Apple Silicon)...")
    hints = dict(num_speakers=opts.num_speakers,
                 min_speakers=opts.min_speakers,
                 max_speakers=opts.max_speakers)
    try:
        annotation, exclusive = diarization.run(pipeline, waveform, uri, **hints)
    except (RuntimeError, NotImplementedError) as exc:
        if device == "cpu":
            raise
        import torch

        log.warning("%s failed on %s (%s). Retrying on CPU.", model, device.upper(), exc)
        pipeline.to(torch.device("cpu"))
        device = "cpu"
        annotation, exclusive = diarization.run(pipeline, waveform, uri, **hints)

    turns = diarization.to_turns(annotation)
    if not turns:
        raise RuntimeError("No speech was detected in this recording.")

    exclusive_turns = diarization.to_turns(exclusive) if exclusive is not None else []
    # The exclusive track removes overlapped speech, which makes word-to-speaker
    # assignment unambiguous; the regular track is what gets reported and saved.
    utterances = merge_mod.merge(
        transcript, exclusive_turns or turns,
        max_gap=opts.max_gap, split_gap=opts.split_gap, smoothing=opts.smoothing,
    ) if transcript is not None else []
    # Names follow the text: a cough before the first word must not take
    # "Speaker 1", or the name somebody gave to the first person who speaks.
    # Voices without a word come after it. In a second transcript of a recording, a
    # voice keeps the name it had for the longest time: after a correction or a merge,
    # the order of the names no longer says whose they are.
    kept = merge_mod.names_by_time(utterances or turns, opts.earlier)
    mapping = diarization.label_speakers(utterances + turns, opts.speaker_names, kept)
    for row in utterances + turns:
        row["speaker"] = mapping[row["speaker"]]
    diarization.summarise(turns, duration)

    written = [
        formats.write_rttm(out_dir / f"{source.stem}.rttm", turns, uri),
        formats.write_json(out_dir / f"{source.stem}.speakers.json", {
            "schema": "diarize/v1",
            "audio": str(source),
            "duration": round(duration, 3),
            "model": model,
            "device": device,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "speakers": sorted({t["speaker"] for t in turns}),
            "turns": turns,
        }),
    ]

    if transcript is not None:
        stem = source.stem
        written.append(formats.write_speaker_text(
            out_dir / f"{stem}.diarized.txt", utterances, opts.timestamps))
        written.append(formats.write_srt(
            out_dir / f"{stem}.diarized.srt", utterances, speaker_prefix=True))
        written.append(formats.write_json(out_dir / f"{stem}.diarized.json", {
            "schema": "diarized/v1",
            "audio": str(source),
            "language": transcript.get("language"),
            "asr_model": transcript.get("model"),
            "diarization_model": model,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "utterances": utterances,
        }))

    elapsed = time.monotonic() - started
    log.info("Diarization done in %s (%.0fx realtime)",
             formats.clock(elapsed), duration / elapsed if elapsed else 0)
    for path in written:
        log.info("  wrote %s", path)

    return DiarizeResult(turns, utterances, written, duration, device, elapsed)
