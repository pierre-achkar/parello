"""List, recover, delete and acknowledge local dictation history."""

from __future__ import annotations

import logging
import time
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from ...core.inference import BusyError
from ...dictation import cleanup as cleanup_module
from ..deps import Ctx, DictationHistoryStore, DictationPreferences

router = APIRouter(prefix="/api/dictation-history", tags=["dictation-history"])
log = logging.getLogger(__name__)


class PasteAcknowledgement(BaseModel):
    session_id: str
    status: Literal["verified", "dispatched", "skipped", "failed"]
    reason: str | None = Field(default=None, max_length=64)


@router.get("")
def list_history(
    history: DictationHistoryStore,
    query: str = Query(default="", max_length=256),
    before: str | None = Query(default=None, max_length=512),
    limit: int = Query(default=25, ge=1, le=100),
) -> dict:
    try:
        return history.list(query=query, before=before, limit=limit)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.delete("/{record_id}", status_code=204)
def delete_history(record_id: str, history: DictationHistoryStore) -> Response:
    if not history.delete(record_id):
        raise HTTPException(404, "No such dictation history record.")
    return Response(status_code=204)


@router.post("/{record_id}/cleanup")
def retry_cleanup(
    record_id: str,
    ctx: Ctx,
    history: DictationHistoryStore,
    preferences: DictationPreferences,
) -> dict:
    """Re-run local cleanup against saved raw text; this never pastes output."""
    record = history.get(record_id)
    if record is None:
        raise HTTPException(404, "No such dictation history record.")

    prefs = preferences.get()
    try:
        lease = ctx.inference.try_acquire("dictation")
    except BusyError as exc:
        raise HTTPException(409, str(exc)) from exc
    except Exception:
        log.warning("Could not reserve local inference for dictation cleanup retry.")
        raise HTTPException(503, "Local cleanup is temporarily unavailable.")

    started = time.monotonic()
    try:
        result = ctx.dictation_cleanup(
            record["raw_text"], record["language"] or prefs["language"], None,
            model=prefs["local_model"],
        )
    except Exception:
        log.info("Local dictation cleanup retry failed; original text was kept.")
        result = None
    finally:
        lease.release()
    fields = cleanup_module.outcome(result, record["raw_text"], prefs["local_model"])
    cleaned_text = ctx.dictionary.expand_text(fields["final_text"])

    try:
        updated = history.update_cleanup(
            record_id,
            final_text=cleaned_text,
            cleanup_status=fields["cleanup_status"],
            cleanup_model=fields["cleanup_model"],
            cleanup_warning=fields["cleanup_warning"],
            cleanup_ms=round((time.monotonic() - started) * 1000),
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if updated is None:
        raise HTTPException(404, "No such dictation history record.")
    return updated


@router.post("/{record_id}/use-original")
def use_original(record_id: str, history: DictationHistoryStore) -> dict:
    """Restore the raw transcript as the saved text; text already inserted elsewhere is untouched."""
    updated = history.use_original(record_id)
    if updated is None:
        raise HTTPException(404, "No such dictation history record.")
    return updated


@router.post("/{record_id}/use-cleaned")
def use_cleaned(record_id: str, history: DictationHistoryStore) -> dict:
    """Go back to the cleaned text after `use-original`."""
    updated = history.use_cleaned(record_id)
    if updated is None:
        raise HTTPException(404, "No such dictation history record.")
    return updated


@router.post("/{record_id}/paste")
def acknowledge_paste(
    record_id: str, body: PasteAcknowledgement, history: DictationHistoryStore
) -> dict:
    record = history.get(record_id)
    if record is None or record["session_id"] != body.session_id:
        raise HTTPException(404, "No matching dictation history record.")
    try:
        updated = history.acknowledge_paste(record_id, body.session_id, body.status, body.reason)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not updated:
        raise HTTPException(409, "Paste outcome has already been recorded.")
    return {"ok": True}
