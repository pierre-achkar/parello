"""Local speech-to-text (Parakeet) and speaker diarization for Apple Silicon.

The Mac app runs the API in `parello.cli.desktop`. Transcription is the fast,
cheap half; diarization is the slow half, run once on the same audio and merged
with the transcript.
"""

from __future__ import annotations

import os
import warnings

# These must run before torch is imported anywhere in the process, so they live
# in the package __init__ rather than in the module that needs them: importing
# any parello submodule guarantees they have already been applied.
#
# MPS fallback lets ops without a Metal kernel drop to CPU rather than abort a
# long diarization run.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

# huggingface_hub's Xet transfer stalls partway through a large download here:
# reproducibly dead at ~128 MiB of parakeet's 2.5 GB weights, process alive,
# bytes no longer moving -- and it stalls the same way outside this package, so
# it is the transfer layer rather than anything we do. The plain HTTPS path
# pulls the same file at ~14 MB/s without pausing. A model download that hangs
# forever is far worse than one that misses out on Xet's dedup, so this opts
# out by default; `HF_HUB_DISABLE_XET=0` in the environment takes it back.
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

# We decode audio ourselves via the ffmpeg binary, so pyannote's torchcodec
# loader is never used -- but importing it still complains when the installed
# torchcodec does not match the system ffmpeg.
warnings.filterwarnings("ignore", message=r"(?s).*torchcodec.*", category=UserWarning)
warnings.filterwarnings("ignore", message=r"(?s).*TensorFloat-32.*")

__version__ = "0.1.0"
__all__ = ["__version__"]
