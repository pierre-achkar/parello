"""One model picker for every role: dictation, live draft, final transcript, polishing."""

from __future__ import annotations

import logging
import threading
import time
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request

from ...core import asr, catalog, models
from ...core.inference import BusyError
from ...dictation.cleanup import LocalOllamaClient
from ...dictation.stt import configured_language_codes
from ..context import AppContext
from ..deps import Ctx
from ..stores.dictation_model_setup import (
    DifferentSpeechModelDownloadInProgress,
    PreparationWorkerStopFailed,
)

router = APIRouter(tags=["models"])

TITLES = {
    "dictation": "Dictation speech",
    "live": "Live meeting draft",
    "final": "Meeting transcription",
    "polishing": "Local AI model",
}
# The Models page shows three rows; the older role names stay accepted by PUT/download.
NAMES = {"final": "meeting", "polishing": "local_ai"}
ALIASES = {"meeting": "final", "local_ai": "polishing"}
PAGE_ROLES = ("dictation", "final", "polishing")
log = logging.getLogger(__name__)
TEST_TEXT = "this is a short test of the local model on this mac"
_test_lock = threading.Lock()
_RUNTIME_MODULE = {"parakeet": "parakeet_mlx"}


def inspect_local_model(model: str) -> dict[str, Any]:
    """Read-only Ollama check (loopback, 2 s, no generation); tests replace this."""
    return LocalOllamaClient(model).inspect()


def _selection(ctx: AppContext, role: str) -> str:
    if role == "dictation":
        return ctx.dictation_prefs.get().get("dictation_model", "")
    if role == "polishing":
        return ""
    return ctx.settings.get().get(f"{role}_model", "")


def _language(ctx: AppContext, role: str) -> str:
    prefs = ctx.dictation_prefs.get() if role == "dictation" else ctx.settings.get()
    return prefs.get("live_language" if role == "live" else "language", "auto")


def _option(item: dict[str, Any], machine: dict) -> dict[str, Any]:
    family = item["family"]
    runtime = asr.module_available(_RUNTIME_MODULE[family]) if family in _RUNTIME_MODULE else True
    installed = catalog.is_ready(family, item["id"]) if family in _RUNTIME_MODULE else None
    return {
        "id": item["id"], "family": family, "label": item["label"], "languages": item.get("languages"),
        "language_options": asr.language_options(family),
        "size_bytes": item.get("size_bytes"), "size_label": item.get("size_label"), "custom": False,
        "runtime_available": runtime,
        "installed": installed, "ready": None if installed is None else bool(runtime and installed),
        "disk_warning": catalog.disk_warning(item, machine),
        "license": item.get("license"), "accuracy": item.get("accuracy"), "capabilities": item.get("capabilities"),
        "curated": item.get("curated"), "mac_speed": item.get("mac_speed"),
        "language_grades": {},
        "fit": catalog.memory_fit(item["size_bytes"], machine.get("memory_gb"))[1] if family == "ollama" else None,
    }


def _live_info(option: dict[str, Any]) -> dict[str, Any]:
    """Reuse the shared model's readiness for the legacy live status field."""
    return {"model": option["id"], "label": option["label"], "size_label": option["size_label"],
            "size_bytes": option["size_bytes"], "language_options": option["language_options"],
            "runtime_available": option["runtime_available"],
            "ready": bool(option["runtime_available"] and option["ready"]),
            "disk_warning": option["disk_warning"]}


def _row(ctx: AppContext, role: str, machine: dict, available: dict[str, dict]) -> dict[str, Any]:
    language = _language(ctx, role) if role != "polishing" else "auto"
    recommended = catalog.recommend(role, language, machine)
    options = [available[e["id"]] for e in catalog.ENTRIES if role in e["roles"] and e["id"] in available]
    row: dict[str, Any] = {"role": NAMES.get(role, role), "title": TITLES[role], "recommended": recommended,
                           "comparison_languages": configured_language_codes(language)}
    if role == "polishing":
        prefs = ctx.dictation_prefs.get()
        local = prefs["local_model"]
        if not catalog.entry(local):
            options.append({"id": local, "family": "ollama", "label": local, "languages": None, "language_options": [],
                            "size_bytes": None, "size_label": None, "custom": True,
                            "runtime_available": True, "ready": None, "disk_warning": None,
                            "fit": None})
        status = inspect_local_model(local)
        row.update(ready=status["status"] == "ready", runtime=status["runtime"],
                   model_status=status["model_status"], status_error=status["error"])
        row.update(selected=None if local == recommended["model"]
                   else {"model": local, "family": "ollama", "custom": not catalog.entry(local)},
                   effective={"model": local, "family": "ollama"}, options=options,
                   cleanup_enabled=prefs["cleanup_enabled"], cleanup_mode=prefs["cleanup_mode"])
        return row
    chosen = catalog.decode_selection(_selection(ctx, role), role)
    effective = catalog.resolve(role, _selection(ctx, role), language, machine)
    current = next((o for o in options if o["id"] == effective["model"]), None)
    row.update(selected=chosen, effective={"model": effective["model"], "family": effective["family"]},
               options=options, ready=bool(current and current["runtime_available"] and current["ready"]))
    if role == "final":
        row["live_info"] = _live_info(available[catalog.PARAKEET_ID])
    return row


def _payload(ctx: AppContext) -> dict[str, Any]:
    machine = catalog.machine_profile()
    available = {e["id"]: _option(e, machine) for e in catalog.ENTRIES}
    return {"machine": machine, "roles": [_row(ctx, role, machine, available) for role in PAGE_ROLES],
             "operation": ctx.dictation_model_setup.get(),
             **({"speaker_pack": ctx.speaker_pack.status()} if ctx.speaker_pack else {})}


@router.get("/api/models")
def get_models(ctx: Ctx, include_catalog: bool = Query(False, deprecated=True)) -> dict:
    return _payload(ctx)


@router.get("/api/models/speakers")
def get_speaker_pack(ctx: Ctx) -> dict:
    if ctx.speaker_pack is None:
        raise HTTPException(404, "Speaker pack setup is available in the Parello Mac app.")
    return ctx.speaker_pack.status()


@router.put("/api/models/{role}")
async def put_model(
    role: str, ctx: Ctx, request: Request, include_catalog: bool = Query(False, deprecated=True),
) -> dict:
    role = ALIASES.get(role, role)
    if role not in catalog.ROLES:
        raise HTTPException(404, "Unknown model role.")
    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(400, "Model choice must be valid JSON.") from exc
    if (not isinstance(body, dict) or not isinstance(body.get("model"), str)
            or not set(body) <= {"model", "family", "ready_only"}
            or not isinstance(body.get("ready_only", False), bool)):
        raise HTTPException(400, "Send {\"model\": \"\" or a model id, \"family\": optional}.")
    model = body["model"].strip()
    try:
        if role == "polishing":
            ctx.dictation_prefs.update({"local_model": model or catalog.recommend("polishing", None, catalog.machine_profile())["model"]})
            return _payload(ctx)
        if model not in ("", catalog.PARAKEET_ID):
            raise ValueError("Parello beta uses Parakeet TDT v3 for speech.")
        with models.cache_lock:
            if body.get("ready_only"):
                if not model or not asr.module_available(_RUNTIME_MODULE["parakeet"]) or not catalog.is_ready("parakeet", model):
                    raise HTTPException(409, "Download this speech model before using it.")
                if role == "dictation" and not catalog.supports_speech_language(_language(ctx, role)):
                    raise HTTPException(409, "Change your dictation language in Settings before using this model.")
            if role == "dictation":
                ctx.dictation_prefs.update({"dictation_model": model})
            else:
                ctx.settings.set({**ctx.settings.get(), f"{role}_model": model})
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except OSError as exc:
        raise HTTPException(500, "The model choice could not be saved.") from exc
    return {**_payload(ctx), "language_reset": False}


@router.delete("/api/models")
def delete_model(ctx: Ctx, payload: dict) -> dict:
    model = payload.get("model")
    if set(payload) != {"model"} or not isinstance(model, str):
        raise HTTPException(400, "Send one speech model ID.")
    if model == catalog.PARAKEET_ID:
        raise HTTPException(409, "Parello needs this model for dictation, live drafts, and final transcripts.")
    raise HTTPException(404, "This speech model is not offered by Parello beta.")


@router.post("/api/models/{role}/download", status_code=202)
def download_model(role: str, ctx: Ctx, model: str | None = None) -> dict:
    if role == "speakers":
        if ctx.speaker_pack is None or model is not None:
            raise HTTPException(400, "Speaker pack setup is available in the Parello Mac app.")
        return ctx.speaker_pack.start()
    role = ALIASES.get(role, role)
    if role not in catalog.SPEECH_ROLES:
        raise HTTPException(400, "Only speech models are downloaded here; polishing models come from Ollama.")
    if model is not None and model != catalog.PARAKEET_ID:
        raise HTTPException(400, "Parello beta uses Parakeet TDT v3 for speech.")
    if not asr.module_available(_RUNTIME_MODULE["parakeet"]):
        raise HTTPException(409, "The parakeet speech runtime is not installed.")
    try:
        return ctx.dictation_model_setup.start("parakeet", role=role, model=catalog.PARAKEET_ID)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except (DifferentSpeechModelDownloadInProgress, PreparationWorkerStopFailed) as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/api/models/{role}/test")
def test_model(role: str, ctx: Ctx) -> dict:
    """Run one fixed synthetic sentence through the local AI model; never changes prefs or pulls."""
    if ALIASES.get(role, role) != "polishing":
        raise HTTPException(404, "Only the local AI model can be tested.")
    if not _test_lock.acquire(blocking=False):
        raise HTTPException(409, "A test is already running.")
    try:
        model = ctx.dictation_prefs.get()["local_model"]
        try:
            lease = ctx.inference.try_acquire("dictation")
        except BusyError as exc:
            raise HTTPException(409, str(exc)) from exc
        except Exception:
            log.warning("Could not reserve local inference for the model test.")
            raise HTTPException(503, "Local AI is temporarily unavailable.")
        started = time.monotonic()
        try:
            result = ctx.dictation_cleanup(TEST_TEXT, "en", None, model=model, timeout_s=15)
        except Exception:
            log.info("Local model test failed.", exc_info=True)
            result = None
        finally:
            lease.release()
        elapsed = time.monotonic() - started
        text = getattr(result, "text", None)
        ok = bool(result and (getattr(result, "applied", False) or getattr(result, "warning", None) is None)
                  and isinstance(text, str) and text.strip())
        if ok:
            message = f"The model answered on this Mac in {elapsed:.1f} s."
        else:
            message = (getattr(result, "warning", None) if result else None) or "The model did not answer."
        return {"ok": ok, "model": model, "elapsed_ms": round(elapsed * 1000), "message": message}
    finally:
        _test_lock.release()
