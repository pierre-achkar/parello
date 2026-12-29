"""Queueing and lifecycle: submit an upload, list, cancel, remove.

Validation happens here rather than in the worker, so an unsupported file or
a missing token is refused at upload time with a message instead of three
minutes later in a failed run.
"""

from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, UploadFile
from fastapi.responses import JSONResponse

from ... import jobs as jobs_mod
from ...core import asr, audio, catalog, diarization, models
from ..capabilities import preferred_models
from ..deps import Ctx, Dictionary, InputDir, Settings, Store
from ..files import reserve_path
from ..schemas import RetryRequest
from .models import _RUNTIME_MODULE

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/jobs", tags=["jobs"])

UPLOAD_CHUNK = 1024 * 1024
MAX_SPEAKERS = 50


def _count(raw: Optional[str], label: str, fallback: Optional[int]) -> Optional[int]:
    if raw is None:
        return fallback
    if not raw.strip():
        return None
    try:
        value = int(raw)
    except ValueError as exc:
        raise HTTPException(400, f"{label} must be a whole number.") from exc
    if not 1 <= value <= MAX_SPEAKERS:
        raise HTTPException(400, f"{label} must be between 1 and {MAX_SPEAKERS}.")
    return value


def job_or_404(store, job_id: str) -> jobs_mod.Job:
    job = store.get(job_id)
    if job is None:
        raise HTTPException(404, "This recording no longer exists.")
    return job


@router.get("")
def list_jobs(store: Store) -> dict:
    return {"jobs": [j.to_dict(include_log=False) for j in store.list()]}


@router.get("/{job_id}")
def get_job(store: Store, job_id: str) -> dict:
    return job_or_404(store, job_id).to_dict()


def _live_draft_for_retry(job: jobs_mod.Job, store: jobs_mod.JobStore) -> Optional[Path]:
    candidates = [Path(job.live_transcript_path)] if job.live_transcript_path else []
    if job.out_dir:
        candidates.append(Path(job.out_dir) / f"{job.stem}.live.json")
    for path in candidates:
        resolved = path.resolve()
        if (resolved.is_file()
                and (resolved.parent == store.input_root or store.output_root in resolved.parents)):
            return resolved
    return None


@router.post("/{job_id}/retry")
def retry_job(
    store: Store, input_dir: InputDir, ctx: Ctx, job_id: str, body: Optional[RetryRequest] = Body(default=None),
) -> JSONResponse:
    """Queue a separate refinement version from a job's preserved audio.

    An optional {"model": catalog id} runs this version with that final model."""
    original = job_or_404(store, job_id)
    add_speakers = bool(body and body.add_speaker_labels)
    if add_speakers and original.no_speech:
        raise HTTPException(409, "No speech was detected in this recording, so there are no speakers to label.")
    if add_speakers and (ctx.speaker_pack is None or original.mode != "transcribe" or original.status != "done"):
        raise HTTPException(400, "Speaker labels can only be added to a finished transcript without them.")
    if ((add_speakers or original.speaker_labels_failed) and ctx.speaker_pack is not None
            and ctx.speaker_pack.status()["status"] != "ready"):
        raise HTTPException(409, catalog.SPEAKER_LABELS_NEEDED)
    if body and body.model:
        if body.model != catalog.PARAKEET_ID or original.mode == "diarize":
            raise HTTPException(400, "Unknown transcription model.")
    if original.audio_deleted_at:
        raise HTTPException(410, "The audio for this recording was deleted by your retention setting.")
    if original.mode != "diarize" and not catalog.supports_speech_language(original.language):
        raise HTTPException(400, "The speech model does not support the language of this recording.")
    source = Path(original.source).resolve()
    if (not original.retryable or source.parent != store.input_root or not source.is_file()):
        raise HTTPException(409, "The saved audio is unavailable for another transcription.")
    if any(job.retry_of == original.id and job.status in ("queued", "running")
           for job in store.list()):
        raise HTTPException(409, "A new transcription is already running for this recording.")

    backend, model = (None, None) if original.mode == "diarize" else ("parakeet", catalog.PARAKEET_ID)
    if backend and not (asr.module_available(_RUNTIME_MODULE[backend]) and catalog.is_ready(backend, model)):
        raise HTTPException(409, catalog.SPEECH_MODEL_NEEDED)

    retry = jobs_mod.new_job(
        source=source, filename=original.filename, title=original.title, mode="both" if add_speakers else original.mode,
        language=original.language, num_speakers=original.num_speakers,
        min_speakers=original.min_speakers, max_speakers=original.max_speakers,
        speaker_names=original.speakers or original.speaker_names,
        initial_prompt=original.initial_prompt, timestamps=original.timestamps,
        origin=original.origin, asr_backend=backend,
        asr_model=model, diarization_model=diarization.DEFAULT_MODEL if add_speakers else original.diarization_model,
        live_backend=original.live_backend, live_model=original.live_model,
        capture=dict(original.capture or {}), recorded_at=original.recorded_at,
        retry_of=original.id,
    )
    retry.duration = original.duration
    retry.speaker_labels_pending = original.speaker_labels_pending and not add_speakers

    draft_source = _live_draft_for_retry(original, store)
    draft_copy = None
    if draft_source is not None:
        draft_copy = reserve_path(input_dir, f"{retry.id}.live.json")
        try:
            shutil.copy2(draft_source, draft_copy)
        except Exception:
            draft_copy.unlink(missing_ok=True)
            raise
        retry.live_transcript_path = str(draft_copy)

    try:
        with models.cache_lock:
            accepted = store.submit_retry(retry)
    except Exception:
        if draft_copy is not None:
            draft_copy.unlink(missing_ok=True)
        raise
    if not accepted:
        if draft_copy is not None:
            draft_copy.unlink(missing_ok=True)
        raise HTTPException(409, "A new transcription is already running for this recording.")
    return JSONResponse(retry.to_dict(), status_code=201)


@router.post("")
async def create_job(
    ctx: Ctx,
    store: Store,
    settings: Settings,
    dictionary: Dictionary,
    file: UploadFile = File(...),
    mode: Optional[str] = Form(None),
    language: Optional[str] = Form(None),
    num_speakers: Optional[str] = Form(None),
    min_speakers: Optional[str] = Form(None),
    max_speakers: Optional[str] = Form(None),
    speaker_names: Optional[str] = Form(None),
    initial_prompt: Optional[str] = Form(None),
    timestamps: Optional[str] = Form(None),
) -> JSONResponse:
    # Every option here has a saved default in Settings; the recording
    # pane sends nothing at all and every field below falls back to it.
    # A caller (or a future UI) can still override any one field per job
    # by sending it explicitly.
    opts = settings.get()

    explicit_mode = mode is not None
    if mode is None:
        mode = opts["mode"]
    if mode not in jobs_mod.MODES:
        raise HTTPException(400, f"mode must be one of {', '.join(jobs_mod.MODES)}")

    filename = Path(file.filename or "upload").name
    if Path(filename).suffix.lower() not in audio.AUDIO_EXTS:
        raise HTTPException(
            400,
            f"{filename!r} is not a supported audio file. "
            f"Supported: {', '.join(sorted(audio.AUDIO_EXTS))}",
        )

    exact = _count(num_speakers, "Number of people", opts["num_speakers"])
    low = _count(min_speakers, "Minimum speakers", opts["min_speakers"])
    high = _count(max_speakers, "Maximum speakers", opts["max_speakers"])
    if exact and (low or high):
        raise HTTPException(400, "Give either an exact number of people or a range, not both.")
    if low and high and low > high:
        raise HTTPException(400, "Minimum speakers cannot exceed maximum speakers.")

    speaker_labels_pending = False
    if mode in ("diarize", "both") and ctx.speaker_pack is not None:
        pack_status = ctx.speaker_pack.status()["status"]
        if pack_status != "ready":
            if mode == "diarize" and explicit_mode:
                raise HTTPException(409, catalog.SPEAKER_LABELS_NEEDED)
            speaker_labels_pending = explicit_mode or pack_status in ("downloading", "failed")
            mode = "transcribe"
    elif mode in ("diarize", "both"):
        try:
            diarization.resolve_token(None, env_files=diarization.default_env_files())
        except Exception as exc:
            raise HTTPException(400, str(exc)) from exc

    if language is None:
        language = opts["language"]
    if mode != "diarize" and not catalog.supports_speech_language(language):
        raise HTTPException(400, catalog.LANGUAGE_UNSUPPORTED)
    if speaker_names is None:
        speaker_names = opts["speaker_names"]
    if initial_prompt is None:
        initial_prompt = opts["initial_prompt"]
    prompt = ", ".join(p for p in (dictionary.prompt_hint(), (initial_prompt or "").strip()) if p) or None
    ts = opts["timestamps"] if timestamps is None else timestamps.lower() == "true"

    try:
        audio.require_ffprobe()
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc

    with ctx.live_lock:
        if ctx.live_active:
            raise HTTPException(
                409, "A recording is running. Stop it before you import a file."
            )
        ctx.pending_file_admissions += 1

    try:
        target = reserve_path(ctx.input_dir, filename)
        try:
            with target.open("wb") as out:  # stream: uploads can be hundreds of MB
                while chunk := await file.read(UPLOAD_CHUNK):
                    out.write(chunk)
        except Exception:
            target.unlink(missing_ok=True)
            raise
        finally:
            await file.close()

        # Fail fast on files ffmpeg cannot open, rather than in the worker.
        duration = audio.probe_duration(target)
        if duration is None or duration <= 0:
            target.unlink(missing_ok=True)
            log.warning("%r has no readable audio stream or measurable duration.", filename)
            raise HTTPException(400, "Parello found no audio in this file. Try playing it, or export it again as WAV or AAC.")

        job = jobs_mod.new_job(
            source=target, filename=filename, mode=mode, language=language or "auto",
            num_speakers=exact, min_speakers=low, max_speakers=high,
            speaker_names=[n.strip() for n in speaker_names.split(",") if n.strip()],
            initial_prompt=prompt,
            timestamps=ts,
            **preferred_models(mode),
        )
        job.duration = duration
        job.speaker_labels_pending = speaker_labels_pending
        with models.cache_lock:
            store.submit(job)
        log.info("Queued %s (%s, %s)", filename, mode, job.id)
        return JSONResponse(job.to_dict(), status_code=201)
    finally:
        with ctx.live_lock:
            ctx.pending_file_admissions -= 1


@router.post("/{job_id}/cancel")
def cancel_job(store: Store, job_id: str) -> dict:
    job_or_404(store, job_id)
    if not store.cancel(job_id):
        raise HTTPException(409, "This transcription is already finished.")
    return {"ok": True}


@router.delete("/{job_id}")
def delete_job(store: Store, job_id: str, files: bool = False) -> dict:
    job_or_404(store, job_id)
    if not store.delete(job_id, remove_files=files):
        raise HTTPException(409, "This recording is still being transcribed. Cancel that first, then remove it.")
    return {"ok": True}
