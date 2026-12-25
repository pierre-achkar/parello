"""Add an Ollama model by ID: fit check, then a validated install."""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from fastapi import APIRouter, HTTPException

from ...core import catalog
from ...core.inference import BusyError
from ...dictation.cleanup import LocalOllamaClient
from ...llm.ollama import DICTATION_BASE_URL
from ..deps import Ctx

router = APIRouter(tags=["models"])
log = logging.getLogger(__name__)

_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]*(/[a-z0-9._-]+)*(:[A-Za-z0-9._-]+)?$")
REGISTRY = "https://registry.ollama.ai/v2"
GIB = 2**30
_BUSY = ("downloading", "loading")


def _opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _ollama_json(path: str, payload: dict | None, timeout: float) -> dict:
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(f"{DICTATION_BASE_URL}/{path}", data=data,
                                 headers={"Content-Type": "application/json"})
    with _opener().open(req, timeout=timeout) as r:
        return json.load(r)


def _ollama_pull(model: str) -> Iterator[dict]:
    """Yield Ollama's streamed pull progress; closing the generator closes the connection."""
    req = urllib.request.Request(f"{DICTATION_BASE_URL}/api/pull",
                                 data=json.dumps({"model": model, "stream": True}).encode(),
                                 headers={"Content-Type": "application/json"})
    with _opener().open(req, timeout=60) as r:
        for line in r:
            if line.strip():
                yield json.loads(line)


def _registry_size(model: str) -> int | None:
    """Bytes of the model's layers from the Ollama registry; None if unknowable; LookupError if unknown to it."""
    name, _, tag = model.partition(":")
    parts = name.split("/")
    if len(parts) > 2 or (len(parts) == 2 and "." in parts[0]):
        return None
    namespace, short = (parts[0], parts[1]) if len(parts) == 2 else ("library", parts[0])
    def manifest(ref: str) -> dict:
        req = urllib.request.Request(f"{REGISTRY}/{namespace}/{short}/{ref}", headers={
            "Accept": "application/vnd.ollama.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"})
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.load(r)

    def total(found: dict) -> int | None:
        sizes = [x.get("size") for x in [found.get("config") or {"size": 0}, *found["layers"]]]
        return sum(sizes) if all(isinstance(s, int) for s in sizes) else None

    try:
        found = manifest(f"manifests/{tag}")
        if "manifests" not in found:
            return total(found)
        # One model can come in several builds (GGUF, MLX) and Ollama picks one itself.
        # ponytail: report the largest so the label and disk check never understate.
        totals = [total(manifest(f"blobs/{child['digest']}")) for child in found["manifests"]]
        return max(totals) if totals and all(totals) else None
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise LookupError(model) from exc
        return None
    except Exception:
        return None


def _models_dir() -> Path:
    return Path(os.environ.get("OLLAMA_MODELS") or Path.home() / ".ollama" / "models")


def normalize(model: Any) -> str:
    if not isinstance(model, str) or len(model.strip()) > 128 or not _NAME.fullmatch(model.strip()):
        raise HTTPException(400, "Enter an Ollama model ID such as model:tag.")
    model = model.strip()
    return model if ":" in model else f"{model}:latest"


def check_model(model: str) -> dict[str, Any]:
    machine = catalog.machine_profile(cache_dir=_models_dir())
    memory, free = machine["memory_gb"], machine["free_disk_gb"]
    out: dict[str, Any] = {"model": model, "installed": False, "size_bytes": None, "need_gb": None,
                           "memory_gb": memory, "free_disk_gb": free, "fit": "unknown", "disk": "unknown",
                           "ollama": "running", "can_download": False, "message": ""}
    try:
        records = _ollama_json("api/tags", None, 2).get("models") or []
    except Exception:
        return {**out, "ollama": "not_running", "message": "Start Ollama, then check again."}
    record = next((r for r in records if isinstance(r, dict) and model in {r.get("name"), r.get("model")}), None)
    size = record.get("size") if record else None
    out["installed"] = record is not None
    if not isinstance(size, int) or isinstance(size, bool):
        try:
            size = _registry_size(model)
        except LookupError:
            raise HTTPException(404, f"Ollama has no model called {model}.") from None
    if isinstance(size, int) and size > 0:
        need = size / GIB * 1.2 + 1  # estimate: weights plus runtime/context overhead
        out["size_bytes"], out["need_gb"] = size, round(need, 1)
        if memory:
            out["fit"] = "fits" if need <= 0.6 * memory else "tight" if need <= 0.75 * memory else "too_large"
        if free is not None:
            out["disk"] = "ok" if free * catalog.GB >= (0 if out["installed"] else size) + catalog.DISK_HEADROOM_BYTES else "insufficient"
    out["can_download"] = out["fit"] != "too_large" and out["disk"] != "insufficient"
    out["message"] = ("Too large for this Mac's memory." if out["fit"] == "too_large"
                      else "Not enough free disk space." if out["disk"] == "insufficient" else "")
    return out


@router.post("/api/models/local_ai/check")
def check(payload: dict) -> dict:
    return check_model(normalize(payload.get("model")))


@router.get("/api/models/local_ai/free-space")
def free_space() -> dict:
    """The same reading as in the check, without asking Ollama's website."""
    return {"free_disk_gb": catalog.machine_profile(cache_dir=_models_dir())["free_disk_gb"]}


def _set(ctx, **fields) -> None:
    with ctx.local_install_lock:
        ctx.local_install.update(fields)


# ponytail: keyword match on Ollama's error text; use its error codes if it ever exposes them.
def _plain_pull_error(text: str) -> str:
    offline = ("no such host", "dial tcp", "connection refused", "connection reset", "network is unreachable",
               "timeout", "deadline exceeded", "max retries exceeded", "unexpected eof")
    if not any(word in text.lower() for word in offline):
        return text
    log.info("Model download failed: %s", text)
    return "The download stopped. Check your internet connection, then try again."


def _install(ctx, model: str) -> None:
    cancel = ctx.local_install_cancel
    try:
        pull = _ollama_pull(model)
        try:
            for line in pull:
                if cancel.is_set():
                    break
                if line.get("error"):
                    raise RuntimeError(_plain_pull_error(str(line["error"])))
                _set(ctx, **{k: line[k] for k in ("completed", "total") if k in line})
        finally:
            pull.close()
        if cancel.is_set():
            return _set(ctx, state="cancelled", message="Download cancelled.")
        _set(ctx, state="loading", message="")
        try:
            lease = ctx.inference.try_acquire("model-load")
        except BusyError:
            raise RuntimeError("Local AI is busy; try again in a moment.") from None
        try:
            _ollama_json("api/generate", {"model": model, "prompt": "", "keep_alive": "5m", "stream": False}, 300)
        finally:
            lease.release()
        if cancel.is_set():
            return _set(ctx, state="cancelled", message="Download cancelled.")
        if LocalOllamaClient(model).inspect()["status"] != "ready":
            raise RuntimeError("Ollama could not load this model.")
        ctx.dictation_prefs.update({"local_model": model})
        _set(ctx, state="ready", message="")
    except Exception as exc:
        log.info("Local model install failed.", exc_info=True)
        _set(ctx, state="failed",
             message=str(exc) if isinstance(exc, RuntimeError) else "The model could not be downloaded or loaded.")


@router.post("/api/models/local_ai/install", status_code=202)
def install(ctx: Ctx, payload: dict) -> dict:
    model = normalize(payload.get("model"))
    with ctx.local_install_lock:
        if ctx.local_install["state"] in _BUSY:
            raise HTTPException(409, "Another model is already being installed.")
        ctx.local_install.update(state="downloading", model=model, completed=0, total=0, message="")
        ctx.local_install_cancel.clear()
    try:
        report = check_model(model)
        if not report["can_download"]:
            raise HTTPException(409, report["message"] or "This model can't be installed on this Mac.")
    except BaseException:
        _set(ctx, state="idle", model=None)
        raise
    threading.Thread(target=_install, args=(ctx, model), daemon=True).start()
    return install_status(ctx)


@router.get("/api/models/local_ai/install")
def install_status(ctx: Ctx) -> dict:
    with ctx.local_install_lock:
        return dict(ctx.local_install)


@router.delete("/api/models/local_ai/install")
def cancel_install(ctx: Ctx) -> dict:
    ctx.local_install_cancel.set()
    return install_status(ctx)
