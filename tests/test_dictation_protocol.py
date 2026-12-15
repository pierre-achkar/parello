import json
import math
import struct
import uuid
from pathlib import Path

import pytest

from parello.dictation.protocol import (
    AudioBudget,
    AudioFrame,
    COMMANDS,
    INTERNAL_EVENTS,
    MAX_CONTROL_BYTES,
    MAX_QUEUED_SAMPLES,
    MAX_RESULT_EVENT_BYTES,
    MAX_SAMPLES_PER_FRAME,
    MAX_SESSION_SAMPLES,
    SAMPLE_RATE,
    SERVER_EVENTS,
    STATES,
    DictationProtocolError,
    SequenceTracker,
    STATUS_NAMES,
    decode_command,
    encode_event,
    next_state,
    validate_command,
)


FIXTURES = json.loads((Path(__file__).parents[1] / "shared/dictation-v1/fixtures.json").read_text())
SESSION_ID = uuid.UUID(FIXTURES["session_id"])


def test_state_transitions_match_shared_fixtures():
    for case in FIXTURES["transitions"]:
        assert next_state(case["state"], case["event"]) == case["next"], case


def test_invalid_state_transitions_are_rejected():
    for case in FIXTURES["invalid_transitions"]:
        with pytest.raises(DictationProtocolError):
            next_state(case["state"], case["event"])


def test_terminal_states_ignore_late_events_and_cannot_restart():
    events = set(FIXTURES["commands"] + FIXTURES["server_events"] + FIXTURES["internal_events"])
    for state in FIXTURES["terminal_states"]:
        for event in events:
            assert next_state(state, event) == state


def test_cancel_and_error_cover_every_preterminal_state():
    terminal = set(FIXTURES["terminal_states"])
    for state in set(FIXTURES["states"]) - terminal:
        assert next_state(state, "cancel") == "cancelled"
        assert next_state(state, "cancelled") == "cancelled"
        assert next_state(state, "error") == "failed"


def test_commands_match_shared_valid_and_invalid_fixtures():
    for case in FIXTURES["command_cases"]:
        if "wire" in case:
            if case["valid"]:
                assert decode_command(case["wire"].encode()) == case["raw"], case["name"]
            else:
                with pytest.raises(DictationProtocolError):
                    decode_command(case["wire"].encode())
            continue
        if case["valid"]:
            assert validate_command(case["raw"]) == case["raw"], case["name"]
        else:
            with pytest.raises(DictationProtocolError):
                validate_command(case["raw"])


def test_status_names_match_shared_fixture():
    assert STATUS_NAMES == FIXTURES["status_names"]


def test_protocol_vocabulary_and_limits_match_shared_fixture():
    limits = FIXTURES["limits"]
    assert set(FIXTURES["states"]) == STATES
    assert set(FIXTURES["commands"]) == COMMANDS
    assert set(FIXTURES["server_events"]) == SERVER_EVENTS
    assert set(FIXTURES["internal_events"]) == INTERNAL_EVENTS
    assert limits == {
        "sample_rate": SAMPLE_RATE,
        "max_samples_per_frame": MAX_SAMPLES_PER_FRAME,
        "max_queued_samples": MAX_QUEUED_SAMPLES,
        "max_session_samples": MAX_SESSION_SAMPLES,
        "max_control_bytes": MAX_CONTROL_BYTES,
        "max_result_event_bytes": MAX_RESULT_EVENT_BYTES,
        "max_sequence": (1 << 53) - 1,
    }


def test_sequences_are_strictly_monotonic_per_session_fixture():
    for case in FIXTURES["sequence_cases"]:
        tracker = SequenceTracker()
        accepted = True
        session_ids = case.get("session_ids", [FIXTURES["session_id"]] * len(case["sequences"]))
        for session_id, sequence in zip(session_ids, case["sequences"], strict=True):
            try:
                tracker.accept(uuid.UUID(session_id), sequence)
            except DictationProtocolError:
                accepted = False
                break
        assert accepted is case["valid"], case["name"]


def _audio_bytes(case, sequence=0):
    value = case.get("sample_value", 0.0)
    if value == "nan":
        value = math.nan
    elif value == "infinity":
        value = math.inf
    values = case.get("sample_values", [value] * case["sample_count"])
    sequence = case.get("sequence", sequence)
    return (
        SESSION_ID.bytes
        + struct.pack("<Q", sequence)
        + struct.pack(f"<{len(values)}f", *values)
        + b"\0" * case.get("trailing_bytes", 0)
    )


def test_binary_audio_frames_match_shared_fixtures():
    for case in FIXTURES["audio_frame_cases"]:
        if case["valid"]:
            decoded = AudioFrame.decode(_audio_bytes(case))
            assert decoded.session_id == SESSION_ID
            assert decoded.sequence == case.get("sequence", 0)
            assert len(decoded.samples) == case["sample_count"]
            if "sample_values" in case:
                assert decoded.samples == pytest.approx(case["sample_values"])
        else:
            with pytest.raises(DictationProtocolError):
                AudioFrame.decode(_audio_bytes(case))


def test_control_message_byte_limit_matches_shared_fixtures():
    for case in FIXTURES["control_size_cases"]:
        raw = {
            "version": 1,
            "session_id": str(SESSION_ID),
            "seq": 0,
            "type": "start",
            "payload": {"text": "x" * case["payload_bytes"]},
        }
        try:
            wire = json.dumps(raw, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
            decode_command(wire)
            accepted = True
        except DictationProtocolError:
            accepted = False
        assert accepted is case["valid"], case["name"]


def test_result_event_has_its_own_encoded_limit():
    for case in FIXTURES["event_size_cases"]:
        event = {
            "version": 1,
            "session_id": str(SESSION_ID),
            "seq": 0,
            "type": case["type"],
            "payload": {"text": "x" * case["text_bytes"]},
        }
        try:
            encode_event(event)
            accepted = True
        except DictationProtocolError:
            accepted = False
        assert accepted is case["valid"], case["name"]


def test_audio_budget_fails_explicitly_on_queue_or_session_overflow():
    for case in FIXTURES["budget_cases"]:
        budget = AudioBudget()
        error = None
        for _ in range(case["frames"]):
            accepted_before = budget.accepted_samples
            queued_before = budget.queued_samples
            try:
                budget.accept(FIXTURES["limits"]["max_samples_per_frame"])
            except DictationProtocolError as exc:
                error = exc.code
                assert budget.accepted_samples == accepted_before
                assert budget.queued_samples == queued_before
                assert budget.stopped is True
                break
            if case["drain_between"]:
                budget.release(FIXTURES["limits"]["max_samples_per_frame"])
        assert error == case["error"], case["name"]
        if error is not None:
            assert budget.accepted_samples <= MAX_SESSION_SAMPLES
            budget.release(budget.queued_samples)
            with pytest.raises(DictationProtocolError, match="rejected after"):
                budget.accept(1)
