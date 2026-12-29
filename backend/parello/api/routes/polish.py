"""Polishing a finished transcript with the shared local model.

Same shape as the brief: opt-in, synchronous in the request, never queued.
The result is a sidecar `<stem>.polished.json` holding one text per transcript
line; speakers and times always come from the current transcript, so renames
after polishing stay correct. The original transcript is never touched.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException

from ... import jobs as jobs_mod
from ...core import formats
from ...core.inference import BusyError
from ...dictation.cleanup import cleanup_text
from ..deps import Ctx, Store
from ..files import read_result_json, read_transcript
from .jobs import job_or_404

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/jobs", tags=["polish"])

LINE_TIMEOUT_S = 30.0
BUSY_WAIT_S = 120.0


def _lease(ctx, wait_s: float):
    """The local-inference lease, waiting up to `wait_s` for another owner
    (dictation, a recording) to finish; 409 once that runs out."""
    deadline = time.monotonic() + wait_s
    while True:
        try:
            return ctx.inference.try_acquire("polish")
        except BusyError as exc:
            if time.monotonic() >= deadline:
                raise HTTPException(409, f"{exc}. Polishing stopped; the original is unchanged.") from exc
            time.sleep(0.5)


def _source_hash(texts: list[str]) -> str:
    return hashlib.sha256(json.dumps(texts, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


def polished_transcript(job) -> dict:
    """The current transcript wearing the saved polished texts, or the empty
    transcript when none exists or the original lines changed since."""
    empty = {"kind": "none", "lines": [], "speakers": []}
    if not job.out_dir:
        return empty
    current = read_transcript(Path(job.out_dir), job.stem, include_speakers=not job.speaker_labels_failed)
    saved = read_result_json(Path(job.out_dir) / f"{job.stem}.polished.json") or {}
    lines, texts = current["lines"], saved.get("texts")
    if (current["kind"] not in ("diarized", "plain") or not isinstance(texts, list)
            or len(texts) != len(lines) or not all(isinstance(t, str) for t in texts)
            or saved.get("source_sha256") != _source_hash([line["text"] for line in lines])):
        return empty
    return {**current, "kind": "polished", "polished_model": saved.get("model"),
            "lines": [{**line, "text": text} for line, text in zip(lines, texts)]}


@router.post("/{job_id}/polish")
def create_polish(ctx: Ctx, store: Store, job_id: str) -> dict:
    job = job_or_404(store, job_id)
    if job.status != "done" or not job.out_dir:
        raise HTTPException(409, "This job has no finished transcript to polish.")
    if job.no_speech:
        raise HTTPException(409, "No speech was detected in this recording, so there is nothing to polish.")
    with store.output_changes:
        if job.polish_generating:
            raise HTTPException(409, "This transcript is already being polished.")
        script = read_transcript(Path(job.out_dir), job.stem, include_speakers=not job.speaker_labels_failed)
        if script["kind"] not in ("diarized", "plain") or not script["lines"]:
            raise HTTPException(409, "This job has no final transcript to polish.")
        job.polish_generating = True
    try:
        model = ctx.dictation_prefs.get()["local_model"]
        language = script.get("language") or job.detected_language or "auto"
        originals = [line["text"] for line in script["lines"]]
        results = []
        for text in originals:
            if not text.strip():
                results.append(None)
                continue
            # One lease per line so dictation or a recording started meanwhile
            # waits at most one line, not the whole transcript.
            with _lease(ctx, wait_s=BUSY_WAIT_S if any(results) else 0):
                results.append(cleanup_text(text, language, None, model=model, mode="polished",
                                            timeout_s=LINE_TIMEOUT_S))
        applied = [r is not None and r.applied for r in results]
        if not any(applied):
            warning = next((r.warning for r in results if r is not None and r.warning), None)
            if warning:
                raise HTTPException(502, warning)
        texts = [r.text if ok else text for r, ok, text in zip(results, applied, originals)]
        with store.output_changes:
            if store.get(job.id) is not job:
                raise HTTPException(404, "This transcription is no longer available.")
            out_dir = Path(job.out_dir)
            formats.write_json(out_dir / f"{job.stem}.polished.json", {
                "schema": 1,
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "model": model,
                "source_sha256": _source_hash(originals),
                "texts": texts,
            })
            job.outputs = jobs_mod.collect_outputs(out_dir)
        log.info("Polished transcript for %s with %s", job_id, model)
        return polished_transcript(job)
    finally:
        job.polish_generating = False
        store.save()


@router.delete("/{job_id}/polish")
def undo_polish(store: Store, job_id: str) -> dict:
    """Remove the polished copy. The original was never changed."""
    job = job_or_404(store, job_id)
    with store.output_changes:
        if job.polish_generating:
            raise HTTPException(409, "This transcript is being polished.")
        if job.out_dir:
            out_dir = Path(job.out_dir)
            try:
                (out_dir / f"{job.stem}.polished.json").unlink(missing_ok=True)
            except OSError as exc:
                raise HTTPException(500, "Could not remove the polished version.") from exc
            job.outputs = jobs_mod.collect_outputs(out_dir)
    store.save()
    return {"ok": True}
