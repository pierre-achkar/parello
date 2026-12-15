"""Pure logic of scripts/demo.py: deterministic clip choice and joining."""
import numpy as np

from scripts.demo import GAP_S, SR, join, pick_clips


def _row(name, gender, score, chars=100):
    return {"file_name": name, "gender": gender, "ensemble_score": score, "transcript": "x" * chars}


ROWS = [_row(f"{g}{i}", g, i % 4) for g in ("FEMALE", "MALE") for i in range(10)] + [
    _row("short", "FEMALE", 9, chars=10)]


def test_pick_is_deterministic_and_alternates_genders():
    first = pick_clips(ROWS)
    assert first == pick_clips(list(reversed(ROWS)))
    assert [r["gender"] for r in first] == ["FEMALE", "MALE"] * 3
    assert "short" not in {r["file_name"] for r in first}


def test_join_puts_gaps_between_clips():
    samples, spans = join([np.ones(SR, dtype=np.float32)] * 2)
    assert len(samples) == int((2 + GAP_S) * SR)
    assert spans[1][0] == 1 + GAP_S
