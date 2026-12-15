"""Pure logic of scripts/eval_speakers.py: conversation building and word speaker error."""
import numpy as np

from scripts.eval_speakers import SR, build_conversations, word_speaker_error


def _clips():
    voices = {"M-Finn": 10, "F-Mira": 10, "F-Johanna": 4}
    return [{"id": f"{v}-{i}", "voice": v, "samples": np.ones(2 * SR, dtype=np.float32)}
            for v, n in voices.items() for i in range(n)]


def test_conversations_never_reuse_clips_and_references_match_audio():
    convos = build_conversations(_clips(), 4, 20, seed=1)
    used = [t["clip"] for c in convos for t in c["turns"]]
    assert len(used) == len(set(used))
    assert {len({t["speaker"] for t in c["turns"]}) for c in convos} <= {2, 3}
    for c in convos:
        prev_end = None
        for t in c["turns"]:
            assert prev_end is None or 0.2 - 2e-3 <= t["start"] - prev_end <= 0.8 + 2e-3
            assert abs((t["end"] - t["start"]) * SR - 2 * SR) < 40
            assert c["samples"][int(t["start"] * SR) + 20: int(t["end"] * SR) - 20].all()
            prev_end = t["end"]


def test_word_speaker_error_uses_optimal_mapping_and_skips_overlap_and_silence():
    ref = [{"start": 0, "end": 4, "speaker": "A"}, {"start": 5, "end": 9, "speaker": "B"},
           {"start": 10, "end": 12, "speaker": "A"}, {"start": 11, "end": 13, "speaker": "B"}]
    # hypothesis labels are swapped (X=B, Y=A) and one word is wrong; 4.5 is silence, 11.5 is overlap
    words = [(1, "Y"), (2, "Y"), (3, "X"), (4.5, "X"), (6, "X"), (7, "X"), (11.5, "Y")]
    r = word_speaker_error(words, ref)
    assert (r["scored"], r["errors"]) == (5, 1)
    assert (r["skipped_no_reference"], r["skipped_overlap"]) == (1, 1)
    assert r["mapping"] == {"X": "B", "Y": "A"}
