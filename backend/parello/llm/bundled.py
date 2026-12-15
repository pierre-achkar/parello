"""Start the Ollama that ships inside the Mac app, unless one is already running.

The standalone app sets `PARELLO_OLLAMA_BIN`. A user's own Ollama (the menu bar
app or `ollama serve`) always wins: Parello only starts its copy when nothing
answers on the usual local address, and both share `~/.ollama/models`.
"""

from __future__ import annotations

import logging
import os
import subprocess
import urllib.request
from typing import Optional

from .ollama import DICTATION_BASE_URL

log = logging.getLogger(__name__)


def _answers(url: str) -> bool:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"{url}/api/version", timeout=0.5):
            return True
    except OSError:
        return False


def start(binary: Optional[str] = None, url: str = DICTATION_BASE_URL) -> Optional[subprocess.Popen]:
    """Return the started process, or None when there is nothing to start."""
    binary = binary or os.environ.get("PARELLO_OLLAMA_BIN")
    if not binary or not os.access(binary, os.X_OK) or _answers(url):
        return None
    try:
        # ponytail: a backend killed with SIGKILL leaves this running; the next launch reuses it.
        process = subprocess.Popen(
            [binary, "serve"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            # OLLAMA_NO_CLOUD: without it an idle Ollama keeps a connection to ollama.com open.
            env={**os.environ, "OLLAMA_HOST": url.split("//", 1)[1], "OLLAMA_NO_CLOUD": "1"},
        )
    except OSError:
        log.warning("The bundled Ollama could not be started.", exc_info=True)
        return None
    log.info("Started the bundled Ollama.")
    return process
