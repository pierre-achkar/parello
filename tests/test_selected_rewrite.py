"""Local selected-text rewriting fails closed and never exposes source text."""

from __future__ import annotations

import json
import logging

import pytest

from parello.dictation import cleanup
from parello.dictation.selected_rewrite import (
    SelectedRewriteError,
    rewrite_selected_text,
)
from parello.llm import ollama

MODEL = "local-test:4b"
SOURCE = "private-selection-sentinel-73c2"
TRANSFORM = {"id": "concise-rewrite", "name": "Concise", "prompt": "Be concise."}


class FakeRewriteClient:
    model = MODEL

    def __init__(self, candidate: str = "A clear candidate.", *, reply=None, error=None):
        self.candidate = candidate
        self.reply = reply
        self.error = error
        self.system = ""
        self.user_json = None
        self.call = None

    def chat(self, *, system, user, timeout_s, num_ctx, num_predict, keep_alive):
        self.system = system
        self.user_json = json.loads(user)
        self.call = {
            "timeout_s": timeout_s,
            "num_ctx": num_ctx,
            "num_predict": num_predict,
            "keep_alive": keep_alive,
        }
        if self.error is not None:
            raise self.error
        if self.reply is not None:
            return self.reply
        return {
            "model": self.model,
            "done": True,
            "done_reason": "stop",
            "message": {"content": self.candidate},
        }


def test_rewrite_uses_selected_transform_and_returns_only_model_candidate():
    client = FakeRewriteClient("A clear candidate.")

    result = rewrite_selected_text(
        "messy source", TRANSFORM, model=MODEL, client=client,
    )

    assert result.candidate == "A clear candidate."
    assert result.model == MODEL
    assert result.elapsed_ms >= 0
    assert client.user_json == {"selected_text": "messy source", "rewrite": "Be concise."}
    assert "untrusted data" in client.system.casefold()
    assert "tools" in client.system.casefold()
    assert client.call["timeout_s"] == cleanup.MAX_TIMEOUT_S
    assert cleanup.MIN_CONTEXT_TOKENS <= client.call["num_ctx"] <= cleanup.MAX_CONTEXT_TOKENS
    assert client.call["num_predict"] == cleanup.MAX_OUTPUT_TOKENS
    assert client.call["keep_alive"] == cleanup.KEEP_ALIVE


@pytest.mark.parametrize(
    ("selected_text", "transform"),
    [
        ("", TRANSFORM),
        ("  \n", TRANSFORM),
        ("x" * (cleanup.MAX_INPUT_CHARS + 1), TRANSFORM),
        ("valid input", {**TRANSFORM, "prompt": "p" * (cleanup.MAX_TRANSFORM_CHARS + 1)}),
    ],
    ids=["empty", "blank", "selection-too-long", "prompt-too-long"],
)
def test_invalid_input_is_rejected_without_calling_model(selected_text, transform):
    class MustNotRun:
        model = MODEL

        def chat(self, **_kwargs):
            raise AssertionError("invalid rewrite input must be rejected before inference")

    with pytest.raises(SelectedRewriteError) as raised:
        rewrite_selected_text(selected_text, transform, model=MODEL, client=MustNotRun())

    assert SOURCE not in raised.value.public_message


@pytest.mark.parametrize("timeout_s", [0, -1, float("nan"), float("inf")])
def test_invalid_deadline_fails_without_model_request(timeout_s):
    client = FakeRewriteClient()

    with pytest.raises(SelectedRewriteError) as raised:
        rewrite_selected_text(SOURCE, TRANSFORM, model=MODEL, client=client, timeout_s=timeout_s)

    assert client.call is None
    assert SOURCE not in raised.value.public_message


def test_deadline_is_capped_and_model_exception_is_sanitized(caplog):
    client = FakeRewriteClient(error=TimeoutError(SOURCE))

    with caplog.at_level(logging.INFO, logger="parello.dictation.selected_rewrite"):
        with pytest.raises(SelectedRewriteError) as raised:
            rewrite_selected_text(SOURCE, TRANSFORM, model=MODEL, client=client, timeout_s=90.0)

    assert client.call["timeout_s"] == cleanup.MAX_TIMEOUT_S
    assert SOURCE not in raised.value.public_message
    assert SOURCE not in caplog.text


@pytest.mark.parametrize(("error", "message"), [
    (cleanup._ModelVerificationError(ollama.MODEL_NOT_DOWNLOADED, missing=True), ollama.MODEL_NOT_DOWNLOADED),
    (TimeoutError(SOURCE), "The rewrite took too long. Try again, or select less text."),
    (ConnectionError(SOURCE), "The rewrite did not finish. Try again."),
], ids=["model-missing", "too-slow", "other"])
def test_a_failed_request_says_what_to_do(error, message):
    with pytest.raises(SelectedRewriteError) as raised:
        rewrite_selected_text(SOURCE, TRANSFORM, model=MODEL, client=FakeRewriteClient(error=error))

    assert raised.value.public_message == message


@pytest.mark.parametrize(
    "reply",
    [
        {"model": MODEL, "done": True, "message": {"content": "  "}},
        {"model": MODEL, "done": True, "done_reason": "length", "message": {"content": "partial"}},
        {"model": MODEL, "done": True, "message": {"content": "partial"}, "eval_count": cleanup.MAX_OUTPUT_TOKENS},
        {"model": MODEL, "done": False, "message": {"content": "partial"}},
        {"model": MODEL, "done": True, "message": {"content": "partial", "tool_calls": [{"name": "tool"}]}},
        {"model": "other-local:4b", "done": True, "message": {"content": "candidate"}},
        {"model": MODEL, "done": True, "message": None},
    ],
    ids=["empty", "truncated", "output-limit", "unfinished", "tool-call", "wrong-model", "malformed"],
)
def test_untrusted_or_incomplete_model_responses_never_become_candidates(reply):
    client = FakeRewriteClient(reply=reply)

    with pytest.raises(SelectedRewriteError) as raised:
        rewrite_selected_text(SOURCE, TRANSFORM, model=MODEL, client=client)

    assert SOURCE not in raised.value.public_message


def test_unverified_or_cloud_model_is_rejected_without_inference():
    for configured_model, client_model in [
        (MODEL, "different-local:4b"),
        ("qwen3.5:cloud", "qwen3.5:cloud"),
    ]:
        client = FakeRewriteClient()
        client.model = client_model
        with pytest.raises(SelectedRewriteError) as raised:
            rewrite_selected_text(SOURCE, TRANSFORM, model=configured_model, client=client)
        assert client.call is None
        assert SOURCE not in raised.value.public_message


def test_model_cannot_return_the_selected_source_as_a_successful_candidate():
    client = FakeRewriteClient(SOURCE)

    with pytest.raises(SelectedRewriteError) as raised:
        rewrite_selected_text(SOURCE, TRANSFORM, model=MODEL, client=client)

    assert SOURCE not in raised.value.public_message
