"""Loopback dictation transport with one serialized WebSocket writer."""

from __future__ import annotations

import asyncio
import contextlib
import queue
import uuid
from urllib.parse import urlsplit

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ...core import catalog
from ...dictation import cleanup as cleanup_module
from ...dictation import protocol
from ...dictation.service import DictationService
from ..context import AppContext
from ..deps import socket_context

router = APIRouter(tags=["dictation"])

MAX_EVENT_QUEUE = 512
MAX_AUDIO_FRAME_BYTES = 16 + 8 + protocol.MAX_SAMPLES_PER_FRAME * 4
TERMINAL_EVENTS = frozenset({"result", "cancelled", "error"})


def _origin_allowed(ws: WebSocket) -> bool:
    """Allow native clients without Origin and same-origin browser clients."""
    origin = ws.headers.get("origin")
    if origin is None:
        return True
    try:
        parsed = urlsplit(origin)
        target = ws.url
        if (parsed.scheme.lower() not in {"http", "https"}
                or parsed.username is not None or parsed.password is not None
                or parsed.hostname is None or parsed.path or parsed.query or parsed.fragment):
            return False
        target_scheme = {"ws": "http", "wss": "https"}.get(target.scheme.lower())
        if target_scheme is None or parsed.scheme.lower() != target_scheme:
            return False
        expected_host = target.hostname
        if expected_host is None or parsed.hostname.lower() != expected_host.lower():
            return False
        default_port = 443 if parsed.scheme.lower() == "https" else 80
        origin_port = parsed.port or default_port
        target_port = target.port or (443 if target_scheme == "https" else 80)
        return origin_port == target_port
    except ValueError:
        return False


@router.websocket("/api/dictation")
async def dictation_socket(ws: WebSocket) -> None:
    ctx: AppContext = socket_context(ws)
    if not _origin_allowed(ws):
        await ws.close(code=1008, reason="origin_not_allowed")
        return
    await ws.accept()
    outgoing: queue.Queue = queue.Queue(maxsize=MAX_EVENT_QUEUE)
    terminal = asyncio.Event()
    writer_failed = asyncio.Event()
    sequence = protocol.SequenceTracker()
    session_id: str | None = None
    started = False
    stop_task: asyncio.Task | None = None

    def emit(event: dict) -> bool:
        try:
            outgoing.put_nowait(event)
            return True
        except queue.Full:
            if event.get("type") == "partial":
                return True
            try:
                outgoing.put(event, timeout=0.5)
                return True
            except queue.Full:
                return False

    service = DictationService(
        stt=ctx.dictation_stt,
        cleanup=ctx.dictation_cleanup,
        # Pre-load the real cleanup model only; an injected (test) cleanup needs no model.
        warm_cleanup=cleanup_module.warm_model if ctx.dictation_cleanup is cleanup_module.cleanup_text else None,
        coordinator=ctx.inference,
        dictionary=ctx.dictionary,
        snippets=ctx.snippets,
        history_sink=ctx.dictation_history_sink,
        history_update=ctx.dictation_history_update,
        emit=emit,
    )

    async def writer() -> None:
        while True:
            try:
                event = await asyncio.to_thread(outgoing.get, True, 0.1)
            except queue.Empty:
                if writer_failed.is_set():
                    return
                continue
            try:
                encoded = protocol.encode_event(event).decode("utf-8")
                await ws.send_text(encoded)
            except (WebSocketDisconnect, RuntimeError):
                writer_failed.set()
                terminal.set()
                return
            if event["type"] in TERMINAL_EVENTS:
                terminal.set()
                return

    writer_task = asyncio.create_task(writer())

    async def run_start(owner: str, profile: dict) -> None:
        try:
            await asyncio.to_thread(service.prepare, owner)
        except Exception:
            service.fail(owner, "start_failed", "The local dictation session could not start.")

    async def wait_terminal() -> None:
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(terminal.wait(), timeout=2.0)

    async def reject(code: int, reason: str, owner: str | None = None) -> None:
        if owner is not None:
            await asyncio.to_thread(service.fail, owner, reason, reason)
            await wait_terminal()
        else:
            with contextlib.suppress(Exception):
                await ws.close(code=code, reason=reason[:120])

    try:
        while not terminal.is_set():
            receive_task = asyncio.create_task(ws.receive())
            terminal_task = asyncio.create_task(terminal.wait())
            done, _pending = await asyncio.wait(
                {receive_task, terminal_task}, return_when=asyncio.FIRST_COMPLETED
            )
            if terminal_task in done:
                receive_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await receive_task
                break
            terminal_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await terminal_task

            message = receive_task.result()
            if message.get("type") == "websocket.disconnect":
                break
            binary = message.get("bytes")
            if binary is not None:
                if session_id is None:
                    await reject(1008, "start_required")
                    break
                if len(binary) > MAX_AUDIO_FRAME_BYTES:
                    await reject(1009, "audio_frame_too_large", session_id)
                    break
                try:
                    audio = protocol.AudioFrame.decode(binary)
                    sequence.accept(audio.session_id, audio.sequence)
                    await asyncio.to_thread(service.feed, binary)
                except protocol.DictationProtocolError as exc:
                    await reject(1008, exc.code, session_id)
                    break
                continue

            text = message.get("text")
            if text is None:
                await reject(1008, "invalid_message", session_id)
                break
            wire = text.encode("utf-8")
            try:
                command = protocol.decode_command(wire)
            except protocol.DictationProtocolError as exc:
                code = 1009 if exc.code == "control_too_large" else 1008
                await reject(code, exc.code, session_id)
                break

            command_session = command["session_id"]
            if session_id is None:
                if command["type"] != "start":
                    await reject(1008, "start_required")
                    break
                try:
                    requested_profile = service.validate_profile(command["payload"])
                    preferences = ctx.dictation_prefs.get()
                    selected_transform = ctx.transforms.get_selected()
                    mode = preferences["cleanup_mode"]
                    builtin = selected_transform["id"] == "minimal-cleanup"
                    # Polished replaces the built-in Minimal; a Transform the user picked still wins.
                    polished = mode == "polished" and builtin
                    transform_prompt = (
                        selected_transform["prompt"]
                        if mode != "off" and not polished
                        else None
                    )
                    profile = service.validate_profile({
                        **requested_profile,
                        "language": preferences["language"],
                        "preference": preferences["stt_profile"],
                        "cleanup": mode != "off",
                        "polished": polished,
                        "transform": transform_prompt,
                        "preserve_numbers": selected_transform["id"] == "minimal-cleanup",
                        "local_model": preferences["local_model"],
                    })
                    sequence.accept(uuid.UUID(command_session), command["seq"])
                    service.reserve_start(
                        command_session, profile,
                        {"backend": "parakeet", "model": catalog.PARAKEET_ID})
                except protocol.DictationProtocolError as exc:
                    await reject(1008, exc.code)
                    break
                session_id = command_session
                started = True
                asyncio.create_task(run_start(session_id, profile))
                continue

            if command_session != session_id:
                await reject(1008, "session_mismatch", session_id)
                break
            try:
                sequence.accept(uuid.UUID(session_id), command["seq"])
            except protocol.DictationProtocolError as exc:
                await reject(1008, exc.code, session_id)
                break

            if command["type"] in {"stop", "cancel"} and command["payload"]:
                await reject(1008, "unsupported_control_payload", session_id)
                break

            if command["type"] == "start":
                await reject(1008, "session_already_started", session_id)
                break
            if command["type"] == "stop":
                if stop_task is None:
                    stop_task = asyncio.create_task(asyncio.to_thread(service.stop, session_id))
            else:
                await asyncio.to_thread(service.cancel, session_id)
                await wait_terminal()
                break
    except WebSocketDisconnect:
        pass
    finally:
        if started and session_id is not None:
            await asyncio.to_thread(service.cancel, session_id)
        if stop_task is not None and not stop_task.done():
            # A final result may already be on the socket while history flushes.
            with contextlib.suppress(Exception):
                await asyncio.wait_for(asyncio.shield(stop_task), timeout=0.5)
        writer_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await writer_task
        with contextlib.suppress(Exception):
            await ws.close()
