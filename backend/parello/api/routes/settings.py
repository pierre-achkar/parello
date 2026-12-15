"""Saved job defaults. The recording pane sends nothing per run and falls
back to these; see `api.stores.prefs`."""

from __future__ import annotations

from fastapi import APIRouter, Request

from ...core import models
from ..deps import Ctx
from ..stores.prefs import DEFAULTS, with_shared_local_model

router = APIRouter(prefix="/api/settings", tags=["settings"])


@router.get("")
def get_settings(ctx: Ctx) -> dict:
    return with_shared_local_model(ctx.settings.get(), ctx.dictation_prefs.get())


@router.post("")
async def set_settings(ctx: Ctx, request: Request, partial: bool = False) -> dict:
    body = await request.json()
    with models.cache_lock:
        if isinstance(body, dict):
            saved = ctx.settings.get()
            body = {**saved, **body} if partial else dict(body)
            body.setdefault("final_model", saved["final_model"])
            body.setdefault("live_model", saved["live_model"])
            body.setdefault("output_folder", saved["output_folder"])
            body["llm_local_model"] = DEFAULTS["llm_local_model"]
        ctx.settings.set(body)
    ctx.store.sweep_audio()  # a newly chosen deleting option applies right away
    return with_shared_local_model(ctx.settings.get(), ctx.dictation_prefs.get())
