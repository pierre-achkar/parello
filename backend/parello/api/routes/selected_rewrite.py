"""Authenticated preview endpoint for explicit desktop selection rewrites."""

from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ...dictation.cleanup import MAX_INPUT_CHARS
from ...dictation.selected_rewrite import SelectedRewriteError, rewrite_selected_text

router = APIRouter(tags=["desktop-selected-rewrite"])
MAX_BODY_BYTES = MAX_INPUT_CHARS * 12 + 256
_INVALID_REQUEST = "Invalid rewrite request."
_OVERSIZED_REQUEST = "Selected text is too long."
_UNAVAILABLE = "The rewrite did not finish. Try again."


async def read_rewrite_request(request: Request) -> dict[str, object]:
    """Read a bounded JSON body without allowing errors to echo its contents."""
    declared_length = request.headers.get("content-length")
    if declared_length is not None:
        try:
            length = int(declared_length)
        except ValueError:
            raise HTTPException(status_code=400, detail=_INVALID_REQUEST) from None
        if length < 0:
            raise HTTPException(status_code=400, detail=_INVALID_REQUEST)
        if length > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail=_OVERSIZED_REQUEST)

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail=_OVERSIZED_REQUEST)
        body.extend(chunk)

    try:
        value = json.loads(body)
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
        raise HTTPException(status_code=400, detail=_INVALID_REQUEST) from None
    if not isinstance(value, dict) or set(value) != {"selected_text"}:
        raise HTTPException(status_code=400, detail=_INVALID_REQUEST)
    selected_text = value["selected_text"]
    if not isinstance(selected_text, str):
        raise HTTPException(status_code=400, detail=_INVALID_REQUEST)
    if not selected_text.strip():
        raise HTTPException(status_code=400, detail="Select some text before rewriting.")
    if len(selected_text) > MAX_INPUT_CHARS:
        raise HTTPException(status_code=400, detail=_OVERSIZED_REQUEST)
    try:
        selected_text.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        raise HTTPException(status_code=400, detail=_INVALID_REQUEST) from None
    return value


@router.post("/api/desktop/selected-rewrite/preview")
async def selected_rewrite_preview(request: Request) -> dict[str, object]:
    body = await read_rewrite_request(request)
    context = request.app.state.ctx
    try:
        transform = context.transforms.get_selected()
        preferences = context.dictation_prefs.get()
        model = preferences["local_model"]
    except Exception:
        raise HTTPException(status_code=503, detail=_UNAVAILABLE) from None

    selected_text = body["selected_text"]
    try:
        result = await run_in_threadpool(
            rewrite_selected_text,
            selected_text,
            transform,
            model,
        )
    except SelectedRewriteError as exc:
        # Defense in depth: a reason is a fixed sentence and never contains the selection.
        reason = exc.public_message
        raise HTTPException(status_code=503, detail=_UNAVAILABLE if selected_text in reason else reason) from None
    except Exception:
        raise HTTPException(status_code=503, detail=_UNAVAILABLE) from None

    # Defense in depth: never serialize the source as a successful candidate,
    # even if a future service implementation regresses this guarantee.
    if (not isinstance(result.candidate, str)
            or not result.candidate.strip()
            or result.candidate.strip() == selected_text.strip()):
        raise HTTPException(status_code=503, detail=_UNAVAILABLE)
    transform_id = transform.get("id")
    transform_name = transform.get("name")
    if not isinstance(transform_id, str) or not isinstance(transform_name, str):
        raise HTTPException(status_code=503, detail=_UNAVAILABLE)

    return {
        "candidate": result.candidate,
        "transform_id": transform_id,
        "transform_name": transform_name,
        "model": result.model,
        "elapsed_ms": result.elapsed_ms,
    }
