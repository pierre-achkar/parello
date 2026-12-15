"""Final meeting transcripts use Parakeet for auto/EN/DE so language switches are not dropped."""

from types import SimpleNamespace

import pytest

from parello.api import capabilities
from parello.api.stores import prefs
from parello.core import asr


@pytest.fixture
def all_installed(monkeypatch):
    monkeypatch.setattr(asr, "module_available", lambda name: True)
    monkeypatch.setattr(asr.models, "is_cached", lambda repo: True)


def test_transcription_options_default_to_parakeet():
    from parello.core.pipeline import TranscribeOptions

    opts = TranscribeOptions().resolve()
    assert (opts.backend, opts.model) == ("parakeet", asr.DEFAULT_MODELS["parakeet"])


def test_app_jobs_use_parakeet_even_with_all_runtimes_installed(all_installed):
    assert capabilities.preferred_models("both")["asr_backend"] == "parakeet"


def test_parakeet_sub_word_tokens_join_into_words():
    tok = lambda text, start, end: SimpleNamespace(text=text, start=start, end=end)
    words = asr.parakeet_words([
        tok(" Go", 0.0, 0.1), tok("od", 0.1, 0.2), tok(" mor", 0.3, 0.4),
        tok("ning", 0.4, 0.5), tok(".", 0.5, 0.55), tok(" ", 0.6, 0.6),
    ])
    assert [w["word"] for w in words] == ["Good", "morning."]
    assert (words[1]["start"], words[1]["end"]) == (0.3, 0.55)


def test_old_transcript_engine_setting_is_dropped_on_load():
    assert "transcript_engine" not in prefs.clean({"transcript_engine": "whisper"})


def test_digit_tokens_without_a_space_follow_the_sentence_text():
    tok = lambda text, start, end: SimpleNamespace(text=text, start=start, end=end)
    tokens = [tok(" It", 0.0, 0.1), tok("em", 0.1, 0.2), tok("1", 0.3, 0.4), tok(".", 0.4, 0.45),
              tok(" We", 0.5, 0.6)]
    words = asr.parakeet_words(tokens, "Item 1. We")
    assert [w["word"] for w in words] == ["Item", "1.", "We"]
    assert (words[1]["start"], words[1]["end"]) == (0.3, 0.45)


def test_mismatched_text_falls_back_to_token_spaces():
    tok = lambda text, start, end: SimpleNamespace(text=text, start=start, end=end)
    words = asr.parakeet_words([tok(" a", 0, 1), tok(" b", 1, 2), tok(" c", 2, 3)], "a")
    assert [w["word"] for w in words] == ["a", "b", "c"]


def _speech_and_pauses(layout, sr=16000):
    """layout: list of (seconds, loud?) blocks -> float32 samples."""
    import numpy as np
    rng = np.random.default_rng(0)
    parts = [(rng.standard_normal(int(s * sr)) * (0.2 if loud else 0.001)).astype("float32") for s, loud in layout]
    return np.concatenate(parts)


def test_pauses_split_between_sentences_never_inside_speech():
    from parello.core import audio
    x = _speech_and_pauses([(4, True), (0.6, False), (5, True), (0.6, False), (4, True)])
    pieces = audio.split_at_pauses(x)
    assert len(pieces) == 3
    assert pieces[0][0] == 0 and pieces[-1][1] == len(x)
    for (_, end), (start, _) in zip(pieces, pieces[1:]):
        assert end == start  # contiguous, nothing dropped
    sr = 16000
    assert 4.0 * sr < pieces[0][1] < 4.6 * sr  # first cut lies inside the first pause


def test_short_pauses_and_short_pieces_are_not_cut():
    from parello.core import audio
    x = _speech_and_pauses([(1, True), (0.6, False), (1, True), (0.2, False), (4, True)])
    assert len(audio.split_at_pauses(x)) == 1  # 1 s piece is below the 3 s minimum; 0.2 s is no pause


def test_long_speech_without_pauses_is_split_at_the_maximum():
    from parello.core import audio
    x = _speech_and_pauses([(45, True)])
    pieces = audio.split_at_pauses(x)
    assert all(end - start <= 20 * 16000 for start, end in pieces)
    assert pieces[0][0] == 0 and pieces[-1][1] == len(x)
