"""Versioned, model-independent contracts for native dictation sessions."""

from __future__ import annotations

import json
import math
import struct
import uuid
from dataclasses import dataclass
from typing import Any

PROTOCOL_VERSION = 1
SAMPLE_RATE = 16_000
MAX_SAMPLES_PER_FRAME = SAMPLE_RATE
MAX_QUEUED_SAMPLES = SAMPLE_RATE * 5
MAX_SESSION_SAMPLES = SAMPLE_RATE * 120
MAX_CONTROL_BYTES = 64 * 1024
MAX_RESULT_EVENT_BYTES = 256 * 1024
# JSON numbers must remain exact in the TypeScript client as well as Python/Swift.
MAX_SEQUENCE = (1 << 53) - 1

STATES = frozenset(
    {
        "idle",
        "loading",
        "ready",
        "capturing",
        "transcribing",
        "cleaning",
        "inserting",
        "completed",
        "cancelled",
        "failed",
    }
)
TERMINAL_STATES = frozenset({"completed", "cancelled", "failed"})
COMMANDS = frozenset({"start", "stop", "cancel"})
SERVER_EVENTS = frozenset(
    {"loading", "ready", "partial", "transcribing", "cleaning", "result", "cancelled", "error"}
)
INTERNAL_EVENTS = frozenset({"audio", "inserted"})
KNOWN_EVENTS = COMMANDS | SERVER_EVENTS | INTERNAL_EVENTS

STATUS_NAMES = {
    "language_outcomes": ["detected", "explicit", "unsupported", "unknown"],
    "model_statuses": ["loading", "ready", "missing", "unsupported", "failed"],
    "cleanup_statuses": ["skipped", "completed", "failed", "pending"],
    "paste_statuses": ["not_attempted", "dispatched", "verified", "copied", "failed"],
}

_ENVELOPE_FIELDS = {"version", "session_id", "seq", "type", "payload"}
_TRANSITIONS = {
    ("idle", "start"): "loading",
    ("idle", "loading"): "loading",
    ("loading", "loading"): "loading",
    ("loading", "ready"): "ready",
    ("ready", "audio"): "capturing",
    ("capturing", "audio"): "capturing",
    ("capturing", "partial"): "capturing",
    ("capturing", "stop"): "transcribing",
    ("capturing", "transcribing"): "transcribing",
    ("transcribing", "transcribing"): "transcribing",
    ("transcribing", "cleaning"): "cleaning",
    ("cleaning", "cleaning"): "cleaning",
    ("transcribing", "result"): "inserting",
    ("cleaning", "result"): "inserting",
    ("inserting", "inserted"): "completed",
}


class DictationProtocolError(ValueError):
    """A rejected wire message or session transition with a stable error code."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def next_state(state: str, event: str) -> str:
    """Return the next session state or reject an event that cannot occur here."""
    if state not in STATES:
        raise DictationProtocolError("unknown_state", f"Unknown dictation state: {state}")
    if event not in KNOWN_EVENTS:
        raise DictationProtocolError("unknown_event", f"Unknown dictation event: {event}")
    if state in TERMINAL_STATES:
        return state
    if event in {"cancel", "cancelled"}:
        return "cancelled"
    if event == "error":
        return "failed"
    try:
        return _TRANSITIONS[(state, event)]
    except KeyError as exc:
        raise DictationProtocolError(
            "invalid_transition", f"Event {event!r} is not allowed while session is {state!r}"
        ) from exc


def _validate_envelope(raw: Any, allowed_types: frozenset[str], label: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise DictationProtocolError("invalid_envelope", f"{label} must be a JSON object")
    if set(raw) != _ENVELOPE_FIELDS:
        raise DictationProtocolError("invalid_envelope", f"{label} must contain exactly the v1 envelope fields")
    version = raw["version"]
    if isinstance(version, bool) or not isinstance(version, int) or version != PROTOCOL_VERSION:
        raise DictationProtocolError("unsupported_version", "Only dictation protocol version 1 is supported")
    session_value = raw["session_id"]
    if not isinstance(session_value, str):
        raise DictationProtocolError("invalid_session_id", "session_id must be a UUID string")
    try:
        session_id = uuid.UUID(session_value)
    except (ValueError, AttributeError) as exc:
        raise DictationProtocolError("invalid_session_id", "session_id must be a UUID string") from exc
    if session_value.lower() != str(session_id):
        raise DictationProtocolError("invalid_session_id", "session_id must use the canonical UUID format")
    sequence = raw["seq"]
    if isinstance(sequence, bool) or not isinstance(sequence, int) or not 0 <= sequence <= MAX_SEQUENCE:
        raise DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
    message_type = raw["type"]
    if not isinstance(message_type, str) or message_type not in allowed_types:
        raise DictationProtocolError("invalid_message_type", f"Unsupported {label} type")
    payload = raw["payload"]
    if not isinstance(payload, dict) or any(not isinstance(key, str) for key in payload):
        raise DictationProtocolError("invalid_payload", "payload must be a JSON object with string keys")
    normalized = dict(raw)
    normalized["session_id"] = str(session_id)
    return normalized


def _json_bytes(value: Any) -> bytes:
    try:
        return json.dumps(
            value,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeEncodeError) as exc:
        raise DictationProtocolError("invalid_json", "Message must contain valid UTF-8 JSON values") from exc


def validate_command(raw: dict[str, Any]) -> dict[str, Any]:
    """Validate and normalize an incoming start/stop/cancel JSON envelope."""
    command = _validate_envelope(raw, COMMANDS, "command")
    if len(_json_bytes(command)) > MAX_CONTROL_BYTES:
        raise DictationProtocolError("control_too_large", "Control messages are limited to 64 KiB")
    return command


def decode_command(data: bytes | bytearray | memoryview) -> dict[str, Any]:
    """Decode a wire control frame while enforcing its raw encoded byte limit."""
    wire = bytes(data)
    if len(wire) > MAX_CONTROL_BYTES:
        raise DictationProtocolError("control_too_large", "Control messages are limited to 64 KiB")
    try:
        raw = json.loads(wire, parse_constant=lambda value: (_ for _ in ()).throw(ValueError(value)))
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise DictationProtocolError("invalid_json", "Control message must be valid JSON") from exc
    return validate_command(raw)


def encode_event(raw: dict[str, Any]) -> bytes:
    """Encode a server event, applying the larger independent result limit."""
    event = _validate_envelope(raw, SERVER_EVENTS, "event")
    encoded = _json_bytes(event)
    if event["type"] == "result" and len(encoded) > MAX_RESULT_EVENT_BYTES:
        raise DictationProtocolError("result_too_large", "Result events are limited to 256 KiB")
    return encoded


class SequenceTracker:
    """Enforce increasing sequence numbers for one transport direction."""

    def __init__(self) -> None:
        self._last_by_session: dict[uuid.UUID, int] = {}

    def accept(self, session_id: uuid.UUID, sequence: int) -> None:
        if not isinstance(session_id, uuid.UUID):
            raise DictationProtocolError("invalid_session_id", "session_id must be a UUID")
        if isinstance(sequence, bool) or not isinstance(sequence, int) or not 0 <= sequence <= MAX_SEQUENCE:
            raise DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        previous = self._last_by_session.get(session_id)
        if previous is not None and sequence <= previous:
            raise DictationProtocolError("non_monotonic_sequence", "seq must increase within its session direction")
        self._last_by_session[session_id] = sequence


@dataclass(frozen=True)
class AudioFrame:
    session_id: uuid.UUID
    sequence: int
    samples: tuple[float, ...]

    @classmethod
    def decode(cls, data: bytes | bytearray | memoryview) -> AudioFrame:
        wire = memoryview(data)
        header_bytes = 16 + 8
        if len(wire) < header_bytes + 4:
            raise DictationProtocolError("invalid_audio_frame", "Audio frame needs a header and at least one sample")
        pcm_bytes = len(wire) - header_bytes
        if pcm_bytes % 4:
            raise DictationProtocolError("invalid_audio_frame", "Audio frame PCM must contain complete float32 samples")
        sample_count = pcm_bytes // 4
        if sample_count > MAX_SAMPLES_PER_FRAME:
            raise DictationProtocolError("audio_frame_too_large", "Audio frames are limited to one second")
        try:
            session_id = uuid.UUID(bytes=bytes(wire[:16]))
        except ValueError as exc:
            raise DictationProtocolError("invalid_session_id", "Audio frame session id is invalid") from exc
        sequence = struct.unpack_from("<Q", wire, 16)[0]
        if sequence > MAX_SEQUENCE:
            raise DictationProtocolError("invalid_sequence", "seq must be an exact JavaScript-safe integer")
        samples = struct.unpack_from(f"<{sample_count}f", wire, header_bytes)
        if any(not math.isfinite(sample) for sample in samples):
            raise DictationProtocolError("non_finite_audio_sample", "Audio samples must be finite float32 values")
        return cls(session_id=session_id, sequence=sequence, samples=samples)


class AudioBudget:
    """Bound accepted session audio and queued PCM; overflow is terminal."""

    def __init__(self) -> None:
        self.accepted_samples = 0
        self.queued_samples = 0
        self.stopped = False

    def accept(self, sample_count: int) -> None:
        if self.stopped:
            raise DictationProtocolError("audio_stream_stopped", "Audio was rejected after the session budget stopped")
        if isinstance(sample_count, bool) or not isinstance(sample_count, int) or not 1 <= sample_count <= MAX_SAMPLES_PER_FRAME:
            self.stopped = True
            raise DictationProtocolError("invalid_audio_sample_count", "Accepted frame sample count must be 1..16000")
        if self.accepted_samples + sample_count > MAX_SESSION_SAMPLES:
            self.stopped = True
            raise DictationProtocolError("session_audio_limit", "Dictation sessions are limited to 120 seconds")
        if self.queued_samples + sample_count > MAX_QUEUED_SAMPLES:
            self.stopped = True
            raise DictationProtocolError("audio_queue_overflow", "Audio queue exceeded five seconds; stop the session")
        self.accepted_samples += sample_count
        self.queued_samples += sample_count

    def release(self, sample_count: int) -> None:
        if (
            isinstance(sample_count, bool)
            or not isinstance(sample_count, int)
            or not 0 <= sample_count <= self.queued_samples
        ):
            raise DictationProtocolError("invalid_audio_release", "Cannot release more samples than are queued")
        self.queued_samples -= sample_count
