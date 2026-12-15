"""The merge is the subtlest logic in the project: word-level speaker
assignment, boundary smoothing, and a windowed index that must agree exactly
with the naive version it replaced."""

import random

import pytest

from parello.core import merge


def brute_force(unit, turns, max_gap):
    """The obvious O(n) implementation TurnIndex is an optimisation of."""
    best, best_overlap = None, 0.0
    nearest, nearest_gap = None, float("inf")
    for t in turns:
        overlap = min(unit["end"], t["end"]) - max(unit["start"], t["start"])
        if overlap > best_overlap:
            best, best_overlap = t["speaker"], overlap
        elif best is None:
            gap = max(t["start"] - unit["end"], unit["start"] - t["end"], 0.0)
            if gap < nearest_gap:
                nearest, nearest_gap = t["speaker"], gap
    if best is not None:
        return best
    return nearest if nearest_gap <= max_gap else None


class TestTurnIndex:
    def test_matches_brute_force_on_random_input(self):
        rng = random.Random(0)
        turns, t = [], 0.0
        for i in range(500):
            d = rng.uniform(0.3, 4.0)
            turns.append({"start": round(t, 3), "end": round(t + d, 3), "speaker": f"S{i % 5}"})
            t += d + rng.uniform(0, 0.4)

        index = merge.TurnIndex(turns)
        for _ in range(2000):
            start = rng.uniform(-5, t + 5)
            unit = {"start": start, "end": start + rng.uniform(0, 0.6)}
            assert index.assign(unit, 2.0) == brute_force(unit, turns, 2.0)

    def test_picks_maximum_overlap_not_first_touch(self, turns):
        index = merge.TurnIndex(turns)
        # Straddles both turns but overlaps the second far more.
        assert index.assign({"start": 3.9, "end": 5.0}, 2.0) == "Speaker 1"

    def test_word_in_a_gap_borrows_the_nearest_turn(self, turns):
        index = merge.TurnIndex(turns)
        assert index.assign({"start": 2.5, "end": 2.7}, 2.0) == "Speaker 1"

    def test_word_beyond_max_gap_is_unassigned(self, turns):
        index = merge.TurnIndex(turns)
        assert index.assign({"start": 100.0, "end": 100.5}, 2.0) is None

    def test_zero_length_word_inside_a_turn_still_matches(self, turns):
        index = merge.TurnIndex(turns)
        assert index.assign({"start": 1.0, "end": 1.0}, 2.0) == "Speaker 1"

    def test_empty_turns_assigns_nothing(self):
        assert merge.TurnIndex([]).assign({"start": 1.0, "end": 2.0}, 2.0) is None


class TestUnits:
    def test_prefers_words_over_segments(self, transcript):
        units, word_level = merge.transcript_units(transcript["segments"])
        assert word_level is True
        assert len(units) == 12

    def test_falls_back_to_segments_without_word_timestamps(self, transcript):
        stripped = [{k: v for k, v in s.items() if k != "words"} for s in transcript["segments"]]
        units, word_level = merge.transcript_units(stripped)
        assert word_level is False
        assert len(units) == 3

    def test_skips_empty_segments(self):
        units, _ = merge.transcript_units([{"id": 0, "start": 0, "end": 1, "text": ""}])
        assert units == []


class TestSmoothing:
    def test_absorbs_a_single_word_island(self):
        units = [{"start": i, "end": i + 0.3, "speaker": s, "text": "x"}
                 for i, s in enumerate(["A", "A", "B", "A", "A"])]
        assert merge.smooth(units) == 1
        assert [u["speaker"] for u in units] == ["A"] * 5

    def test_leaves_a_genuine_two_word_turn_alone(self):
        units = [{"start": i, "end": i + 0.3, "speaker": s, "text": "x"}
                 for i, s in enumerate(["A", "A", "B", "B", "A"])]
        assert merge.smooth(units) == 0

    def test_does_not_absorb_a_long_word(self):
        units = [{"start": 0, "end": 0.3, "speaker": "A", "text": "x"},
                 {"start": 1, "end": 3.5, "speaker": "B", "text": "x"},
                 {"start": 4, "end": 4.3, "speaker": "A", "text": "x"}]
        assert merge.smooth(units) == 0


class TestFillUnknown:
    def test_inherits_backwards_then_forwards(self):
        units = [{"speaker": None}, {"speaker": "A"}, {"speaker": None}, {"speaker": "B"}]
        merge.fill_unknown(units)
        assert [u["speaker"] for u in units] == ["A", "A", "A", "B"]

    def test_all_unknown_stays_unknown(self):
        units = [{"speaker": None}, {"speaker": None}]
        merge.fill_unknown(units)
        assert [u["speaker"] for u in units] == [None, None]


class TestMerge:
    def test_final_segments_link_to_live_segments_by_timestamp(self):
        final = [
            {"id": 4, "start": 0.8, "end": 2.0, "text": "final wording"},
            {"id": 5, "start": True, "end": 3.0, "text": "invalid span"},
        ]
        live = [
            {"id": "draft-a", "start": 0.0, "end": 1.1, "text": "first"},
            {"id": "draft-b", "start": 1.0, "end": 2.5, "text": "second"},
            {"id": "draft-c", "start": 2.1, "end": 3.0, "text": "later"},
        ]

        assert merge.link_live_segments(final, live) == [{
            "id": 4, "start": 0.8, "end": 2.0, "text": "final wording",
            "live_segment_ids": ["draft-a", "draft-b"],
        }, {"id": 5, "start": True, "end": 3.0, "text": "invalid span"}]
        assert final[0]["text"] == "final wording"

    def test_splits_a_segment_across_two_speakers(self, transcript, turns):
        out = merge.merge(transcript, turns)
        assert [(u["speaker"], u["text"]) for u in out] == [
            ("Speaker 1", "hello there how are you"),
            ("Speaker 2", "I am"),
            ("Speaker 1", "fine thanks,"),
            ("Speaker 2", "much later remark."),
        ]

    def test_diarized_utterances_keep_live_segment_provenance(self):
        transcript = {"segments": [
            {"start": 0.0, "end": 1.0, "text": "hello", "live_segment_ids": ["draft-1"]},
            {"start": 1.1, "end": 2.0, "text": "there", "live_segment_ids": ["draft-1", "draft-2"]},
        ]}
        turns = [{"start": 0.0, "end": 2.0, "speaker": "Speaker 1"}]

        out = merge.merge(transcript, turns)

        assert out == [{"speaker": "Speaker 1", "start": 0.0, "end": 2.0,
                        "text": "hello there", "live_segment_ids": ["draft-1", "draft-2"]}]

    def test_segment_level_fallback_is_coarser(self, transcript, turns):
        stripped = {"segments": [{k: v for k, v in s.items() if k != "words"}
                                 for s in transcript["segments"]]}
        out = merge.merge(stripped, turns)
        assert len(out) == 2  # whole segments, so the split is lost

    def test_orphan_words_become_unknown(self, turns):
        far = {"segments": [{"id": 0, "start": 100.0, "end": 101.0, "text": "orphan",
                             "words": [{"start": 100.0, "end": 101.0, "word": "orphan"}]}]}
        assert merge.merge(far, turns)[0]["speaker"] == "SPEAKER_UNKNOWN"

    def test_split_gap_starts_a_new_utterance(self, turns):
        same = {"segments": [{"id": 0, "start": 0.0, "end": 2.0, "text": "a b",
                              "words": [{"start": 0.0, "end": 0.2, "word": "a"},
                                        {"start": 1.9, "end": 2.0, "word": "b"}]}]}
        assert len(merge.merge(same, turns, split_gap=0.5)) == 2
        assert len(merge.merge(same, turns, split_gap=5.0)) == 1

    def test_empty_transcript_raises(self, turns):
        with pytest.raises(RuntimeError, match="no usable segments"):
            merge.merge({"segments": []}, turns)

    def test_smoothing_can_be_disabled(self, transcript, turns):
        assert merge.merge(transcript, turns, smoothing=False) is not None
