"""Explicit preparation endpoints for local dictation and meeting models."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from ...core import live
from ...dictation.stt import MODEL_IDS, profile_capabilities as dictation_stt_profiles
from ..capabilities import dictation_capabilities
from ..deps import Ctx
from ..stores.dictation_model_setup import (
    DifferentSpeechModelDownloadInProgress,
    PreparationWorkerStopFailed,
    StaleModelPreparationRequest,
)

router = APIRouter(tags=["model-preparation"])


@router.get("/api/dictation-models/download")
def get_download_status(ctx: Ctx) -> dict:
    return ctx.dictation_model_setup.get()


@router.post("/api/dictation-models/download", status_code=202)
async def start_download(ctx: Ctx, request: Request) -> dict:
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Model download request must be valid JSON.") from exc
    if not isinstance(body, dict) or set(body) != {"backend"} or not isinstance(body["backend"], str):
        raise HTTPException(400, "Choose a supported speech model before downloading.")

    selected = dictation_capabilities(ctx.dictation_prefs.get())["stt"]["backend"]
    if selected != body["backend"]:
        raise HTTPException(409, "The requested model is not selected for the current language and profile.")
    try:
        return ctx.dictation_model_setup.start(body["backend"])
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (DifferentSpeechModelDownloadInProgress, PreparationWorkerStopFailed) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.get("/api/meeting-models")
def get_meeting_models(ctx: Ctx) -> dict:
    profiles = {item["backend"]: item for item in dictation_stt_profiles()}
    operation = ctx.dictation_model_setup.get()
    roles = []
    for role in ("live", "final"):
        backend = _role_backend(role, profiles)
        model = MODEL_IDS[backend] if backend else (
            live.DEFAULT_LIVE_MODEL if role == "live" else None
        )
        profile = profiles.get(backend) if backend else None
        preparation = operation if model and operation.get("model") == model else None
        roles.append({
            "role": role,
            "backend": backend,
            "model": model,
            "cached": bool(profile and profile.get("cached")),
            "preparation": preparation,
        })
    return {"roles": roles}


@router.post("/api/meeting-models/download", status_code=202)
async def start_meeting_model_download(ctx: Ctx, request: Request) -> dict:
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Meeting model request must be valid JSON.") from exc
    role = body.get("role") if isinstance(body, dict) and set(body) == {"role"} else None
    if not isinstance(role, str) or role not in {"live", "final"}:
        raise HTTPException(400, "Choose either the live or final meeting model role.")

    profiles = {item["backend"]: item for item in dictation_stt_profiles()}
    backend = _role_backend(role, profiles)
    if backend is None:
        raise HTTPException(409, f"No compatible local speech runtime is available for the {role} role.")
    try:
        return ctx.dictation_model_setup.start(backend, role=role)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (
        DifferentSpeechModelDownloadInProgress,
        PreparationWorkerStopFailed,
    ) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/api/model-preparation/cancel")
async def cancel_model_preparation(ctx: Ctx, request: Request) -> dict:
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Model preparation cancellation must be valid JSON.") from exc
    if (
        not isinstance(body, dict)
        or set(body) != {"request_id"}
        or not isinstance(body["request_id"], str)
    ):
        raise HTTPException(400, "Provide exactly one model preparation request ID.")
    try:
        return ctx.dictation_model_setup.cancel(body["request_id"])
    except (StaleModelPreparationRequest, PreparationWorkerStopFailed) as exc:
        raise HTTPException(409, str(exc)) from exc


def _role_backend(role: str, profiles: dict[str, dict]) -> str | None:
    profile = profiles.get("parakeet")
    return "parakeet" if profile and profile.get("available") else None
