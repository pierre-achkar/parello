"""Add an Ollama model by ID: fit check, then a validated install."""

from __future__ import annotations

import contextlib
import functools
import http.client
import json
import logging
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Iterator

from fastapi import APIRouter, HTTPException

from ...core import catalog
from ...core.inference import BusyError
from ...core.model_preparation import DOWNLOAD_STOPPED, plain_download_error
from ...dictation.cleanup import LocalOllamaClient
from ...llm.ollama import DICTATION_BASE_URL
from ..deps import Ctx

router = APIRouter(tags=["models"])
log = logging.getLogger(__name__)

_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]*(/[a-z0-9._-]+)*(:[A-Za-z0-9._-]+)?$")
REGISTRY = "https://registry.ollama.ai/v2"
_BUSY = ("downloading", "loading", "cancelling")
_PIECE = re.compile(r"sha256-([0-9a-f]{64})(?:[.-].+)?")  # finished, or still being written (.tmp)
_DIGEST = re.compile(rb"sha256:([0-9a-f]{64})")
_MANIFEST_MAX = 16 * 2**20
_SETTLE_SECONDS = 1.0  # Ollama stops writing within a second of the closed connection (measured, 0.40.21)
_NOT_LOADED = "The model is downloaded, but it could not start. Close other apps to free memory, then try again."


def _opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _ollama_json(path: str, payload: dict | None, timeout: float) -> dict:
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(f"{DICTATION_BASE_URL}/{path}", data=data,
                                 headers={"Content-Type": "application/json"})
    with _opener().open(req, timeout=timeout) as r:
        return json.load(r)


def _ollama_pull(model: str, on_open: Callable[[Callable[[], None]], None] | None = None) -> Iterator[dict]:
    """Yield Ollama's streamed pull progress; closing the generator closes the connection.

    `on_open` is handed a function that ends the stream from another thread. A stalled download sends no line
    for over a minute (measured), so a read that is waiting has to be woken up for Cancel to work."""
    url = urllib.parse.urlsplit(DICTATION_BASE_URL)
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=60)  # no proxy, like _opener()
    try:
        conn.request("POST", "/api/pull", json.dumps({"model": model, "stream": True}),
                     {"Content-Type": "application/json"})
        sock = conn.sock
        if on_open:
            on_open(lambda: sock.shutdown(socket.SHUT_RDWR))
        response = conn.getresponse()
        if response.status >= 400:
            raise OSError(f"Ollama answered {response.status}.")
        for line in response:
            if line.strip():
                yield json.loads(line)
    finally:
        conn.close()


@functools.lru_cache(maxsize=8)  # failures raise and are not remembered
def _registry_manifests(model: str) -> tuple[dict, ...]:
    """The model's build manifests from the Ollama registry (several when it ships as GGUF and MLX)."""
    name, _, tag = model.partition(":")
    parts = name.split("/")
    namespace, short = (parts[0], parts[1]) if len(parts) == 2 else ("library", parts[0])

    def manifest(ref: str) -> dict:
        req = urllib.request.Request(f"{REGISTRY}/{namespace}/{short}/{ref}", headers={
            "Accept": "application/vnd.ollama.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"})
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.load(r)

    found = manifest(f"manifests/{tag}")
    if "manifests" not in found:
        return (found,)
    return tuple({"_digest": child["digest"], **manifest(f"blobs/{child['digest']}")} for child in found["manifests"])


def _in_registry(model: str) -> bool:
    """False for models kept on other hosts, which the Ollama registry cannot describe."""
    parts = model.partition(":")[0].split("/")
    return len(parts) == 1 or (len(parts) == 2 and "." not in parts[0])


def _registry_size(model: str) -> int | None:
    """Bytes of the model's layers from the Ollama registry; None if unknowable; LookupError if unknown to it."""
    if not _in_registry(model):
        return None

    def total(found: dict) -> int | None:
        sizes = [x.get("size") for x in [found.get("config") or {"size": 0}, *found["layers"]]]
        return sum(sizes) if all(isinstance(s, int) for s in sizes) else None

    try:
        # One model can come in several builds (GGUF, MLX) and Ollama picks one itself.
        # ponytail: report the largest so the label and disk check never understate.
        totals = [total(found) for found in _registry_manifests(model)]
        return max(totals) if totals and all(totals) else None
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise LookupError(model) from exc
        return None
    except Exception:
        return None


def _registry_pieces(model: str) -> frozenset[str]:
    """Hex digests of every piece of every build of the model; empty if they cannot be known."""
    if not _in_registry(model):
        return frozenset()
    try:
        digests: list[str] = []
        for found in _registry_manifests(model):
            digests += [x["digest"] for x in [found.get("config"), *found["layers"]] if x]
            if "_digest" in found:
                digests.append(found["_digest"])
        return frozenset(d.removeprefix("sha256:") for d in digests)
    except Exception:
        return frozenset()


def _models_dir() -> Path:
    return Path(os.environ.get("OLLAMA_MODELS") or Path.home() / ".ollama" / "models")


def _digests_in_use(store: Path) -> set[str]:
    """Every piece an installed model needs: named in a manifest, or in a manifest that is itself kept as a piece."""
    todo: list[str] = []
    for root in ("manifests", "manifests-v2"):
        for path in (store / root).rglob("*"):
            if path.is_symlink():
                todo.append(os.readlink(path).rpartition("sha256-")[2])
            if path.is_file():
                todo += [d.decode() for d in _DIGEST.findall(path.read_bytes())]
    keep: set[str] = set()
    while todo:
        digest = todo.pop()
        if digest in keep:
            continue
        keep.add(digest)
        blob = store / "blobs" / f"sha256-{digest}"
        if blob.is_file() and blob.stat().st_size <= _MANIFEST_MAX:
            with blob.open("rb") as f:
                if f.read(1) == b"{":  # a manifest kept as a piece names further pieces
                    todo += [d.decode() for d in _DIGEST.findall(b"{" + f.read())]
    return keep


def _remove_unfinished(pieces: frozenset[str]) -> None:
    """After Cancel: delete this model's downloaded pieces, except any an installed model also uses."""
    if not pieces:
        return
    store = _models_dir()
    try:
        for _ in range(5):  # look again until a pass finds nothing left
            time.sleep(_SETTLE_SECONDS)
            keep = _digests_in_use(store)
            found = [p for p in (store / "blobs").iterdir()
                     if (m := _PIECE.fullmatch(p.name)) and m[1] in pieces and m[1] not in keep]
            for path in found:
                path.unlink(missing_ok=True)
            if not found:
                break
    except OSError:
        log.info("The cancelled download could not be removed.", exc_info=True)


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
        need, out["fit"] = catalog.memory_fit(size, memory)
        out["size_bytes"], out["need_gb"] = size, round(need, 1)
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
               "timeout", "deadline exceeded", "max retries exceeded", "unexpected eof", "no space left")
    if not any(word in text.lower() for word in offline):
        return text
    log.info("Model download failed: %s", text)
    return plain_download_error(text)


def _install(ctx, model: str) -> None:
    cancel = ctx.local_install_cancel

    def opened(stop: Callable[[], None]) -> None:
        with ctx.local_install_lock:
            ctx.local_install_stop = stop
        if cancel.is_set():  # cancelled before there was a connection to end
            stop()

    try:
        # Cached by the check in install(), unless the model is already installed (then it does not ask the registry).
        pieces = _registry_pieces(model)
        # Ollama reports each part of a model on its own: {part: (completed, total)}.
        # ponytail: the total grows as Ollama names each part, so the percent steps back once when a second
        # large part starts; take the total from the registry manifest if that ever matters.
        parts: dict[str, tuple[int, int]] = {}
        pull = _ollama_pull(model, opened)
        try:
            for line in pull:
                if cancel.is_set():
                    break
                if line.get("error"):
                    raise RuntimeError(_plain_pull_error(str(line["error"])))
                if "total" in line:  # "completed" is left out while it is 0
                    total = line["total"]
                    parts[line.get("digest", "")] = (min(line.get("completed", 0), total), total)
                    _set(ctx, completed=sum(c for c, _ in parts.values()), total=sum(t for _, t in parts.values()))
        except TimeoutError:
            # A stalled download: Ollama sends no line and no error (measured: silent for 80 s).
            if not cancel.is_set():
                raise RuntimeError(DOWNLOAD_STOPPED) from None
        except Exception:
            if not cancel.is_set():  # Cancel ends a waiting read by closing the connection
                raise
        finally:
            ctx.local_install_stop = None
            pull.close()
        if cancel.is_set():
            _remove_unfinished(pieces)
            return _set(ctx, state="cancelled", message="Download cancelled.")
        _set(ctx, state="loading", message="")
        # A recording or brief may be running: skip the test load, the model loads when it is first needed.
        with contextlib.suppress(BusyError):
            with ctx.inference.try_acquire("model-load"):
                try:
                    _ollama_json("api/generate",
                                 {"model": model, "prompt": "", "keep_alive": "5m", "stream": False}, 300)
                except (OSError, ValueError) as exc:
                    raise RuntimeError(_NOT_LOADED) from exc
        if cancel.is_set():
            return _set(ctx, state="cancelled", message="Download cancelled.")
        if LocalOllamaClient(model).inspect()["status"] != "ready":
            raise RuntimeError(_NOT_LOADED)
        ctx.dictation_prefs.update({"local_model": model})
        _set(ctx, state="ready", message="")
    except Exception as exc:
        log.info("Local model install failed.", exc_info=True)
        _set(ctx, state="failed",
             message=str(exc) if isinstance(exc, RuntimeError) else "The model could not be downloaded. Try again.")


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
    with ctx.local_install_lock:
        if ctx.local_install["state"] in ("downloading", "loading"):
            ctx.local_install["state"] = "cancelling"
        ctx.local_install_cancel.set()  # before the connection closes, so the install sees a cancel, not an error
        stop = ctx.local_install_stop
    if stop:
        try:
            stop()
        except OSError:
            pass  # already closed
    return install_status(ctx)
