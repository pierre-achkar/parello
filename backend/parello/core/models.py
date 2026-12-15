"""Model cache inspection.

The first run of any model downloads weights -- 2.5 GB for Parakeet.
Without this check the UI shows a progress bar creeping toward 95% for four
minutes with no explanation, which reads as a hang. Knowing up front whether a
model is cached lets the job say what it is actually doing.
"""

from __future__ import annotations

import logging
import os
import tempfile
import threading
from pathlib import Path
from typing import Iterable, Optional

log = logging.getLogger(__name__)
cache_lock = threading.RLock()
PREPARED_REF = "parello-prepared"


def hub_cache_dir() -> Path:
    for var in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        value = os.getenv(var)
        if value:
            return Path(value).expanduser()
    home = os.getenv("HF_HOME")
    if home:
        return Path(home).expanduser() / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def _prepared_ref(cache_dir: Path, repo_id: str) -> Path:
    return cache_dir / f"models--{repo_id.replace('/', '--')}" / "refs" / PREPARED_REF


def record_prepared_revision(cache_dir: str, repo_id: str, revision: str) -> None:
    """Publish a verified snapshot without changing Hugging Face's main ref."""
    ref = _prepared_ref(Path(cache_dir), repo_id)
    ref.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=ref.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(revision)
            file.flush()
            temporary.replace(ref)
        finally:
            temporary.unlink(missing_ok=True)


def is_cached(repo_id: Optional[str]) -> bool:
    """True if `repo_id` already has a materialised snapshot on disk.

    Deliberately a filesystem check rather than a hub API call: it must be fast
    and must not need the network, since its whole purpose is deciding what to
    tell the user *before* any network work begins.
    """
    if not repo_id or Path(repo_id).exists():
        return True  # a local path, nothing to download
    if "/" not in repo_id:
        return True  # a bare alias; unknowable here

    folder = hub_cache_dir() / f"models--{repo_id.replace('/', '--')}"
    snapshots = folder / "snapshots"
    if not snapshots.is_dir():
        return False
    if not any(child.is_dir() and any(child.iterdir()) for child in snapshots.iterdir()):
        return False

    # A snapshot appears as soon as the *first* small file lands, so an
    # interrupted run leaves a directory holding nothing but config.json and
    # looks fully cached. huggingface_hub parks the bytes it is still fetching
    # in `<sha>.incomplete` alongside the finished blobs, so their presence is
    # what separates "downloaded" from "partway through" -- and calling a
    # half-download cached costs the caller the long budget it needed.
    blobs = folder / "blobs"
    if blobs.is_dir() and any(blobs.glob("*.incomplete")):
        return False
    return True


def resolve_cached_path(
    model_id_or_path: Optional[str],
    *,
    required_files: Iterable[str] = (),
) -> Optional[Path]:
    """Resolve a complete local model directory without allowing a download.

    Unlike :func:`is_cached`, this returns the concrete snapshot path that
    inference libraries can load directly. Hub lookup is always
    ``local_files_only``; callers that need a download must do that in an
    explicit preparation action before calling this function.
    """
    if not model_id_or_path:
        return None

    required_files = tuple(required_files)
    candidate = Path(model_id_or_path).expanduser()
    if candidate.exists():
        path = candidate.resolve()
    else:
        if "/" not in model_id_or_path:
            return None
        try:
            from huggingface_hub import snapshot_download
        except ImportError:
            return None

        cache_dir = hub_cache_dir()
        revisions = ({"revision": PREPARED_REF}, {}) if _prepared_ref(cache_dir, model_id_or_path).is_file() else ({},)
        for revision in revisions:
            try:
                path = Path(snapshot_download(
                    repo_id=model_id_or_path,
                    cache_dir=str(cache_dir),
                    local_files_only=True,
                    **revision,
                )).resolve()
            except Exception:
                continue
            if path.is_dir() and all((path / filename).is_file() for filename in required_files):
                return path
        return None

    if not path.is_dir():
        return None
    if any(not (path / filename).is_file() for filename in required_files):
        return None
    return path


def resolve_inference_model(backend: str, model_id_or_path: Optional[str]) -> Path:
    """Resolve a complete ASR model locally before calling a backend loader.

    Only the registered Hub model for a backend, a catalog model, or a
    complete user-provided local directory is admitted. Hub
    resolution is local-files-only; a missing model must be prepared explicitly
    in Settings before inference.
    """
    from ..dictation.stt import MODEL_IDS, _has_complete_weights, _required_files
    from . import catalog
    from .asr import DEFAULT_MODELS

    if backend not in MODEL_IDS:
        raise RuntimeError("Choose a supported speech model and prepare it in Settings before transcription.")
    requested = str(model_id_or_path or "").strip()
    if not requested:
        raise RuntimeError("Prepare a supported speech model in Settings before transcription.")

    candidate = Path(requested).expanduser()
    if candidate.exists():
        lookup = str(candidate)
    else:
        registered = MODEL_IDS[backend]
        aliases = {registered, DEFAULT_MODELS.get(backend)}
        if catalog.admits(backend, requested):
            lookup = requested
        elif requested in aliases:
            lookup = registered
        else:
            raise RuntimeError(
                "This speech model is not available locally. Prepare a supported model in Settings › Models before transcription."
            )

    required = _required_files(backend)
    path = resolve_cached_path(lookup, required_files=required)
    if path is None or not _has_complete_weights(path, backend):
        raise RuntimeError(
            "The speech model is missing, incomplete, or unreadable. Prepare it in Settings before transcription; Parello will not download models during inference."
        )

    # Preparation records immutable Hub metadata separately. Inference checks
    # that the local structure is loadable without hashing multi-gigabyte model
    # files again; this message distinguishes that from verified preparation.
    log.info(
        "Using cached %s speech model; artifact integrity is unverified during inference. "
        "Settings Models reports verified preparation separately.",
        backend,
    )
    return path


# Approximate download sizes, so the message can say how long to expect to wait.
KNOWN_SIZES = {
    "mlx-community/parakeet-tdt-0.6b-v3": "2.5 GB",
    "pyannote/speaker-diarization-community-1": "31 MB",
    "pyannote/speaker-diarization-3.1": "26 MB",
}


def download_note(repo_id: Optional[str]) -> Optional[str]:
    """A user-facing sentence if `repo_id` is about to be downloaded, else None."""
    if is_cached(repo_id):
        return None
    size = KNOWN_SIZES.get(repo_id or "")
    detail = f" (about {size})" if size else ""
    return f"Downloading {repo_id}{detail} — this happens once, then it is cached."
