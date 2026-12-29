"""The job record: what a run is, and the vocabulary shared across the queue.

Kept free of the queue and the worker on purpose -- `Job` is a plain
dataclass over plain fields, so the API layer can serialise one and the tests
can build one without starting a thread or spawning a process.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

MODES = ("transcribe", "diarize", "both")
MAX_LOG_LINES = 400

# Measured on an M4 Pro with cached weights. Used only for the progress
# estimate, so being off is cosmetic, not a correctness problem.
TRANSCRIBE_XRT = 18.0
DIARIZE_XRT = 16.0
MODEL_LOAD_OVERHEAD = 8.0

STAGE_LABELS = {
    "queued": "Waiting",
    "preparing": "Reading audio",
    "downloading": "Downloading model (first run)",
    "transcribing": "Transcribing",
    "diarizing": "Identifying speakers",
    "done": "Finished",
    "failed": "Failed",
    "cancelled": "Cancelled",
    "interrupted": "Interrupted",
}


def estimate_seconds(duration: Optional[float], mode: str) -> float:
    if not duration:
        return 60.0
    total = MODEL_LOAD_OVERHEAD
    if mode in ("transcribe", "both"):
        total += duration / TRANSCRIBE_XRT
    if mode in ("diarize", "both"):
        total += duration / DIARIZE_XRT + MODEL_LOAD_OVERHEAD
    return total


@dataclass
class Job:
    id: str
    filename: str
    source: str
    mode: str
    title: Optional[str] = None
    language: str = "auto"
    num_speakers: Optional[int] = None
    min_speakers: Optional[int] = None
    max_speakers: Optional[int] = None
    speaker_names: list[str] = field(default_factory=list)
    initial_prompt: Optional[str] = None
    timestamps: bool = False

    # Provenance: what produced this job's audio and what will process it.
    # `asr_backend`/`asr_model`/`diarization_model` are pre-filled at creation
    # from the auto-selected defaults and corrected once the child resolves
    # them for real (a "models" message -- see _do_work), so a queued row
    # already shows an honest expectation instead of a blank.
    origin: str = "upload"          # "upload" | "live"
    asr_backend: Optional[str] = None
    asr_model: Optional[str] = None
    diarization_model: Optional[str] = None
    live_backend: Optional[str] = None
    live_model: Optional[str] = None
    capture: Optional[dict] = None
    recorded_at: Optional[float] = None
    # Keep the live draft available across refinement failures and restarts.
    live_transcript_path: Optional[str] = None
    retry_of: Optional[str] = None
    # Set when the audio retention setting removed the source audio.
    audio_deleted_at: Optional[float] = None

    status: str = "queued"          # queued | running | done | error | cancelled
    stage: str = "queued"
    error: Optional[str] = None
    speaker_labels_failed: bool = False
    no_speech: bool = False
    speaker_labels_pending: bool = False
    duration: Optional[float] = None
    detected_language: Optional[str] = None
    # "de" | "en" | "de+en" from the final transcript text; None when unclear.
    transcript_language: Optional[str] = None
    speakers: list[str] = field(default_factory=list)

    created_at: float = field(default_factory=time.time)
    started_at: Optional[float] = None
    finished_at: Optional[float] = None

    out_dir: Optional[str] = None
    output_parent: Optional[str] = None
    output_name_base: Optional[str] = None
    outputs: list[dict] = field(default_factory=list)
    log: list[str] = field(default_factory=list)

    cancel_requested: bool = False

    # Whether a brief generation is running right now. Deliberately never
    # loaded back from disk (see `JobStore._load`'s attribute whitelist) --
    # a restart mid-generation should self-heal to "not generating" the same
    # way an interrupted transcription self-heals to "failed", rather than
    # leaving a stuck job that can never be regenerated again.
    brief_generating: bool = False
    # Same lifecycle as `brief_generating`, for transcript polishing.
    polish_generating: bool = False

    @property
    def elapsed(self) -> float:
        if self.started_at is None:
            return 0.0
        return (self.finished_at or time.time()) - self.started_at

    @property
    def stem(self) -> str:
        return Path(self.source).stem

    def progress(self) -> float:
        if self.status == "done":
            return 1.0
        if self.status != "running":
            return 0.0
        estimate = estimate_seconds(self.duration, self.mode)
        return min(0.95, self.elapsed / estimate) if estimate else 0.0

    @property
    def retryable(self) -> bool:
        return (self.status in ("done", "error", "cancelled") and self.audio_deleted_at is None
                and Path(self.source).is_file())

    def add_log(self, line: str) -> None:
        self.log.append(line)
        if len(self.log) > MAX_LOG_LINES:
            del self.log[: len(self.log) - MAX_LOG_LINES]

    def to_dict(self, include_log: bool = True) -> dict[str, Any]:
        data = {
            "id": self.id,
            "filename": self.filename,
            "title": self.title,
            "mode": self.mode,
            "language": self.language,
            "detected_language": self.detected_language,
            "transcript_language": self.transcript_language,
            "num_speakers": self.num_speakers,
            "status": self.status,
            "stage": self.stage,
            "stage_label": STAGE_LABELS.get(self.stage, self.stage),
            # A download has no meaningful percentage; say so rather than
            # letting the bar creep toward 95% and read as a hang.
            "indeterminate": self.stage == "downloading",
            "error": self.error,
            "speaker_labels_failed": self.speaker_labels_failed,
            "no_speech": self.no_speech,
            "speaker_labels_pending": self.speaker_labels_pending,
            "duration": self.duration,
            "speakers": self.speakers,
            "created_at": self.created_at,
            "elapsed": round(self.elapsed, 1),
            "eta": max(0.0, round(estimate_seconds(self.duration, self.mode) - self.elapsed, 1))
                   if self.status == "running" and self.stage != "downloading" else None,
            "progress": round(self.progress(), 4),
            "outputs": self.outputs,
            "cancellable": self.status in ("queued", "running"),
            "brief_generating": self.brief_generating,
            "polish_generating": self.polish_generating,
            "retryable": self.retryable,
            "retry_of": self.retry_of,
            "audio_deleted_at": self.audio_deleted_at,
            "origin": self.origin,
            "asr_backend": self.asr_backend,
            "asr_model": self.asr_model,
            "diarization_model": self.diarization_model,
            "live_backend": self.live_backend,
            "live_model": self.live_model,
            "capture": self.capture,
            "recorded_at": self.recorded_at,
        }
        if include_log:
            data["log"] = self.log
        return data

    def persistable(self) -> dict[str, Any]:
        data = self.to_dict(include_log=False)
        data.update(source=self.source, out_dir=self.out_dir, output_parent=self.output_parent,
                    output_name_base=self.output_name_base,
                    started_at=self.started_at, finished_at=self.finished_at,
                    timestamps=self.timestamps, speaker_names=self.speaker_names,
                    initial_prompt=self.initial_prompt,
                    live_transcript_path=self.live_transcript_path)
        return data


def start_time(value: Any) -> Optional[float]:
    """When a recording started. The recovery journal keeps it as text, and so did recovered jobs up to 0.1.2."""
    try:
        return datetime.fromisoformat(value).timestamp() if isinstance(value, str) else value
    except (ValueError, OverflowError):
        return None


def recording_title(started_at: float) -> str:
    """What a live recording is called until someone renames it."""
    when = datetime.fromtimestamp(started_at)
    return f"Recording {when.day} {when:%b %Y, %H:%M}"


def new_job(source: Path, filename: str, mode: str, language: str,
            num_speakers: Optional[int] = None, min_speakers: Optional[int] = None,
            max_speakers: Optional[int] = None, speaker_names: Optional[list[str]] = None,
            initial_prompt: Optional[str] = None, timestamps: bool = False,
            origin: str = "upload", asr_backend: Optional[str] = None,
            asr_model: Optional[str] = None, diarization_model: Optional[str] = None,
            live_backend: Optional[str] = None, live_model: Optional[str] = None,
            capture: Optional[dict] = None, recorded_at: Optional[float] = None,
            live_transcript_path: Optional[str] = None,
            retry_of: Optional[str] = None, title: Optional[str] = None) -> Job:
    if mode not in MODES:
        raise ValueError(f"mode must be one of {', '.join(MODES)}")
    return Job(
        id=uuid.uuid4().hex[:12], filename=filename, source=str(source), mode=mode,
        title=title or (recording_title(recorded_at or time.time()) if origin == "live" else None),
        language=language, num_speakers=num_speakers, min_speakers=min_speakers,
        max_speakers=max_speakers, speaker_names=speaker_names or [],
        initial_prompt=initial_prompt, timestamps=timestamps,
        origin=origin, asr_backend=asr_backend, asr_model=asr_model,
        diarization_model=diarization_model, live_backend=live_backend,
        live_model=live_model, capture=capture, recorded_at=recorded_at,
        live_transcript_path=live_transcript_path, retry_of=retry_of,
    )
