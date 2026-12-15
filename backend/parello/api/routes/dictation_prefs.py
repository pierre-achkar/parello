"""Read and update preferences specific to the local dictation workflow."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from ...core import models
from ..deps import DictationPreferences

router = APIRouter(prefix="/api/dictation-preferences", tags=["dictation-preferences"])


@router.get("")
def get_dictation_preferences(prefs: DictationPreferences) -> dict:
    return prefs.get()


@router.post("")
async def update_dictation_preferences(prefs: DictationPreferences, request: Request) -> dict:
    try:
        patch = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Dictation preferences must be valid JSON.") from exc
    try:
        with models.cache_lock:
            return prefs.update(patch)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(500, "Dictation preferences could not be saved.") from exc
