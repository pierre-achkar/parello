"""Launch the loopback backend owned by the native Parello desktop app."""

from __future__ import annotations

import argparse
import asyncio
import errno
import fcntl
import json
import logging
import os
import secrets
import socket
import sys
import threading
import time
from pathlib import Path
from typing import Optional
from urllib.error import URLError
from urllib.request import ProxyHandler, Request, build_opener

from .. import __version__
from ..api.desktop_auth import DESKTOP_PROTOCOL_VERSION
from . import _common

log = logging.getLogger(__name__)


def default_state_root() -> Path:
    return Path.home() / "Library" / "Application Support" / "Parello"


def parse_args(argv: Optional[list[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="python -m parello.cli.desktop",
        description="Start the authenticated loopback backend for Parello Desktop.",
    )
    parser.add_argument("--port", type=int, default=0, help="Loopback port; zero chooses an ephemeral port.")
    parser.add_argument("--state-root", type=Path, default=default_state_root())
    return parser.parse_args(argv)


def _state_root(path: Path) -> Path:
    root = path.expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(root, 0o700)
    return root


def _acquire_instance_lock(root: Path) -> int:
    path = root / "desktop-backend.lock"
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EACCES, errno.EAGAIN):
            raise RuntimeError("A Parello desktop backend already owns this state directory.") from None
        raise
    return fd


def _bind_loopback(port: int) -> tuple[socket.socket, int]:
    if not 0 <= port <= 65535:
        raise ValueError("port must be between 0 and 65535")
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen(128)
        listener.setblocking(False)
        return listener, int(listener.getsockname()[1])
    except Exception:
        listener.close()
        raise


def _readiness_probe(port: int, token: str) -> bool:
    url = f"http://127.0.0.1:{port}/api/desktop/health"
    opener = build_opener(ProxyHandler({}))
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        request = Request(url, headers={"Authorization": f"Bearer {token}"})
        try:
            with opener.open(request, timeout=1.0) as response:
                health = json.load(response)
            return (
                health.get("status") == "ok"
                and health.get("protocol_version") == DESKTOP_PROTOCOL_VERSION
                and health.get("version") == __version__
            )
        except (OSError, URLError, ValueError, json.JSONDecodeError):
            time.sleep(0.05)
    return False


def _application(state_root: Path, token: str, port: int):
    from ..api import create_app

    return create_app(
        input_dir=state_root / "Input",
        output_dir=state_root / "Transcripts",
        default_output_parent=Path(os.environ.get("PARELLO_QA_HOME") or Path.home()) / "Documents" / "Parello",
        state_file=state_root / "jobs.json",
        settings_file=state_root / "settings.json",
        dictionary_file=state_root / "dictionary.json",
        snippets_file=state_root / "snippets.json",
        allowed_hosts=["127.0.0.1"],
        desktop_token=token,
        desktop_port=port,
    )


def main(argv: Optional[list[str]] = None) -> int:
    args = parse_args(argv)
    if not 0 <= args.port <= 65535:
        log.error("Port must be between 0 and 65535.")
        return 2

    logging.basicConfig(stream=sys.stderr, level=logging.INFO, format="%(levelname)s | %(message)s")
    state_root = _state_root(args.state_root)
    server_lock = _acquire_instance_lock(state_root)
    listener: Optional[socket.socket] = None
    ollama = None
    try:
        listener, port = _bind_loopback(args.port)
        token = secrets.token_urlsafe(32)
        app = _application(state_root, token, port)
        from ..llm import bundled

        ollama = bundled.start()

        import uvicorn

        class _ReadyServer(uvicorn.Server):
            ready_announced = False

            async def startup(self, sockets=None) -> None:
                await super().startup(sockets=sockets)
                if self.should_exit:
                    return
                if not await asyncio.to_thread(_readiness_probe, port, token):
                    log.error("Desktop backend did not pass its authenticated readiness check.")
                    self.should_exit = True
                    return
                handshake = {
                    "version": DESKTOP_PROTOCOL_VERSION,
                    "port": port,
                    "token": token,
                    "pid": os.getpid(),
                }
                sys.stdout.write(json.dumps(handshake, separators=(",", ":")) + "\n")
                sys.stdout.flush()
                self.ready_announced = True
                if not sys.stdin.isatty():
                    threading.Thread(
                        target=_watch_owner_pipe,
                        args=(self,),
                        name="parello-desktop-owner-watch",
                        daemon=True,
                    ).start()

        server = _ReadyServer(uvicorn.Config(
            app,
            host="127.0.0.1",
            port=port,
            log_level="warning",
            access_log=False,
            # Longer than the pages' 5 s reload. uvicorn's own 5 s closed the connection just as the next request arrived.
            timeout_keep_alive=75,
        ))
        server.run(sockets=[listener])
        return 0 if server.ready_announced else 1
    finally:
        if ollama is not None:
            ollama.terminate()
        if listener is not None:
            listener.close()
        os.close(server_lock)


def _watch_owner_pipe(server) -> None:
    """Shut down this backend if its owning native process disappears."""
    try:
        while os.read(sys.stdin.fileno(), 4096):
            pass
    except OSError:
        pass
    server.should_exit = True


def entrypoint() -> int:
    return _common.run(main)


if __name__ == "__main__":
    raise SystemExit(entrypoint())
