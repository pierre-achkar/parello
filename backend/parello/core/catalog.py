"""The beta's shared speech model and separate optional polishing model."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import Any, Callable, Optional

SPEECH_ROLES = ("dictation", "live", "final")
ROLES = (*SPEECH_ROLES, "polishing")
FAMILIES = ("parakeet",)
GB = 1_000_000_000
LOW_MEMORY_GB = 16
DISK_HEADROOM_BYTES = 2 * GB
LARGE_MEMORY_GB = 24
POLISHING_DEFAULT = "qwen3.5:4b"
# The lightest model measured: the suggestion below 16 GB of memory, where the 4B's ~6 GB is too much.
POLISHING_SMALL = "qwen3.5:2b"
# Measured best for polishing and briefs (docs/benchmarks/2026-12-26-local-models.md);
# its ~10 GB footprint makes it the default only from 24 GB of memory.
POLISHING_LARGE = "gemma4:e4b"
PARAKEET_ID = "mlx-community/parakeet-tdt-0.6b-v3"

# Sentences that people read in more than one place.
SPEECH_MODEL_NEEDED = "Parello needs its speech model first. Download it in Settings › Models."
SPEECH_UNAVAILABLE = "Speech recognition isn’t available in this installation. Reinstall Parello."
SPEAKER_LABELS_NEEDED = "Download speaker labels in Settings › Models first, then try again."
LANGUAGE_UNSUPPORTED = "The speech model does not support this language."

ENTRIES: tuple[dict[str, Any], ...] = (
    {"id": PARAKEET_ID, "family": "parakeet", "label": "Parakeet TDT v3",
     "roles": SPEECH_ROLES, "languages": "25 European languages, including English and German",
     "size_bytes": int(2.5 * GB), "size_label": "2.5 GB"},
    # Download sizes from Ollama's registry (December 2026), shown as labels; the install itself
    # checks the exact size and the free disk space.
    {"id": POLISHING_SMALL, "family": "ollama", "label": "Qwen 3.5 2B (Ollama)",
     "roles": ("polishing",), "languages": "English and German",
     "size_bytes": int(3.2 * GB), "size_label": "3.2 GB"},
    {"id": POLISHING_DEFAULT, "family": "ollama", "label": "Qwen 3.5 4B (Ollama)",
     "roles": ("polishing",), "languages": "English and German",
     "size_bytes": int(4.0 * GB), "size_label": "4 GB"},
    {"id": POLISHING_LARGE, "family": "ollama", "label": "Gemma 4 E4B (Ollama)",
     "roles": ("polishing",), "languages": "English, German and many more", "license": "Apache-2.0",
     "size_bytes": int(9.5 * GB), "size_label": "9.5 GB"},
)

_REPO_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")


def entry(model_id: str) -> Optional[dict[str, Any]]:
    return next((item for item in ENTRIES if item["id"] == model_id), None)


def valid_repo_id(value: object) -> bool:
    return isinstance(value, str) and bool(_REPO_ID.fullmatch(value)) and ".." not in value


def decode_selection(value: object, role: str) -> Optional[dict[str, Any]]:
    """Ignore retired choices while leaving the rest of saved preferences intact."""
    known = entry(value) if isinstance(value, str) else None
    if known and role in known["roles"]:
        return {"model": value, "family": known["family"], "custom": False}
    return None


def admits(backend: str, model_id: str) -> bool:
    known = entry(model_id)
    return bool(known and known["family"] == backend)


def supports_speech_language(language: str) -> bool:
    from ..dictation.stt import PARAKEET_LANGUAGES, configured_language_codes

    return PARAKEET_LANGUAGES.issuperset(configured_language_codes(language))


def _sysctl(name: str) -> Optional[str]:
    try:
        # By its full path: an app can be started with a search path that lacks /usr/sbin.
        out = subprocess.run(["/usr/sbin/sysctl", "-n", name], capture_output=True, text=True, timeout=3, check=True)
        return out.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None


def machine_profile(
    sysctl: Callable[[str], Optional[str]] = _sysctl,
    disk_usage: Callable[[Any], Any] = shutil.disk_usage,
    cache_dir: Optional[Path] = None,
) -> dict[str, Any]:
    from . import models

    memsize = sysctl("hw.memsize")
    chip = sysctl("machdep.cpu.brand_string")
    path = Path(cache_dir) if cache_dir else models.hub_cache_dir()
    while not path.exists() and path != path.parent:
        path = path.parent
    try:
        free = disk_usage(path).free // (GB // 10) / 10  # one decimal, never more than there is
    except OSError:
        free = None
    return {
        "chip": chip,
        "memory_gb": round(int(memsize) / 2**30) if memsize and memsize.isdigit() else None,
        "free_disk_gb": free,
    }


def total_memory_gb() -> Optional[int]:
    return machine_profile()["memory_gb"]


def is_low_memory(machine: dict) -> bool:
    memory = machine.get("memory_gb")
    return memory is not None and memory < LOW_MEMORY_GB


def disk_warning(model: dict, machine: dict) -> Optional[str]:
    size, free = model.get("size_bytes"), machine.get("free_disk_gb")
    if not size or free is None or free * GB >= size + DISK_HEADROOM_BYTES:
        return None
    spare = f" plus {DISK_HEADROOM_BYTES // GB} GB to spare" if free * GB >= size else ""
    return f"It needs {model['size_label']}{spare}, and {free:g} GB is free on this Mac."


def memory_fit(size_bytes: int, memory_gb: Optional[int]) -> tuple[float, str]:
    """What a loaded model needs (an estimate, in GiB) and how that sits in this Mac's memory."""
    need = size_bytes / 2**30 * 1.2 + 1  # estimate: weights plus runtime/context overhead
    if not memory_gb:
        return need, "unknown"
    return need, "fits" if need <= 0.6 * memory_gb else "tight" if need <= 0.75 * memory_gb else "too_large"


def recommend(role: str, language: Optional[str], machine: dict) -> dict[str, Any]:
    if role == "polishing":
        low = is_low_memory(machine)
        memory = machine.get("memory_gb")
        large = memory is not None and memory >= LARGE_MEMORY_GB
        if memory is None:
            reason = "Recommended: runs well on Macs with 16 GB of memory or more."
        elif low:
            reason = (f"The lightest model we tested. It may run slowly on this Mac’s {memory} GB of memory; "
                      "close other apps while using it.")
        elif large:
            reason = f"Recommended for this Mac’s {memory} GB of memory: the best cleanup and briefs in our tests."
        else:
            name = entry(POLISHING_LARGE)["label"].removesuffix(" (Ollama)")
            reason = (f"Recommended for this Mac’s {memory} GB of memory. {name} gives better results, "
                      "but may run slowly here.")
        model = POLISHING_LARGE if large else POLISHING_SMALL if low else POLISHING_DEFAULT
        return {"model": model, "low_memory": low, "reason": reason}
    if role not in SPEECH_ROLES:
        raise ValueError(f"Unknown model role: {role}")
    return {"model": PARAKEET_ID, "reason": "One download for dictation, live drafts, and final transcripts."}


def resolve(role: str, selection: object, language: Optional[str], machine: dict) -> dict[str, Any]:
    chosen = decode_selection(selection, role)
    if chosen:
        return {**chosen, "recommended": False}
    model = recommend(role, language, machine)["model"]
    known = entry(model)
    return {"model": model, "family": known["family"] if known else None, "custom": False, "recommended": True}


def is_ready(family: str, model_id: str) -> bool:
    """Complete local weights for `model_id`; never touches the network."""
    from . import models
    from ..dictation.stt import _has_complete_weights, _required_files

    path = models.resolve_cached_path(model_id, required_files=_required_files(family))
    return bool(path and _has_complete_weights(path, family))
