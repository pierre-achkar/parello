"""Generating and reading a meeting brief.

A brief is opt-in and separate from the job queue on purpose: it costs real
time (a minute or more locally), so it never runs automatically the way
transcription does. It also never blocks
the serial queue -- this runs synchronously in the request, same as speaker
renaming, rather than through `JobStore`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path

from fastapi import APIRouter, HTTPException

from ... import jobs as jobs_mod
from ...core import formats
from ...core.inference import BusyError, Lease
from ...llm import LLMError, build_provider
from ..stores.prefs import with_shared_local_model
from ...llm.brief import (build_context, generate, generate_sections, language_name,
                          with_negation_check)
from ...llm.render import render_markdown, render_sections_markdown
from ..deps import Ctx, Settings, Store
from ..schemas import BriefRequest, TaskTick
from ..stores.brief_templates import BUILTINS, PROTOCOL_ID, TemplateNotFound, sections_from_prompt
from ..stores.prefs import BRIEF_LANGUAGES
from ..files import read_result_json, read_transcript
from .jobs import job_or_404

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api/jobs", tags=["brief"])


def _transcript_text(script: dict) -> str:
    """The whole transcript as `Speaker: text` lines, one per utterance --
    the same shape the quality spike was validated against, and compact
    enough that no line-level metadata is spent on tokens the model doesn't
    need."""
    lines = script["lines"]
    if not lines:
        raise HTTPException(409, "This recording has no finished transcript yet.")
    return "\n".join(
        f"{line['speaker']}: {line['text']}" if line.get("speaker") else (line.get("text") or "")
        for line in lines
        if (line.get("text") or "").strip()
    )


def _transcript_fingerprint(script: dict) -> str:
    """Stable identity for the reader-visible transcript, excluding paths and run time."""
    source = {key: script.get(key) for key in ("kind", "language", "lines")}
    encoded = json.dumps(source, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":"), allow_nan=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _write_pair(out_dir: Path, stem: str, markdown: str, record: dict) -> None:
    """Both files or neither: write temps first, then swap both in."""
    final = {out_dir / f"{stem}.brief.md": markdown,
             out_dir / f"{stem}.brief.json": json.dumps(record, ensure_ascii=False, indent=2)}
    temps = {path.with_suffix(path.suffix + ".tmp"): path for path in final}
    previous = {path: path.read_bytes() if path.is_file() else None for path in final}
    try:
        for tmp, path in temps.items():
            tmp.write_text(final[path], encoding="utf-8")
        for tmp, path in temps.items():
            os.replace(tmp, path)
            formats.hide(path)
    except OSError as exc:
        for tmp in temps:
            tmp.unlink(missing_ok=True)
        for path, old in previous.items():  # undo a half-finished swap
            try:
                path.unlink() if old is None else path.write_bytes(old)
            except OSError:
                log.warning("Could not restore %s", path)
        log.warning("Could not save the brief: %s", exc)
        raise HTTPException(500, "Could not save the brief. The previous brief is unchanged.") from exc


@router.post("/{job_id}/brief")
def create_brief(ctx: Ctx, store: Store, settings: Settings, job_id: str,
                 body: BriefRequest | None = None) -> dict:
    job = job_or_404(store, job_id)
    template_id = body.template if body else PROTOCOL_ID
    try:
        template = ctx.brief_templates.get(template_id)
    except TemplateNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    if body and body.language is not None and body.language not in BRIEF_LANGUAGES:
        raise HTTPException(400, "Unsupported brief language.")
    if job.status != "done" or not job.out_dir:
        raise HTTPException(409, "This recording has no finished transcript yet.")
    if job.no_speech:
        raise HTTPException(409, "No speech was detected in this recording, so there is nothing to summarize.")
    # `Job` instances are shared, not copied, by `JobStore.get`/`list` (see
    # store.py), so this flag is visible to any other request -- including a
    # poll of the job list from a browser tab that navigated away and came
    # back -- for as long as this handler is running, with no extra plumbing.
    with store.output_changes:
        if job.brief_generating:
            raise HTTPException(409, "Parello is already writing a brief for this recording.")
        stem = job.stem
        script = read_transcript(Path(job.out_dir), stem, include_speakers=not job.speaker_labels_failed)
        job.brief_generating = True
    try:
        text = _transcript_text(script)

        opts = with_shared_local_model(settings.get(), ctx.dictation_prefs.get())
        try:
            provider = build_provider(opts)
        except LLMError as exc:
            raise HTTPException(409, str(exc)) from exc

        language_choice = (body.language if body and body.language is not None
                           else settings.get()["brief_language"])
        language = language_name(language_choice,
                                 script.get("language") or job.detected_language or job.transcript_language)
        # The day of an import is not the day of the meeting.
        recorded_at = (job.recorded_at or job.created_at) if job.origin == "live" else None
        context = build_context(job.filename, recorded_at, script["speakers"], language, title=job.title)

        lease: Lease | None = None
        try:
            try:
                lease = ctx.inference.try_acquire("brief")
            except BusyError as exc:
                raise HTTPException(409, str(exc)) from exc
            try:
                if template_id == PROTOCOL_ID and template["prompt"] == BUILTINS[0]["prompt"]:
                    record = with_negation_check(lambda: generate(provider, text, context), text)
                else:
                    preamble, sections = sections_from_prompt(template["prompt"])
                    shaped = {**template, "preamble": preamble, "sections": sections}
                    record = with_negation_check(
                        lambda: generate_sections(provider, text, context, shaped), text)
            except LLMError as exc:
                raise HTTPException(502, str(exc)) from exc
        finally:
            if lease is not None:
                lease.release()

        record["model"] = getattr(provider, "model", None)
        record["language"] = language_choice  # as chosen, so "auto" stays "auto"
        record["transcript_source"] = {
            "job_id": job.id,
            "sha256": _transcript_fingerprint(script),
        }

        markdown = render_sections_markdown(record) if "sections" in record else render_markdown(record)
        with store.output_changes:
            if store.get(job.id) is not job:
                raise HTTPException(404, "This transcription is no longer available.")
            out_dir = Path(job.out_dir)
            _write_pair(out_dir, stem, markdown, record)
            job.outputs = jobs_mod.collect_outputs(out_dir)
        log.info("Generated brief for %s with %s", job_id, record["model"])
        return record
    finally:
        # Always, including on a raised HTTPException -- a failed generation
        # must be retryable, not leave the job stuck looking like one is
        # still running.
        job.brief_generating = False
        store.save()


@router.get("/{job_id}/brief")
def get_brief(store: Store, job_id: str) -> dict:
    job = job_or_404(store, job_id)
    if not job.out_dir:
        raise HTTPException(404, "There is no brief for this recording yet.")
    data = read_result_json(Path(job.out_dir) / f"{job.stem}.brief.json")
    if data is None:
        raise HTTPException(404, "There is no brief for this recording yet.")
    response = dict(data)
    source = response.get("transcript_source")
    status = "unknown"
    if (isinstance(source, dict) and source.get("job_id") == job.id
            and isinstance(source.get("sha256"), str)):
        current = read_transcript(Path(job.out_dir), job.stem, include_speakers=not job.speaker_labels_failed)
        if current.get("kind") != "none":
            try:
                status = "current" if _transcript_fingerprint(current) == source["sha256"] else "stale"
            except (TypeError, ValueError):
                status = "unknown"
    response["source_status"] = status
    return response


@router.post("/{job_id}/brief/tasks")
def tick_task(store: Store, job_id: str, body: TaskTick) -> dict:
    """Tick or untick one task. Kept in the brief itself, so a rewritten brief starts fresh."""
    job = job_or_404(store, job_id)
    with store.output_changes:
        path = Path(job.out_dir or "") / f"{job.stem}.brief.json"
        record = read_result_json(path) if job.out_dir else None
        if record is None:
            raise HTTPException(404, "There is no brief for this recording yet.")
        if job.brief_generating or record.get("generated_at") != body.generated_at:
            raise HTTPException(409, "This brief was rewritten. Reload it to tick tasks.")
        keys = {f"actions:{i}" for i in range(len(record.get("actions") or []))} | {
            f"{s}:{i}" for s, section in enumerate(record.get("sections") or [])
            for i in range(len(section.get("tasks") or []))}
        if body.key not in keys:
            raise HTTPException(404, "No such task.")
        done = set(record.get("done") or []) - {body.key}
        record["done"] = sorted(done | {body.key} if body.done else done)
        try:
            formats.write_json(path, record)  # atomic: a failed write leaves the brief as it was
        except OSError as exc:
            path.with_suffix(".json.tmp").unlink(missing_ok=True)
            log.warning("Could not save the tick: %s", exc)
            raise HTTPException(500, "Could not save the tick. The brief is unchanged.") from exc
    return get_brief(store, job_id)
