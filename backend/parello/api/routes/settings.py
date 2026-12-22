"""Saved job defaults. The recording pane sends nothing per run and falls
back to these; see `api.stores.prefs`."""

from __future__ import annotations

import stat
import threading
from concurrent.futures import Future, TimeoutError
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool

from ...core import models
from ..deps import Ctx
from ..stores.prefs import DEFAULTS, with_shared_local_model

router = APIRouter(prefix="/api/settings", tags=["settings"])

FOLDER_ANSWER_S = 0.5
_looks: dict[str, Future] = {}
_looks_lock = threading.Lock()


def _is_gone(folder: str) -> bool:
    try:
        return not stat.S_ISDIR(Path(folder).stat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        return False  # there, but not readable: not "moved or deleted"


def _folder_missing(folder: str) -> bool:
    """Whether the chosen output folder is gone. Looking at a folder on a drive that does
    not answer can hang for minutes, so it happens in one thread per folder and a request
    waits only briefly; no answer is not reported as missing."""
    if not folder:
        return False
    with _looks_lock:
        look = _looks.get(folder)
        if look is None:
            look = _looks[folder] = Future()
            threading.Thread(target=_look, args=(folder, look), daemon=True).start()
    try:
        return look.result(timeout=FOLDER_ANSWER_S)
    except TimeoutError:
        return False


def _look(folder: str, look: Future) -> None:
    gone = _is_gone(folder)
    with _looks_lock:
        del _looks[folder]
    look.set_result(gone)


def _response(ctx) -> dict:
    settings = ctx.settings.get()
    return {**with_shared_local_model(settings, ctx.dictation_prefs.get()),
            "output_folder_missing": _folder_missing(settings["output_folder"])}


@router.get("")
def get_settings(ctx: Ctx) -> dict:
    return _response(ctx)


@router.get("/output-folder-location")
def output_folder_location(ctx: Ctx) -> dict[str, str]:
    """What "Show in Finder" opens: the output folder, or the nearest one above it that exists."""
    folder = ctx.store.output_parent()
    while not folder.exists() and folder != folder.parent:
        folder = folder.parent
    return {"path": str(folder)}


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
    return await run_in_threadpool(_response, ctx)
