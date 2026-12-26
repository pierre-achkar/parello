"""Briefs must not drop a negation. Bullets below are real qwen3.5:4b outputs."""
import pytest

from parello.llm.base import LLMError, LLMUnfinished
from parello.llm.brief import negation_flips, with_negation_check

SHIP = "Speaker 2: Great so we are not shipping on Monday it is the fourteenth not the thirteenth."
DE = "Speaker 2: Die Tests sind fertig, aber wir liefern nicht am Montag, sondern erst am Mittwoch."
BUDGET = "Speaker 2: No. We are not cutting marketing this year. We cut travel instead."


def flags(transcript, *bullets):
    return negation_flips(transcript, {"sections": [{"title": "S", "items": list(bullets)}]})


def test_flips_are_flagged():
    assert flags(SHIP, "Shipping is scheduled for Monday, the fourteenth, not the thirteenth.")
    assert flags(SHIP, "The release is confirmed for Monday the thirteenth.")
    assert flags(DE, "Das ursprüngliche Lieferdatum war Montag.")


def test_faithful_bullets_pass():
    assert not flags(SHIP, "We are not shipping on Monday; shipping is on the fourteenth.",
                     "Speaker 2 corrected the date from the thirteenth to the fourteenth.")
    assert not flags(DE, "Die Lieferung erfolgt am Mittwoch statt am Montag.",
                     "Shift delivery date from Monday to Wednesday",
                     "Wir liefern nicht am Montag.")
    assert not flags(BUDGET, "The marketing budget will not be cut this year.",
                     "Speaker 2 proposed cutting travel to avoid cutting the marketing budget.",
                     "The meeting discussed whether to cut the marketing budget.")


def test_meeting_block_is_not_checked():
    assert not negation_flips(SHIP, {"meeting": {"title": "Monday shipping thirteenth"}})


def test_regenerates_until_clean_and_keeps_warnings_otherwise():
    bad = {"summary": ["Shipping is scheduled for Monday."]}
    good = {"summary": ["We are not shipping on Monday."]}
    outputs = iter([bad, good])
    assert with_negation_check(lambda: dict(next(outputs)), SHIP) == good

    calls = []
    record = with_negation_check(lambda: calls.append(1) or dict(bad), SHIP)
    assert len(calls) == 3 and record["negation_warnings"] == ["Shipping is scheduled for Monday."]


def passes(*results):
    """A `make` that returns or raises `results` in order, and the list of its calls."""
    queue, calls = iter(results), []

    def make():
        calls.append(1)
        result = next(queue)
        if isinstance(result, Exception):
            raise result
        return dict(result)

    return make, calls


GOOD = {"summary": ["We are not shipping on Monday."]}
BAD = {"summary": ["Shipping is scheduled for Monday."]}
STUCK = LLMUnfinished("qwen3.5:4b did not finish the brief. Try again please.")


def test_a_pass_the_model_did_not_finish_is_tried_again():
    make, calls = passes(STUCK, GOOD)
    assert with_negation_check(make, SHIP) == GOOD
    assert len(calls) == 2


def test_a_finished_brief_is_kept_when_later_passes_do_not_finish():
    make, calls = passes(BAD, STUCK, STUCK)
    assert with_negation_check(make, SHIP)["negation_warnings"] == ["Shipping is scheduled for Monday."]
    assert len(calls) == 3


def test_the_message_shows_only_when_no_pass_finishes():
    make, calls = passes(STUCK, STUCK, STUCK)
    with pytest.raises(LLMUnfinished, match="did not finish the brief. Try again please."):
        with_negation_check(make, SHIP)
    assert len(calls) == 3


def test_other_failures_are_not_tried_again():
    make, calls = passes(LLMError("Parello's local AI is not running."), GOOD)
    with pytest.raises(LLMError, match="not running"):
        with_negation_check(make, SHIP)
    assert len(calls) == 1


LAUNCH = ("Speaker 2: I propose we launch on the 14th. Not on Monday, because the copy is not ready.\n"
          "Speaker 1: Should we announce it in the newsletter? We have not decided yet.")


def test_a_lone_negated_word_does_not_flag_unrelated_bullets():
    # "not decided yet" used to flag every bullet that said "decided" or "decision".
    assert not flags(LAUNCH, "The launch date for the new website was decided as the fourteenth.",
                     "The website launch date is the fourteenth.",
                     "Decide about the newsletter announcement next week.")
    assert flags(LAUNCH, "The copy is ready.")
