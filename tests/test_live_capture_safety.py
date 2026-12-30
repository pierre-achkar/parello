"""Safety limits for the live capture consumer and WebSocket frames."""

import numpy as np
import pytest

from parello.api.routes.live import (
    _decode_live_frame,
    _live_audio_fetch_limit,
    _live_audio_until,
    _mix_source_frames,
    _select_live_audio_group,
)


def _frame(source_id: str, sequence: int, timestamp_s: float, samples=None):
    return {
        "source_id": source_id,
        "sequence": sequence,
        "timestamp_s": timestamp_s,
        "sample_rate": 16_000,
        "samples": np.ones(16_000, np.float32) if samples is None else samples,
    }


def test_live_mixer_splits_distant_sources_instead_of_allocating_the_silence_between():
    frames = [
        _frame("microphone", 0, 0.0),
        _frame("system", 0, 60.0),
    ]

    segments, emitted_until, stale_frames = _mix_source_frames(frames)

    assert [len(samples) for _end, samples in segments] == [16_000, 16_000]
    assert emitted_until == pytest.approx(61.0)
    assert stale_frames == 0


def test_live_audio_group_coalesces_offset_consecutive_windows_before_advancing_cursor():
    frames = [
        (0.0, _frame("microphone", 0, 0.0)),
        (0.0, _frame("system", 0, 0.3, np.zeros(16_000, np.float32))),
        (0.0, _frame("microphone", 1, 1.0)),
        (0.0, _frame("system", 1, 1.3, np.zeros(16_000, np.float32))),
    ]

    group, pending = _select_live_audio_group(frames)
    segments, cursor, stale = _mix_source_frames(group)

    assert [frame["sequence"] for frame in group] == [0, 0, 1, 1]
    assert pending == []
    assert [len(samples) for _end, samples in segments] == [36_800]
    assert segments[0][1][16_000:20_800].mean() == pytest.approx(0.5)
    assert cursor == pytest.approx(2.3)
    assert stale == 0


def _goes_out(pending, sent_until, now):
    """What the live text gets now: source, start and length in seconds."""
    group, _rest = _select_live_audio_group(pending, _live_audio_until(pending, sent_until, now))
    return [(frame["source_id"], frame["timestamp_s"], len(frame["samples"]) / 16_000) for frame in group]


def test_live_text_takes_only_the_time_that_both_sides_have_sent():
    microphone, system = (1.0, _frame("microphone", 0, 0.0)), (1.5, _frame("system", 0, 0.5))

    assert _goes_out([microphone], [1.0, 0.0], now=1.2) == []
    assert _goes_out([microphone, system], [1.0, 1.5], now=1.5) == [("microphone", 0.0, 1.0), ("system", 0.5, 0.5)]


def test_live_text_goes_out_in_whole_seconds_with_two_sides():
    # Half a second costs the model as much time as a whole one.
    rest, microphone = (1.5, _frame("system", 0, 1.0, np.ones(8_000, np.float32))), (2.0, _frame("microphone", 1, 1.0))
    system = (2.5, _frame("system", 1, 1.5))

    assert _goes_out([rest, microphone], [2.0, 1.5], now=2.0) == []
    assert _goes_out([rest, microphone, system], [2.0, 2.5], now=2.5) == [
        ("system", 1.0, 0.5), ("microphone", 1.0, 1.0), ("system", 1.5, 0.5),
    ]


def test_a_side_that_sends_nothing_holds_back_the_other_for_two_seconds_at_most():
    microphone = [(1.0, _frame("microphone", 0, 0.0)), (2.0, _frame("microphone", 1, 1.0))]

    assert _goes_out(microphone, [2.0, 0.0], now=2.9) == []
    assert _goes_out(microphone, [2.0, 0.0], now=3.0) == [("microphone", 0.0, 1.0)]


def test_sound_of_a_side_that_failed_waits_for_the_side_that_goes_on():
    # Only the microphone still counts, and it has not come as far yet.
    system = (10.5, _frame("system", 9, 9.9, np.ones(8_000, np.float32)))

    assert _goes_out([system], [9.9], now=10.6) == []
    assert _goes_out([system], [], now=10.6) == [("system", 9.9, 0.5)]


def test_a_single_source_goes_to_the_live_text_at_once_however_short():
    assert _goes_out([(5.0, _frame("microphone", 0, 4.9, np.ones(1_600, np.float32)))], [5.0], now=5.0) == [
        ("microphone", 4.9, 0.1),
    ]


def test_live_audio_group_splits_a_chunk_at_its_bounded_mix_window():
    pending = [
        (0.0, _frame("microphone", 0, 0.0, np.ones(80_000, np.float32))),
        (0.0, _frame("microphone", 1, 4.0, np.ones(80_000, np.float32))),
        (0.0, _frame("microphone", 2, 8.0, np.ones(80_000, np.float32))),
    ]

    group, remaining = _select_live_audio_group(pending)
    segments, cursor, stale = _mix_source_frames(group)

    assert len(segments[0][1]) == 10 * 16_000
    assert cursor == pytest.approx(10.0)
    assert len(remaining) == 1
    assert remaining[0][1]["timestamp_s"] == pytest.approx(10.0)
    assert len(remaining[0][1]["samples"]) == 3 * 16_000
    assert stale == 0


def test_live_mixer_discards_fully_stale_windows_without_allocating_audio():
    segments, emitted_until, stale_frames = _mix_source_frames(
        [_frame("system", 0, 0.0)], after_timestamp_s=1.0,
    )

    assert segments == []
    assert emitted_until == pytest.approx(1.0)
    assert stale_frames == 1


def test_live_mixer_preserves_absolute_timeline_ends_across_capture_gaps():
    frames = [
        _frame("microphone", 0, 0.0, np.ones(1_600, np.float32)),
        _frame("microphone", 1, 10.0, np.ones(1_600, np.float32)),
    ]

    segments, emitted_until, stale_frames = _mix_source_frames(frames)

    assert [len(samples) for _end, samples in segments] == [1_600, 1_600]
    assert [end for end, _samples in segments] == pytest.approx([0.1, 10.1])
    assert emitted_until == pytest.approx(10.1)
    assert stale_frames == 0


def test_live_asr_prefetch_stops_at_the_hard_pending_frame_capacity():
    assert _live_audio_fetch_limit(0) == 16
    assert _live_audio_fetch_limit(63) == 1
    assert _live_audio_fetch_limit(64) == 0


def test_oversized_websocket_frame_is_rejected_before_numpy_decode(monkeypatch):
    def should_not_decode(*args, **kwargs):
        pytest.fail("oversized payload must be rejected before NumPy decodes it")

    monkeypatch.setattr(np, "frombuffer", should_not_decode)
    payload = bytes(16_000 * 5 * 4 + 4)

    with pytest.raises(ValueError, match="five-second"):
        _decode_live_frame(payload, sample_rate=16_000)
