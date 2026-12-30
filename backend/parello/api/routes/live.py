"""The live-recording WebSocket.

Streams mic audio in and draft text out, and on `stop` submits a normal job --
the recording plus the live draft handed to the same pipeline an upload would
use.

Kept out of `JobStore` while capture is active: a live session is long-lived
and interactive, not a one-shot queued job. Capture can overlap queued or
running file jobs because it only journals audio; draft ASR waits for the shared
inference coordinator. File uploads and live capture remain mutually exclusive.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect

from ... import jobs as jobs_mod
from ...core import audio, catalog, diarization, formats, live, models
from ...core.inference import BusyError, Lease
from ...core.model_preparation import DISK_FULL, is_disk_full
from ...core.recording_journal import MAX_CHUNK_SECONDS, JournalError, JournalNotice, RecoveryConflict
from ..capabilities import guess_capture_source, preferred_models
from ..context import AppContext
from ..deps import Ctx, socket_context
from ..files import reserve_path

log = logging.getLogger(__name__)
_CANNOT_CONTINUE = "This recording could not be continued."

router = APIRouter(tags=["live"])

POLL_INTERVAL = 0.15
POLLER_DRAIN_TIMEOUT = 2.0
LIVE_ASR_SOURCE_WAIT_SECONDS = 2.0
LIVE_ASR_MIN_PIECE_SECONDS = 0.75
LIVE_ASR_PENDING_FRAME_LIMIT = 64
LIVE_ASR_READ_BATCH_LIMIT = 16
LIVE_ASR_PARTIAL_TRIM_WARNING_SECONDS = 0.05
MAX_LIVE_MIX_SEGMENT_SECONDS = MAX_CHUNK_SECONDS * 2


def _decode_live_frame(payload: bytes, *, sample_rate: int) -> "np.ndarray":
    """Reject oversized binary frames before NumPy creates a sample view."""
    if (isinstance(sample_rate, bool) or not isinstance(sample_rate, int)
            or not 8_000 <= sample_rate <= 192_000):
        raise ValueError("Audio frame sample rate is invalid.")
    if not payload or len(payload) % 4:
        raise ValueError("Audio frame is empty or malformed.")
    if len(payload) > sample_rate * MAX_CHUNK_SECONDS * 4:
        raise ValueError("Audio frame exceeds the five-second chunk limit.")
    import numpy as np

    return np.frombuffer(payload, dtype="<f4")


def _live_audio_fetch_limit(pending_count: int) -> int:
    """Limit journal prefetch to the unused portion of the pending-frame cap."""
    return max(0, min(LIVE_ASR_READ_BATCH_LIMIT, LIVE_ASR_PENDING_FRAME_LIMIT - pending_count))


def _live_segment_delta(previous: list[dict], current: list[dict]) -> tuple[int, list[dict]]:
    """Return the first changed segment and only the suffix the client must replace."""
    return live._live_segment_delta(previous, current)


def _estimate_live_lag(capture_audio_s: float, processed_audio_s: float) -> float:
    """Estimate capture-to-ASR lag from meeting timeline and worker progress."""
    if not math.isfinite(capture_audio_s) or not math.isfinite(processed_audio_s):
        return 0.0
    return round(max(0.0, capture_audio_s - processed_audio_s), 3)


def _audio_end(frame: dict) -> float:
    return float(frame["timestamp_s"]) + len(frame["samples"]) / audio.SAMPLE_RATE


def _live_audio_until(pending: list[tuple[float, dict]], sent_until: list[float], now: float) -> float:
    """How far the pending audio can go to the live text now. Its own start means wait.

    A source sends each second when it is over, and no two sources start at the same moment, so one is always ahead.
    Live text cannot take back what it has heard: what goes out before the other source has sent the same time is
    lost for the other source. So only the time goes out that every running source has sent.
    """
    start = float(pending[0][1]["timestamp_s"])
    until = min(sent_until, default=math.inf)
    late = [_audio_end(frame) for arrival, frame in pending if now - arrival >= LIVE_ASR_SOURCE_WAIT_SECONDS]
    if late:  # a source that sends nothing must not hold back the others for longer
        return max(until, *late)
    # With two sources `until` moves twice a second, but half a second costs the model as much as a whole one.
    enough = until - start >= LIVE_ASR_MIN_PIECE_SECONDS or until >= max(_audio_end(frame) for _arrival, frame in pending)
    return until if enough else start


def _select_live_audio_group(
    pending: list[tuple[float, dict]], until: float = math.inf,
) -> tuple[list[dict], list[tuple[float, dict]]]:
    """Cut the pending windows at `until`, or at one bounded mix window. The rest stays pending."""
    if not pending:
        return [], []
    until = min(until, float(pending[0][1]["timestamp_s"]) + MAX_LIVE_MIX_SEGMENT_SECONDS)
    selected: list[dict] = []
    remaining: list[tuple[float, dict]] = []
    for arrival, frame in pending:
        start, samples = float(frame["timestamp_s"]), frame["samples"]
        # The tiny extra keeps a window whole that ends exactly at `until`, whatever the float rounding.
        count = max(0, min(len(samples), math.floor((until - start) * audio.SAMPLE_RATE + 1e-6)))
        if count:
            selected.append({**frame, "samples": samples[:count]})
        if count < len(samples):
            remaining.append((arrival, {
                **frame, "timestamp_s": start + count / audio.SAMPLE_RATE, "samples": samples[count:],
            }))
    return selected, remaining


def _mix_source_frames(
    frames: list[dict], *, after_timestamp_s: float | None = None,
) -> tuple[list[tuple[float, "np.ndarray"]], float | None, int]:
    """Mix overlapping windows, crop already-emitted time, and split long gaps."""
    import numpy as np

    cursor = after_timestamp_s
    stale = 0
    windows = []
    for frame in frames:
        samples = np.asarray(frame["samples"], dtype=np.float32)
        rate = int(frame.get("sample_rate", audio.SAMPLE_RATE))
        start = float(frame["timestamp_s"])
        if (samples.ndim != 1 or not samples.size or rate != audio.SAMPLE_RATE
                or not math.isfinite(start) or start < 0
                or samples.size > rate * MAX_CHUNK_SECONDS):
            raise ValueError("Live audio window is outside the supported bounds.")
        end = start + samples.size / rate
        if cursor is not None:
            if end <= cursor:
                stale += 1
                continue
            if start < cursor:
                overlap_seconds = cursor - start
                skipped = min(samples.size, math.ceil((cursor - start) * rate))
                samples = samples[skipped:]
                start += skipped / rate
                if overlap_seconds > LIVE_ASR_PARTIAL_TRIM_WARNING_SECONDS:
                    stale += 1
        if samples.size:
            windows.append((start, start + samples.size / rate, samples))

    windows.sort(key=lambda item: item[0])
    clusters: list[list[tuple[float, float, "np.ndarray"]]] = []
    for window in windows:
        if not clusters or window[0] >= max(item[1] for item in clusters[-1]):
            clusters.append([window])
        else:
            clusters[-1].append(window)

    segments = []
    for cluster in clusters:
        start = min(item[0] for item in cluster)
        end = max(item[1] for item in cluster)
        count = round((end - start) * audio.SAMPLE_RATE)
        if count > MAX_LIVE_MIX_SEGMENT_SECONDS * audio.SAMPLE_RATE:
            raise ValueError("Overlapping live audio exceeds the bounded mix window.")
        mixed = np.zeros(count, dtype=np.float32)
        active = np.zeros(count, dtype=np.uint8)
        for frame_start, _frame_end, samples in cluster:
            offset = round((frame_start - start) * audio.SAMPLE_RATE)
            frame_end = min(count, offset + len(samples))
            length = frame_end - offset
            if length <= 0:
                continue
            mixed[offset:frame_end] += samples[:length]
            active[offset:frame_end] += 1
        active[active == 0] = 1
        segments.append((end, np.clip(mixed / active, -1.0, 1.0)))
        cursor = max(cursor or end, end)
    return segments, cursor, stale


def _pending_job_exists(store) -> bool:
    return any(j.status in ("queued", "running") for j in store.list())


def _job_for_journal(store, session_id: str):
    return next((
        job for job in store.list()
        if job.origin == "live" and (job.capture or {}).get("journal_id") == session_id
    ), None)


def _why_stopped(exc: Exception) -> str:
    """One sentence for the page, which adds that everything until then is saved. Details belong in the log."""
    if is_disk_full(exc):
        return "The disk of this Mac is full, so the recording was stopped."
    return str(exc) if isinstance(exc, JournalNotice) else "The recording was interrupted."


@router.get("/api/live/recoveries")
def list_live_recoveries(ctx: Ctx):
    """List interrupted local recordings without exposing journal file paths."""
    with ctx.live_lock:
        live_active = ctx.live_active
        unreadable = []
        if not live_active:
            # Retry checkpointing sessions whose prior shutdown happened while
            # the disk was full; the visible journal remains the source of truth.
            unreadable = [
                row for row in ctx.recording_journal.recover_interrupted()
                if row.get("status") == "unreadable"
            ]
        statuses = ("interrupted",) if live_active else ("interrupted", "recording")
        sessions = ctx.recording_journal.list_sessions(statuses=statuses)
        sessions.extend(unreadable)
    return {"sessions": sessions}


def _reserve_recording(input_dir: Path, started_at: float) -> Path:
    """The audio, and with it every result file, is named like the recording; Finder allows no colon."""
    return reserve_path(input_dir, jobs_mod.recording_title(started_at).replace(":", ".") + ".wav")


@router.post("/api/live/recoveries/{session_id}")
def recover_live_session(session_id: str, ctx: Ctx):
    """Materialize committed audio and submit it to the shared refinement queue."""
    with ctx.live_lock:
        try:
            summary = ctx.recording_journal.get_session(session_id)
        except (JournalError, FileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail="Interrupted recording was not found.") from exc
        existing_job = _job_for_journal(ctx.store, session_id)
        if existing_job is not None:
            try:
                ctx.recording_journal.mark_status(session_id, "stopped")
            except JournalError:
                log.exception("Could not checkpoint recovered recording %s", session_id)
            return {"type": "job", **existing_job.to_dict(),
                    "recovery_gaps": (existing_job.capture or {}).get("gaps", [])}
        if summary["status"] not in ("interrupted", "recording"):
            raise HTTPException(status_code=409, detail="This recording is already being recovered or is no longer available.")
        if ctx.live_active or _pending_job_exists(ctx.store):
            raise HTTPException(status_code=409, detail="Wait until the current transcription is finished, then try again.")
        try:
            summary = ctx.recording_journal.begin_recovery(session_id)
        except RecoveryConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except (JournalError, FileNotFoundError) as exc:
            raise HTTPException(status_code=404, detail="Interrupted recording was not found.") from exc

    recorded_at = jobs_mod.start_time(summary["created_at"]) or time.time()
    recording_path = None
    job_submitted = False
    try:
        recording_path = _reserve_recording(ctx.input_dir, recorded_at)
        materialized = ctx.recording_journal.materialize(
            session_id, recording_path, replace_empty_destination=True,
        )
        settings = ctx.settings.get()
        saved_language = (summary.get("metadata") or {}).get("language")
        language = saved_language if isinstance(saved_language, str) else settings["live_language"]
        job = jobs_mod.new_job(
            source=recording_path,
            filename=recording_path.name,
            mode="transcribe",
            language=language,
            origin="live",
            capture={
                "recovered": True,
                "journal_id": session_id,
                "gaps": materialized["gaps"],
            },
            recorded_at=recorded_at,
            **preferred_models("transcribe"),
        )
        job.duration = materialized["duration"]
        with models.cache_lock:
            ctx.store.submit(job)
        job_submitted = True
        ctx.recording_journal.mark_status(session_id, "stopped")
        return {"type": "job", **job.to_dict(), "recovery_gaps": materialized["gaps"]}
    except Exception as exc:
        if not job_submitted:
            # A store may persist/enqueue a job and then raise during a later
            # checkpoint. Detect that handoff before considering source cleanup.
            job_submitted = _job_for_journal(ctx.store, session_id) is not None
        if job_submitted:
            # Keep the submitted job's source intact. The idempotent retry path
            # above will finish the journal status transition without queuing a
            # second job.
            try:
                ctx.recording_journal.mark_status(session_id, "stopped")
            except Exception:
                log.exception("Could not finish journal handoff for job %s", job.id)
        else:
            try:
                ctx.recording_journal.mark_status(session_id, "interrupted")
            except Exception:
                log.exception("Could not restore interrupted state for %s", session_id)
            if recording_path:
                recording_path.unlink(missing_ok=True)
        log.warning("Could not recover recording %s", session_id, exc_info=True)
        if is_disk_full(exc):
            raise HTTPException(status_code=507, detail=DISK_FULL) from exc
        if isinstance(exc, JournalNotice):
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        raise HTTPException(status_code=500, detail="This recording could not be recovered. "
                            "Its audio is still on this Mac. Try again.") from exc


@router.delete("/api/live/recoveries/{session_id}")
def discard_live_session(session_id: str, ctx: Ctx):
    """Discard one interrupted or unreadable local recording and its audio."""
    with ctx.live_lock:
        try:
            deleted = ctx.recording_journal.discard_session(session_id)
        except RecoveryConflict as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except JournalError as exc:
            raise HTTPException(status_code=404, detail="Interrupted recording was not found.") from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Interrupted recording was not found.")
    return {"ok": True}


@router.websocket("/api/live")
async def live_socket(ws: WebSocket) -> None:
    ctx: AppContext = socket_context(ws)
    store, settings, dictionary = ctx.store, ctx.settings, ctx.dictionary
    input_dir = ctx.input_dir

    await ws.accept()
    loop = asyncio.get_running_loop()

    lease: Optional[Lease] = None
    busy_message: Optional[str] = None
    with ctx.live_lock:
        if ctx.live_active:
            busy_message = "A recording is already running."
        elif ctx.pending_file_admissions:
            busy_message = "A file is being added. Try again in a moment."
        else:
            # Capture and its journal must not wait for an inference lease.
            # The optional live-ASR consumer acquires it after queued work.
            ctx.live_active = True

    if busy_message:
        await ws.send_json({"type": "busy", "message": busy_message})
        await ws.close()
        return

    session: Optional[live.LiveSession] = None
    journal_session = None
    recording_path: Optional[Path] = None
    live_json_path: Optional[Path] = None
    failure: Optional[dict] = None
    poller: Optional[asyncio.Task] = None
    consumer: Optional[asyncio.Task] = None
    startup_future: Optional[asyncio.Future] = None
    stop_event = asyncio.Event()
    consumer_stop = asyncio.Event()
    asr_start_cancel = asyncio.Event()
    draft_audio_late = asyncio.Event()
    job_submitted = False
    worker_ready: Optional[dict] = None
    source_counts: dict[str, int] = {}
    source_ids: set[str] = set()
    failed_source_ids: list[str] = []
    last_live_segments: list[dict] = []
    latest_capture_audio_s = 0.0
    live_choice = catalog.decode_selection(settings.get().get("live_model"), "live")
    opts = live.LiveOptions(**({"model": live_choice["model"]} if live_choice else {}))
    capture: dict = {}
    recorded_at = time.time()
    language = settings.get()["live_language"]
    capture_epoch = uuid.uuid4().hex
    protocol_version = 1

    async def _poll_loop() -> None:
        nonlocal last_live_segments
        while not stop_event.is_set():
            if draft_audio_late.is_set():
                await ws.send_json({
                    "type": "error",
                    "message": "Some words may be missing in the live text. The full recording is saved.",
                    "capture_continues": True,
                })
                draft_audio_late.clear()
            for kind, payload in session.poll():
                if kind == "partial":
                    replace_from = payload.get("replace_from")
                    segment_delta = payload.get("segments") or []
                    if replace_from is None:
                        current_segments = segment_delta
                        replace_from, segment_delta = _live_segment_delta(
                            last_live_segments, current_segments,
                        )
                        last_live_segments = current_segments
                    else:
                        replace_from = max(0, int(replace_from))
                        last_live_segments = last_live_segments[:replace_from] + segment_delta
                    wire_payload = {
                        key: value for key, value in payload.items()
                        if key not in ("finalized", "draft", "segments", "replace_from")
                    }
                    wire_payload.update({
                        "replace_from": replace_from,
                        "segments": segment_delta,
                        "capture_audio_s": round(latest_capture_audio_s, 3),
                        "lag_seconds": _estimate_live_lag(
                            latest_capture_audio_s,
                            float(payload.get("audio_processed_s", 0.0)),
                        ),
                    })
                    await ws.send_json({"type": "partial", **wire_payload})
                elif kind == "error":
                    await ws.send_json({
                        "type": "error", "message": str(payload), "capture_continues": True,
                    })
            await asyncio.sleep(POLL_INTERVAL)

    async def _consume_committed_audio() -> None:
        """Feed timestamp-ordered, bounded source windows to the live ASR worker."""
        loaded_sequence = {source_id: 0 for source_id in source_ids}
        sent_until = {source_id: 0.0 for source_id in source_ids}
        pending: list[tuple[float, dict]] = []
        emitted_until: float | None = None
        late_audio_reported = False
        while True:
            fetch_limit = _live_audio_fetch_limit(len(pending))
            frames = list(ctx.recording_journal.iter_audio(
                journal_session.id,
                after_sequences=loaded_sequence,
                source_ids=source_ids,
                limit=fetch_limit,
            )) if fetch_limit else []
            arrived_at = time.monotonic()
            for frame in frames:
                sid, sequence = frame["source_id"], frame["sequence"]
                loaded_sequence[sid] = max(loaded_sequence[sid], sequence + 1)
                sent_until[sid] = max(sent_until[sid], _audio_end(frame))
                pending.append((arrived_at, frame))
            pending.sort(key=lambda item: float(item[1]["timestamp_s"]))

            if pending:
                running = [end for sid, end in sent_until.items() if sid not in failed_source_ids]
                everything = (consumer_stop.is_set() and not frames) or len(pending) >= LIVE_ASR_PENDING_FRAME_LIMIT
                until = math.inf if everything else _live_audio_until(pending, running, arrived_at)
                group, pending = _select_live_audio_group(pending, until)
                if group:
                    segments, emitted_until, stale_frames = _mix_source_frames(
                        group, after_timestamp_s=emitted_until,
                    )
                    if stale_frames and not late_audio_reported:
                        late_audio_reported = True
                        log.warning("Live ASR omitted %s late or overlapping audio window(s); journal audio remains intact.", stale_frames)
                        draft_audio_late.set()
                    for audio_end_s, samples in segments:
                        while not session.feed(samples, audio_end_s=audio_end_s):
                            if consumer_stop.is_set() and stop_event.is_set():
                                return
                            await asyncio.sleep(0.05)
                    continue
            if consumer_stop.is_set() and not pending:
                return
            await asyncio.sleep(0.05)

    async def _start_live_asr_when_available() -> Optional[dict]:
        """Start live ASR after queued work releases inference; capture keeps journaling meanwhile."""
        nonlocal lease, session
        while not asr_start_cancel.is_set():
            if _pending_job_exists(store):
                await asyncio.sleep(0.1)
                continue
            try:
                lease = ctx.inference.try_acquire("live")
            except BusyError:
                await asyncio.sleep(0.1)
                continue
            if asr_start_cancel.is_set():
                lease.release()
                lease = None
                return None
            session = live.LiveSession(opts, inference_lease=lease)
            return await loop.run_in_executor(None, session.start)
        return None

    try:
        start_msg = await ws.receive_json()
        if start_msg.get("type") != "start":
            await ws.send_json({"type": "error", "message": "Expected a 'start' message first."})
            return
        protocol_version = start_msg.get("protocol", 1)
        if isinstance(protocol_version, bool) or not isinstance(protocol_version, int) or protocol_version not in (1, 2):
            await ws.send_json({"type": "error", "message": "The live capture protocol version is unsupported."})
            return
        if start_msg.get("resume_session_id") is not None and protocol_version < 2:
            await ws.send_json({"type": "error", "message": "Resuming a meeting requires live protocol version 2."})
            return

        raw_sample_rate = start_msg.get("sample_rate") or audio.SAMPLE_RATE
        if isinstance(raw_sample_rate, bool) or not isinstance(raw_sample_rate, int) or raw_sample_rate != audio.SAMPLE_RATE:
            await ws.send_json({"type": "error", "message": "Live meeting audio must use mono 16 kHz PCM."})
            return
        sample_rate = raw_sample_rate
        device_name = start_msg.get("device")
        raw_sources = start_msg.get("sources")
        if not isinstance(raw_sources, list) or not raw_sources:
            raw_sources = [{
                "id": "microphone",
                "label": device_name or "Microphone",
                "sample_rate": sample_rate,
                "device": device_name,
                "source": start_msg.get("source") or guess_capture_source(device_name),
            }]
        if len(raw_sources) > 8:
            await ws.send_json({"type": "error", "message": "A meeting can capture at most eight audio sources."})
            return
        source_specs = []
        for raw in raw_sources:
            if not isinstance(raw, dict):
                await ws.send_json({"type": "error", "message": "Invalid audio source selection."})
                return
            source_id = raw.get("id")
            source_rate = raw.get("sample_rate") or sample_rate
            label = raw.get("label") or raw.get("device") or source_id
            if (not isinstance(source_id, str) or len(source_id) > 64
                    or not isinstance(source_rate, int) or isinstance(source_rate, bool)
                    or source_rate != audio.SAMPLE_RATE
                    or not isinstance(label, str) or not label.strip() or len(label) > 128):
                await ws.send_json({"type": "error", "message": "Audio sources must have a valid ID, label, and 16 kHz sample rate."})
                return
            source_specs.append({"id": source_id, "label": label, "sample_rate": source_rate})
            source_counts[source_id] = 0
        source_ids = {item["id"] for item in source_specs}
        if len(source_ids) != len(source_specs):
            await ws.send_json({"type": "error", "message": "Audio source IDs must be unique."})
            return
        source_ids = set(source_ids)

        capture = {
            "sample_rate": sample_rate,
            "channels": 1,
            "device": device_name,
            "source": start_msg.get("source") or guess_capture_source(device_name),
            "client_sample_rate": start_msg.get("client_sample_rate"),
            "sources": source_specs,
        }
        language = start_msg.get("language") or settings.get()["live_language"]
        resume_session_id = start_msg.get("resume_session_id")
        resumed = resume_session_id is not None
        if resumed:
            if not isinstance(resume_session_id, str):
                await ws.send_json({"type": "error", "message": "The meeting session ID is invalid."})
                return
            try:
                summary = ctx.recording_journal.get_session(resume_session_id)
            except (JournalError, OSError, ValueError) as exc:
                log.warning("Cannot resume recording: %s", exc, exc_info=True)
                await ws.send_json({"type": "error", "message": _CANNOT_CONTINUE})
                return
            if summary["status"] not in ("interrupted", "recording"):
                log.warning("Cannot resume recording with status %s", summary["status"])
                await ws.send_json({"type": "error", "message": _CANNOT_CONTINUE})
                return
            saved_sources = sorted(
                (item["id"], item["label"], item["sample_rate"])
                for item in summary["sources"]
            )
            requested_sources = sorted(
                (item["id"], item["label"], item["sample_rate"])
                for item in source_specs
            )
            if requested_sources != saved_sources:
                log.warning("Cannot resume recording: the audio sources changed.")
                await ws.send_json({"type": "error", "message": _CANNOT_CONTINUE})
                return
            failed_source_ids = sorted(
                item["id"] for item in summary["sources"] if item.get("failed")
            )
            metadata = summary.get("metadata") or {}
            saved_capture = metadata.get("capture") if isinstance(metadata, dict) else None
            capture = saved_capture if isinstance(saved_capture, dict) else capture
            language = metadata.get("language", language) if isinstance(metadata, dict) else language
            recorded_at = jobs_mod.start_time(summary["created_at"]) or time.time()
            source_counts = {
                source["id"]: max(source["committed_sequences"], default=-1) + 1
                for source in summary["sources"]
            }
            latest_capture_audio_s = max((
                source["committed_audio_end_s"] for source in summary["sources"]
            ), default=0.0)
        if not isinstance(language, str) or not catalog.supports_speech_language(language):
            await ws.send_json({"type": "error", "message": catalog.LANGUAGE_UNSUPPORTED})
            return
        asr_available = live.available()
        if asr_available:
            try:
                # Inference never downloads models. Check the prepared local
                # files before opening the microphone; the worker repeats this
                # local-only check when it starts.
                models.resolve_inference_model("parakeet", opts.model)
            except RuntimeError as exc:
                await ws.send_json({"type": "error", "message": str(exc)})
                return

        if resumed:
            try:
                journal_session = ctx.recording_journal.open_session(resume_session_id)
                ctx.recording_journal.mark_status(resume_session_id, "recording")
            except (JournalError, OSError, ValueError) as exc:
                log.warning("Could not reopen recording: %s", exc, exc_info=True)
                await ws.send_json({"type": "error", "message": _CANNOT_CONTINUE})
                return
        else:
            recorded_at = time.time()
            journal_session = ctx.recording_journal.create_session(
                source_specs,
                metadata={"language": language, "capture": capture},
            )

        await ws.send_json({
            "type": "capture_ready", "session_id": journal_session.id,
            "source_ids": sorted(source_ids), "protocol": protocol_version,
            "resumed": resumed, "next_sequences": source_counts,
            "failed_sources": failed_source_ids,
            **({"capture_epoch": capture_epoch} if protocol_version >= 2 else {}),
        })
        if not asr_available:
            await ws.send_json({
                "type": "error", "message": "Live text isn’t available in this installation. "
                "You get the transcript after you stop.",
                "capture_continues": True,
            })
        else:
            startup_future = asyncio.create_task(_start_live_asr_when_available())

        stop_msg: Optional[dict] = None
        pending_header: Optional[dict] = None
        while True:
            receive_task = asyncio.create_task(ws.receive())
            if startup_future is not None:
                done, _ = await asyncio.wait(
                    {receive_task, startup_future}, return_when=asyncio.FIRST_COMPLETED
                )
                if startup_future in done:
                    try:
                        worker_ready = startup_future.result()
                    except Exception as exc:
                        log.warning("Live ASR failed to start; durable capture continues: %s", exc)
                        await ws.send_json({
                            "type": "error", "message": str(exc), "capture_continues": True,
                        })
                        if session is not None:
                            await loop.run_in_executor(None, session.cancel)
                        session = None
                        if lease is not None:
                            lease.release()
                            lease = None
                    else:
                        if worker_ready is not None:
                            await ws.send_json({
                                "type": "ready", "backend": worker_ready.get("backend"),
                                "model": worker_ready.get("model"),
                            })
                            poller = asyncio.create_task(_poll_loop())
                            consumer = asyncio.create_task(_consume_committed_audio())
                    startup_future = None
            message = await receive_task
            if message["type"] == "websocket.disconnect":
                break
            data = message.get("bytes")
            if data is not None:
                if protocol_version >= 2 and pending_header is None:
                    await ws.send_json({
                        "type": "error", "message": "Live protocol version 2 requires a sequenced audio header.",
                    })
                    break
                header = pending_header or {}
                source_id = header.get("source_id")
                if source_id is None:
                    source_id = next(iter(source_ids))
                    sequence = source_counts[source_id]
                    source_rate = next(item["sample_rate"] for item in source_specs if item["id"] == source_id)
                    timestamp_s = sequence * live.CHUNK_SECONDS
                else:
                    sequence = header["sequence"]
                    source_rate = header["sample_rate"]
                    timestamp_s = header["timestamp_s"]
                if source_id not in source_ids or source_rate != next(
                    item["sample_rate"] for item in source_specs if item["id"] == source_id
                ):
                    await ws.send_json({"type": "error", "message": "Audio frame source or sample rate changed unexpectedly."})
                    pending_header = None
                    continue
                try:
                    chunk = _decode_live_frame(data, sample_rate=source_rate)
                    journal_session.append(
                        source_id=source_id,
                        sequence=sequence,
                        timestamp_s=timestamp_s,
                        samples=chunk,
                    )
                except Exception as exc:
                    log.warning("Could not save live audio", exc_info=True)
                    failure = {"type": "capture_error", "message": _why_stopped(exc)}
                    return
                latest_capture_audio_s = max(
                    latest_capture_audio_s, timestamp_s + len(chunk) / source_rate,
                )
                source_counts[source_id] = max(source_counts[source_id], sequence + 1)
                pending_header = None
                await ws.send_json({
                    "type": "ack", "source_id": source_id, "sequence": sequence,
                    "durable": True,
                    **({"capture_epoch": capture_epoch} if protocol_version >= 2 else {}),
                })
                continue
            text = message.get("text")
            if text is not None:
                parsed = json.loads(text)
                if parsed.get("type") == "audio":
                    if protocol_version >= 2 and parsed.get("capture_epoch") != capture_epoch:
                        await ws.send_json({
                            "type": "error", "message": "Audio frame belongs to a stale capture connection.",
                        })
                        break
                    source_id = parsed.get("source_id")
                    sequence = parsed.get("sequence")
                    timestamp_s = parsed.get("timestamp_s")
                    source_rate = parsed.get("sample_rate")
                    if not isinstance(source_id, str) or source_id not in source_ids:
                        raise ValueError("Audio source was not selected for this session.")
                    if isinstance(source_rate, bool) or not isinstance(source_rate, int):
                        raise ValueError("Audio frame sample rate is invalid.")
                    journal_session.declare_pending(
                        source_id=source_id, sequence=sequence, timestamp_s=timestamp_s,
                    )
                    pending_header = {
                        "source_id": source_id, "sequence": sequence,
                        "timestamp_s": timestamp_s, "sample_rate": source_rate,
                    }
                elif parsed.get("type") == "stop":
                    if protocol_version >= 2 and parsed.get("capture_epoch") != capture_epoch:
                        await ws.send_json({
                            "type": "error", "message": "Stop belongs to a stale capture connection.",
                        })
                        break
                    stop_msg = parsed
                    break
                elif parsed.get("type") == "source_failure":
                    if protocol_version >= 2 and parsed.get("capture_epoch") != capture_epoch:
                        await ws.send_json({
                            "type": "error", "message": "Source status belongs to a stale capture connection.",
                        })
                        break
                    source_id = parsed.get("source_id")
                    timestamp_s = parsed.get("timestamp_s")
                    message = parsed.get("message")
                    if (not isinstance(source_id, str) or source_id not in source_ids
                            or isinstance(timestamp_s, bool) or not isinstance(timestamp_s, (int, float))
                            or not isinstance(message, str)):
                        await ws.send_json({"type": "error", "message": "Invalid audio source failure report."})
                        break
                    try:
                        ctx.recording_journal.mark_source_failed(
                            journal_session.id, source_id,
                            timestamp_s=timestamp_s, message=message,
                        )
                    except Exception as exc:
                        log.warning("Could not save a source failure", exc_info=True)
                        failure = {"type": "capture_error", "message": _why_stopped(exc)}
                        return
                    failed_source_ids.append(source_id)
                    if protocol_version >= 2:
                        await ws.send_json({
                            "type": "source_failure_ack", "source_id": source_id,
                            "capture_epoch": capture_epoch,
                        })

        if stop_msg is not None:
            final_sequences = stop_msg.get("last_sequences")
            if isinstance(final_sequences, dict):
                try:
                    ctx.recording_journal.mark_final_sequences(journal_session.id, final_sequences)
                except Exception as exc:
                    log.warning("Could not record final source sequence counts: %s", exc)

        asr_start_cancel.set()
        consumer_stop.set()
        if consumer is not None:
            try:
                await asyncio.wait_for(consumer, timeout=10.0)
            except asyncio.TimeoutError:
                consumer.cancel()
                await ws.send_json({
                    "type": "error", "message": "Live text could not keep up. The final transcript uses the whole recording.",
                    "capture_continues": False,
                })
            except asyncio.CancelledError:
                pass

        stop_event.set()
        if poller is not None:
            try:
                await asyncio.wait_for(poller, timeout=POLLER_DRAIN_TIMEOUT)
            except Exception:
                poller.cancel()

        if stop_msg is None:
            return

        final = None
        if session is not None and worker_ready is not None:
            try:
                final = await loop.run_in_executor(None, session.stop)
            except Exception as exc:
                log.warning("Live session %s ended without a draft transcript: %s", journal_session.id, exc)
        elif session is not None:
            # Stop while the model is loading. Capture is already journaled;
            # terminate the optional worker before submitting final refinement.
            await loop.run_in_executor(None, session.cancel)
            session = None

        if startup_future is not None:
            try:
                await asyncio.wait_for(asyncio.shield(startup_future), timeout=3.0)
            except BaseException:
                startup_future.cancel()
            startup_future = None

        recording_path = _reserve_recording(input_dir, recorded_at)
        materialized = ctx.recording_journal.materialize(
            journal_session.id, recording_path, replace_empty_destination=True,
        )
        duration = materialized["duration"]

        if final is not None:
            live_json_path = input_dir / f"{recording_path.stem}.live.json"
            formats.write_json(live_json_path, {
                "schema": "live/v1",
                "backend": final.get("backend"),
                "model": final.get("model"),
                "context_size": list(opts.context_size),
                "chunk_seconds": opts.chunk_seconds,
                "created_at": datetime.now().isoformat(timespec="seconds"),
                "duration": round(duration, 3),
                "segments": final.get("segments", []),
            })
        capture["journal_id"] = journal_session.id
        capture["gaps"] = materialized["gaps"]

        # Anything the "stop" message leaves out falls back to the saved
        # Settings, same as an upload through /api/jobs -- the recording
        # pane sends nothing at all today, but a field sent explicitly
        # still wins.
        job_opts = settings.get()

        mode = stop_msg.get("mode") or job_opts["mode"]
        if mode not in jobs_mod.MODES:
            await ws.send_json({"type": "error",
                                "message": f"Unknown mode {mode!r}; using 'both'."})
            mode = "both"

        speaker_labels_pending = False
        if mode in ("diarize", "both") and ctx.speaker_pack is not None:
            pack_status = ctx.speaker_pack.status()["status"]
            if pack_status != "ready":
                speaker_labels_pending = bool(stop_msg.get("mode")) or pack_status in ("downloading", "failed")
                mode = "transcribe"
        elif mode in ("diarize", "both"):
            try:
                diarization.resolve_token(None, env_files=diarization.default_env_files())
            except Exception as exc:
                log.warning("Speaker labels are not available: %s", exc, exc_info=True)
                await ws.send_json({"type": "error",
                                    "message": "Speaker labels aren’t available, so this transcript "
                                               "comes without them."})
                mode = "transcribe"

        def _clamp(value: object, label: str, fallback: Optional[int]) -> Optional[int]:
            if value in (None, ""):
                return fallback
            try:
                n = int(value)
            except (TypeError, ValueError):
                return fallback
            return n if 1 <= n <= 50 else fallback

        exact = _clamp(stop_msg.get("num_speakers"), "num_speakers", job_opts["num_speakers"])
        low = _clamp(stop_msg.get("min_speakers"), "min_speakers", job_opts["min_speakers"])
        high = _clamp(stop_msg.get("max_speakers"), "max_speakers", job_opts["max_speakers"])
        names_raw = stop_msg.get("speaker_names")
        if names_raw is None:
            names_raw = [n.strip() for n in job_opts["speaker_names"].split(",") if n.strip()]
        speaker_names = [n.strip() for n in names_raw if n and n.strip()]
        prompt_raw = stop_msg.get("initial_prompt")
        if prompt_raw is None:
            prompt_raw = job_opts["initial_prompt"]
        prompt = ", ".join(p for p in (dictionary.prompt_hint(), (prompt_raw or "").strip()) if p) or None
        timestamps_raw = stop_msg.get("timestamps")
        ts = job_opts["timestamps"] if timestamps_raw is None else bool(timestamps_raw)

        job = jobs_mod.new_job(
            source=recording_path, filename=recording_path.name, mode=mode,
            language=language, num_speakers=exact, min_speakers=low, max_speakers=high,
            speaker_names=speaker_names,
            initial_prompt=prompt,
            timestamps=ts,
            origin="live",
            live_backend=worker_ready.get("backend") if worker_ready else None,
            live_model=worker_ready.get("model") if worker_ready else None,
            capture=capture, recorded_at=recorded_at,
            live_transcript_path=str(live_json_path) if live_json_path else None,
            **preferred_models(mode),
        )
        job.duration = duration
        job.speaker_labels_pending = speaker_labels_pending
        store.submit(job)
        ctx.recording_journal.mark_status(journal_session.id, "stopped")
        job_submitted = True
        log.info("Queued live recording %s (%s, %s)", recording_path.name, mode, job.id)
        # The client can start another capture as soon as it receives this
        # completion message. Release admission before sending it so that the
        # next start cannot race the final cleanup below.
        with ctx.live_lock:
            ctx.live_active = False
        await ws.send_json({"type": "job", **job.to_dict()})

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        log.exception("Live session failed")
        if journal_session is not None:
            # After anything else the page reconnects and goes on.
            ends = is_disk_full(exc) or isinstance(exc, JournalNotice)
            failure = {"type": "capture_error" if ends else "error", "message": _why_stopped(exc)}
        else:
            failure = {"type": "error", "message": DISK_FULL if is_disk_full(exc) else
                       "The recording could not start. Try again. "
                       "If it keeps happening, quit Parello and open it again."}
    finally:
        # Cleared first, synchronously, before any awaited cleanup below:
        # a real disconnect can reach here through a cancelled await (a
        # TestClient-style teardown, or a dropped socket mid-`run_in_executor`),
        # and every further `await` in a cancelled scope keeps raising --
        # so anything placed after one may simply never run. This flag
        # must not depend on that: stuck here, both the live and file
        # paths lock up until the server restarts.
        with ctx.live_lock:
            ctx.live_active = False

        stop_event.set()
        asr_start_cancel.set()
        if poller is not None and not poller.done():
            poller.cancel()

        if not job_submitted and journal_session is not None:
            # The journal has all the audio; the name stays free for the recovery.
            if _job_for_journal(store, journal_session.id) is None:
                with contextlib.suppress(OSError):
                    for path in (recording_path, live_json_path):
                        if path:
                            path.unlink(missing_ok=True)
            try:
                summary = ctx.recording_journal.get_session(journal_session.id)
                has_recoverable_evidence = summary["bytes_committed"] or any(summary["gaps"])
                status = "interrupted" if has_recoverable_evidence else "failed"
                ctx.recording_journal.mark_status(journal_session.id, status)
            except Exception:
                pass
        # Only now: the page looks for the interrupted recording as soon as it hears this.
        if failure is not None:
            try:
                await ws.send_json(failure)
            except BaseException:
                pass
        if consumer is not None and not consumer.done():
            consumer.cancel()
        if session is not None:
            try:
                await loop.run_in_executor(None, session.cancel)
            except BaseException:
                pass

        if startup_future is not None and not startup_future.done():
            try:
                await asyncio.wait_for(asyncio.shield(startup_future), timeout=3.0)
            except BaseException:
                startup_future.cancel()

        try:
            await ws.close()
        except BaseException:
            pass
        if lease is not None:
            lease.release()
