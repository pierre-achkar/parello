#!/usr/bin/env python3
"""Model steps for scripts/setup.sh. Each command does one thing and prints plain text.

  status           print "asr ready|missing", "speakers ready|missing", "token set|unset"
  prepare-asr      download the default speech model with the app's verified preparation
  prepare-speakers download the speaker model (needs the Hugging Face token)
  token            ask for a Hugging Face token (hidden) and save it to ~/.parello/.env

Nothing here runs unless setup.sh asks for it after the user said yes.
"""

from __future__ import annotations

import getpass
import os
import sys
import time
from pathlib import Path

from parello.core import catalog, diarization, model_preparation as prep, models
from parello.core.env import default_env_files

STATE_ROOT = Path.home() / "Library" / "Application Support" / "Parello"
USER_ENV = Path.home() / ".parello" / ".env"


def token_or_none() -> str | None:
    try:
        return diarization.resolve_token(None, default_env_files())
    except RuntimeError:
        return None


def prepare_asr() -> int:
    model = prep.setup_model("parakeet", catalog.PARAKEET_ID)
    spec = prep.PreparationSpec(
        request_id="setup", model=model, cache_dir=str(models.hub_cache_dir()),
        manifest_dir=str(STATE_ROOT / "model-preparation-manifests"))
    worker = prep.ProcessPreparationWorker(spec)
    worker.start()
    last = {}
    while worker.is_alive() or last.get("phase") not in {"ready", "failed"}:
        event = worker.read_event()
        if event:
            last = event
            done, total = event.get("bytes_downloaded"), event.get("bytes_total")
            if event["phase"] == "downloading" and total:
                print(f"\r  downloading {done / 1e9:.2f} / {total / 1e9:.2f} GB", end="", flush=True)
        elif not worker.is_alive():
            break
        time.sleep(0.5)
    worker.join(5)
    print()
    if last.get("phase") != "ready":
        print(f"  failed: {last.get('error', 'the download did not finish')}")
        return 1
    print("  ready (checked against the published file list)")
    return 0


def prepare_speakers() -> int:
    token = token_or_none()
    if not token:
        print("  no Hugging Face token configured")
        return 1
    from huggingface_hub import snapshot_download

    try:
        snapshot_download(diarization.DEFAULT_MODEL, token=token, cache_dir=str(models.hub_cache_dir()))
    except Exception as exc:
        print(f"  failed: {type(exc).__name__}. Did you accept the terms at "
              f"https://huggingface.co/{diarization.DEFAULT_MODEL} ?")
        return 1
    print("  ready")
    return 0


def save_token() -> int:
    if token_or_none():
        print("  a token is already configured; leaving it as is")
        return 0
    value = getpass.getpass("  Paste your Hugging Face read token (input hidden, Enter to skip): ").strip()
    if not value:
        print("  skipped; speaker labels stay off until a token is added")
        return 0
    USER_ENV.parent.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(USER_ENV, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a") as handle:
        handle.write(f"HF_TOKEN={value}\n")
    os.chmod(USER_ENV, 0o600)
    print(f"  saved to {USER_ENV}")
    return 0


def main(argv: list[str]) -> int:
    command = argv[0] if argv else ""
    if command == "status":
        print("asr", "ready" if catalog.is_ready("parakeet", catalog.PARAKEET_ID) else "missing")
        print("speakers", "ready" if models.is_cached(diarization.DEFAULT_MODEL) else "missing")
        print("token", "set" if token_or_none() else "unset")
        return 0
    commands = {"prepare-asr": prepare_asr, "prepare-speakers": prepare_speakers, "token": save_token}
    if command not in commands:
        print(__doc__)
        return 2
    return commands[command]()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
