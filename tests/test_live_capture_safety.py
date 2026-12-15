"""Safety limits for the live capture consumer and WebSocket frames."""

import numpy as np
import pytest

from parello.api.routes.live import (
    _decode_live_frame,
    _live_audio_fetch_limit,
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
