"""Pure logic of scripts/eval_codeswitch.py: stream joining and English-word recall."""
import numpy as np

from scripts.eval_codeswitch import GAP_S, SR, english_recall, join_clips


def _clip(seconds, ref):
    return {"samples": np.ones(int(seconds * SR), dtype=np.float32), "reference": ref}


def test_join_inserts_silence_and_joins_references():
    samples, ref, n = join_clips([_clip(1, "a b"), _clip(2, "c")], max_s=60)
    assert (n, ref) == (2, "a b c")
    assert len(samples) == int((1 + GAP_S + 2) * SR)
    assert not samples[SR:int((1 + GAP_S) * SR)].any()


def test_join_caps_length_but_keeps_first_clip():
    _, ref, n = join_clips([_clip(5, "a"), _clip(5, "b")], max_s=8)
    assert (n, ref) == (1, "a")


def test_english_recall_counts_bag_matches():
    words = ["Das", "ist", "das", "Meeting", "Meeting", "ok"]
    langs = ["de", "de", "de", "en", "en", "en"]
    assert english_recall(words, langs, "das ist ein Meeting, ok") == (2, 3)
