"""What this install can do. Read once on page load."""

from __future__ import annotations

from fastapi import APIRouter

from ..capabilities import capabilities, dictation_capabilities
from ..deps import Ctx, DictationPreferences, Settings
from ..stores.prefs import with_shared_local_model

router = APIRouter(tags=["meta"])


@router.get("/api/capabilities")
def get_capabilities(settings: Settings, prefs: DictationPreferences, ctx: Ctx) -> dict:
    return capabilities(
        with_shared_local_model(settings.get(), prefs.get()),
        speaker_pack=ctx.speaker_pack,
    )


@router.get("/api/dictation-capabilities")
def get_dictation_capabilities(prefs: DictationPreferences) -> dict:
    return dictation_capabilities(prefs.get())
