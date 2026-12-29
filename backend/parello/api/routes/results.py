"""Reading a finished job: the transcript the UI renders, speaker renaming,
and the files a run produced.

Split from `jobs.py` because nothing here queues or mutates the queue -- it
is all reads over a job's own output directory, plus the one write that
renames speakers and regenerates the exports.
"""

from __future__ import annotations

import mimetypes
import unicodedata
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse

from ... import jobs as jobs_mod
from ...core import relabel
from ..deps import InputDir, Store
from ..files import MAX_TEXT_PREVIEW, output_file, read_live_transcript, read_transcript
from ..schemas import LineSpeakerRequest, RenameRecordingTitleRequest, RenameRequest
from .jobs import job_or_404
from .polish import polished_transcript

router = APIRouter(prefix="/api/jobs", tags=["results"])


@router.get("/{job_id}/transcript")
def transcript(
    store: Store, input_dir: InputDir, job_id: str,
    version: Literal["draft", "polished"] | None = Query(default=None),
) -> dict:
    """Return live drafts until final refinement completes, then final or draft."""
    job = job_or_404(store, job_id)
    empty = {"kind": "none", "lines": [], "speakers": []}
    if version == "polished":
        return polished_transcript(job)
    if version == "draft":
        if job.origin != "live":
            return empty
        live = read_live_transcript(job, input_dir)
        if live is None:
            return empty
        return {
            **live,
            "kind": "draft",
            "language": live.get("language"),
            "file_name": live.get("file_name", f"{job.stem}.live.json"),
        }

    if job.origin == "live" and job.status != "done":
        live = read_live_transcript(job, input_dir)
        if live is None:
            return empty
        if job.status not in ("queued", "running"):
            return {
                **live,
                "kind": "draft",
                "language": live.get("language"),
                "file_name": live.get("file_name", f"{job.stem}.live.json"),
            }
        return live

    draft_path = None
    if job.live_transcript_path:
        candidate = Path(job.live_transcript_path).resolve()
        if (candidate.parent in (store.input_root, store.output_folder(job))
                or store.output_root in candidate.parents) and candidate.is_file():
            draft_path = candidate
    out_dir = Path(job.out_dir) if job.out_dir else None
    final = read_transcript(out_dir, job.stem, draft_path=draft_path, include_speakers=not job.speaker_labels_failed)
    if final["kind"] != "none":
        return final
    if job.origin == "live":
        live = read_live_transcript(job, input_dir)
        if live is not None:
            return {
                **live,
                "kind": "draft",
                "language": live.get("language"),
                "file_name": live.get("file_name", f"{job.stem}.live.json"),
            }
        return final
    return final


def _speaker_job(store: Store, job_id: str):
    """A finished job with speaker labels, its directory and current labels."""
    job = job_or_404(store, job_id)
    if job.status != "done" or not job.out_dir:
        raise HTTPException(409, "This recording has no transcript yet.")
    out_dir = Path(job.out_dir)
    known = relabel.current_speakers(out_dir, job.stem)
    if not known:
        raise HTTPException(409, "This recording has no speaker labels.")
    return job, out_dir, known


def _finish_speaker_edit(store: Store, job, out_dir: Path) -> dict:
    job.speakers = relabel.current_speakers(out_dir, job.stem)
    job.outputs = jobs_mod.collect_outputs(out_dir)
    store.save()
    return {"ok": True, "speakers": job.speakers}


@router.post("/{job_id}/speakers")
def rename_speakers(store: Store, job_id: str, body: RenameRequest) -> dict:
    """Rename speakers (or merge them) and regenerate every labelled output."""
    with store.output_changes:
        job, out_dir, known = _speaker_job(store, job_id)
        try:
            mapping = relabel.validate(body.names, known, body.allow_merge)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        relabel.apply(out_dir, job.stem, mapping, timestamps=job.timestamps)
        return _finish_speaker_edit(store, job, out_dir)


@router.post("/{job_id}/speakers/line")
def reassign_speaker_line(store: Store, job_id: str, body: LineSpeakerRequest) -> dict:
    """Give one transcript line another speaker."""
    with store.output_changes:
        job, out_dir, _ = _speaker_job(store, job_id)
        try:
            relabel.reassign_line(out_dir, job.stem, body.index, body.speaker, job.timestamps)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return _finish_speaker_edit(store, job, out_dir)


@router.post("/{job_id}/speakers/reset")
def reset_speakers(store: Store, job_id: str) -> dict:
    """Restore the speaker labels the model produced."""
    with store.output_changes:
        job, out_dir, _ = _speaker_job(store, job_id)
        if not relabel.has_edits(out_dir, job.stem):
            raise HTTPException(409, "Speakers have not been edited.")
        relabel.reset(out_dir, job.stem, job.timestamps)
        return _finish_speaker_edit(store, job, out_dir)


@router.post("/{job_id}/title")
def rename_recording(store: Store, job_id: str, body: RenameRecordingTitleRequest) -> dict:
    job_or_404(store, job_id)
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "A recording title cannot be empty.")
    if len(title) > 120:
        raise HTTPException(400, "A recording title must be 120 characters or fewer.")
    if any(unicodedata.category(character) == "Cc" for character in title):
        raise HTTPException(400, "A recording title cannot contain control characters.")

    if not store.rename_recording_title(job_id, title):
        raise HTTPException(503, "Could not save the recording title. Refresh and try again.")
    return {"ok": True, "title": title}


@router.get("/{job_id}/files/{name}")
def download(store: Store, job_id: str, name: str):
    target = output_file(job_or_404(store, job_id), name)
    media_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    return FileResponse(target, filename=target.name, media_type=media_type)


@router.get("/{job_id}/file-location")
def file_location(
    store: Store, input_dir: InputDir,
    job_id: str,
    name: str = Query(min_length=1, max_length=255),
) -> dict[str, str]:
    """Resolve a job-owned output for the native desktop Finder action."""
    job = job_or_404(store, job_id)
    try:
        target = output_file(job, name)
    except HTTPException as exc:
        draft = Path(job.live_transcript_path).resolve() if job.live_transcript_path else None
        if (exc.status_code != 404 or draft is None or draft.name != name
                or draft.parent != input_dir.resolve() or not draft.is_file()):
            raise
        target = draft
    return {"path": str(target)}


@router.get("/{job_id}/folder-location")
def folder_location(store: Store, job_id: str) -> dict[str, str]:
    with store.output_changes:
        job = job_or_404(store, job_id)
        if job.status != "done" or (folder := store.output_folder(job)) is None:
            raise HTTPException(404, "The transcription folder is unavailable.")
        return {"path": str(folder)}


@router.get("/{job_id}/text/{name}")
def read_text(store: Store, job_id: str, name: str) -> dict:
    target = output_file(job_or_404(store, job_id), name)
    if target.stat().st_size > MAX_TEXT_PREVIEW:
        raise HTTPException(413, "File is too large to display; download it instead.")
    return {"name": target.name, "text": target.read_text(encoding="utf-8", errors="replace")}


AUDIO_DELETED = "The audio for this recording was deleted by your retention setting."


@router.get("/{job_id}/audio")
def audio_file(store: Store, input_dir: InputDir, job_id: str):
    """Serve the source audio so the UI can play a line back. FileResponse
    handles Range requests, which is what makes seeking work."""
    job = job_or_404(store, job_id)
    if job.audio_deleted_at:
        raise HTTPException(410, AUDIO_DELETED)
    source = Path(job.source).resolve()
    if source.parent != input_dir or not source.is_file():
        raise HTTPException(404, "The source audio is no longer available.")
    media_type = mimetypes.guess_type(source.name)[0] or "application/octet-stream"
    return FileResponse(source, media_type=media_type, filename=source.name)
