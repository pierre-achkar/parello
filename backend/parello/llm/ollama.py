"""Local inference through Ollama, over its *native* API -- not the
OpenAI-compatible one.

That distinction is load-bearing. Confirmed by hand against `qwen3.5:4b`,
which reports a 262k native context: `/v1/chat/completions` silently
truncated a 15,000-token transcript down to about 2,000 tokens and returned
a confident summary of roughly the first eighth of the meeting, with no
error and no warning. Passing `options.num_ctx` through the OpenAI-shaped
endpoint made no difference -- it is simply not honoured there. Only
`/api/chat` respects `options.num_ctx`, so it is the only path that will not
quietly drop most of a meeting.

`complete()` sizes `num_ctx` to the actual prompt on every call, with
headroom for the completion, and raises rather than sends if that exceeds
what the model supports -- "never truncate" has to be an enforced property
of this module, not a hope. The chat is streamed, so an answer that only
repeats itself is stopped when it starts doing so, not at the timeout.
"""

from __future__ import annotations

import contextlib
import json
import logging
import time
import urllib.error
import urllib.request
from typing import Optional

from .base import LLMError, LLMResponse, LLMUnfinished

log = logging.getLogger(__name__)

DEFAULT_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_MODEL = "qwen3.5:4b"
DICTATION_BASE_URL = "http://127.0.0.1:11434"
DICTATION_ENDPOINTS = frozenset({"api/tags", "api/show", "api/chat"})
MODEL_NOT_DOWNLOADED = "The local AI model isn’t downloaded yet. Download it in Settings › Models."
NOT_RUNNING = "Local AI isn’t running right now. Try again in a moment."
NO_ANSWER = "The local AI model couldn’t answer. Close other apps to free memory, then try again."
TOO_SLOW = "The local AI model took too long. Try again, or choose a smaller model in Settings › Models."

# Deliberately generous chars-per-token for German/English mixed text, used
# only to size num_ctx -- never to decide whether to send. Overestimating
# costs a little unused KV-cache memory; underestimating is the one failure
# mode this whole module exists to rule out.
CHARS_PER_TOKEN = 2.5
COMPLETION_HEADROOM_TOKENS = 4096   # a filled meeting-protocol JSON is long
MIN_CTX = 8192
SHOW_TIMEOUT = 10.0
COMPLETE_TIMEOUT = 900.0   # a slow first load plus an hour-long transcript
# A stuck model repeats one unit without end: a word ("statt statt statt ..."), a sentence, a list
# entry or blank lines (qwen3.5:4b, docs/benchmarks/2026-12-26-local-models.md), or whole topics:
# about a real meeting of 50 minutes, qwen3.5:2b wrote the same three, 1,883 characters, round and round.
REPEAT_MIN = 400      # characters, so a short run of dashes is not one
REPEAT_TIMES = 20     # a short unit counts after so many times in a row,
REPEAT_ENOUGH = 2400  # a longer one after so many characters,
REPEAT_LONG = 3       # but not before it stood there three times
# It can also write blank space without end, which the engine holds back: no piece comes any more.
SILENCE = 30.0        # seconds between two pieces of an answer
STREAM_CHECK_EVERY = 16   # pieces of the answer between two looks


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open(request, timeout: float):
    """Straight to the engine on this Mac. A proxy from the network settings would get the whole
    transcript, so none is used, and a redirect is not followed."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _RejectRedirects())
    return opener.open(request, timeout=timeout)


def _request_json(request, timeout: float) -> dict:
    with _open(request, timeout) as r:
        return json.load(r)


class _Stuck(Exception):
    """The streamed answer only repeats itself, or nothing comes any more."""


def _repeats(text: str) -> bool:
    """True when `text` ends in one unit again and again. The unit is as long as it is back to where
    the end of `text` stands once more. A real brief never does this: checked on a 55,000-character
    protocol with 90 near-identical entries."""
    end = text[-REPEAT_MIN // 2:]
    before = text.rfind(end, 0, -1)
    if before < 0:
        return False
    unit = len(text) - len(end) - before
    size = max(REPEAT_MIN, min(REPEAT_TIMES * unit, REPEAT_ENOUGH), REPEAT_LONG * unit)
    tail = text[-size:]
    return len(tail) == size and tail[unit:] == tail[:-unit]


def _read_stream(request, timeout: float) -> dict:
    """Ollama's chat stream (one JSON line per piece), returned in the shape of an unstreamed
    answer: its last line with the whole text in it. Stops reading as soon as the answer is stuck;
    leaving the `with` closes the connection, which stops the model."""
    # ponytail: only an exact repetition is noticed. An answer that goes on with new text still
    # ends at the budget.
    deadline = time.monotonic() + timeout   # the same budget in total as the unstreamed call had
    text = ""
    try:
        with _open(request, timeout) as response:
            # The first piece is here, so the model is loaded and has read the transcript.
            with contextlib.suppress(AttributeError):   # urllib has no public way to change the timeout
                response.fp.raw._sock.settimeout(SILENCE)
            for count, line in enumerate(response, 1):
                if not line.strip():
                    continue
                piece = json.loads(line)
                if piece.get("error"):
                    raise RuntimeError(piece["error"])
                text += (piece.get("message") or {}).get("content") or ""
                if piece.get("done"):
                    return {**piece, "message": {"content": text}}
                if count % STREAM_CHECK_EVERY == 0:
                    if _repeats(text):
                        raise _Stuck()
                    if time.monotonic() > deadline:
                        raise TimeoutError("timed out")
    except TimeoutError as exc:
        if time.monotonic() < deadline:
            raise _Stuck() from exc
        raise
    raise urllib.error.URLError("the answer ended early")


def _post(url: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    return _read_stream(req, timeout) if payload.get("stream") else _request_json(req, timeout)


def dictation_request_json(path: str, payload: Optional[dict], timeout: float) -> dict:
    """Make a redirect-free, proxy-free request to the fixed local Ollama API."""
    if path not in DICTATION_ENDPOINTS:
        raise ValueError("unsupported local Ollama endpoint")
    if timeout <= 0:
        raise ValueError("timeout must be positive")

    url = f"{DICTATION_BASE_URL}/{path}"
    if payload is None:
        request = urllib.request.Request(url)
    else:
        request = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
    return _request_json(request, timeout)


def _show(base_url: str, model: str) -> dict:
    """Ollama's `/api/show` for `model`, or {} if the model isn't pulled or the daemon is unreachable."""
    try:
        info = _post(f"{base_url.rstrip('/')}/api/show", {"model": model}, SHOW_TIMEOUT)
    except Exception:
        return {}
    return info if isinstance(info, dict) else {}


def supports_thinking(info: dict) -> bool:
    return "thinking" in (info.get("capabilities") or [])


def model_context_length(base_url: str, model: str, info: Optional[dict] = None) -> Optional[int]:
    """The model's own ceiling, straight from Ollama's `/api/show`, so
    `num_ctx` is never requested past what the weights actually support.
    None if the model isn't pulled or the daemon isn't reachable --
    `complete()` then sizes to the estimate uncapped rather than failing a
    capability check that isn't this function's job."""
    info = _show(base_url, model) if info is None else info
    for key, value in info.get("model_info", {}).items():
        if key.endswith("context_length"):
            try:
                return int(value)
            except (TypeError, ValueError):
                return None
    return None


class OllamaProvider:
    def __init__(self, base_url: str = DEFAULT_BASE_URL, model: str = DEFAULT_MODEL):
        self.base_url = base_url.rstrip("/")
        self.model = model

    def complete(self, system: str, user: str, *, json_mode: bool = False,
                 schema: Optional[dict] = None) -> LLMResponse:
        estimate = int((len(system) + len(user)) / CHARS_PER_TOKEN) + COMPLETION_HEADROOM_TOKENS
        num_ctx = max(MIN_CTX, estimate)

        info = _show(self.base_url, self.model)
        ceiling = model_context_length(self.base_url, self.model, info)
        if ceiling and num_ctx > ceiling:
            raise LLMError(
                f"This transcript needs roughly {estimate:,} tokens of context, but "
                f"{self.model} only supports {ceiling:,}. Pick a model with a larger "
                f"context window."
            )

        payload = {
            "model": self.model,
            "messages": [{"role": "system", "content": system},
                         {"role": "user", "content": user}],
            "stream": True,
            "options": {"num_ctx": num_ctx, "temperature": 0.2},
        }
        if schema:
            payload["format"] = schema
        elif json_mode:
            payload["format"] = "json"
        if supports_thinking(info):
            # Thinking models (e.g. qwen3.5) otherwise spend the whole budget on hidden
            # reasoning and return empty content: 26 s vs 1 s on a two-line meeting.
            payload["think"] = False

        unfinished = f"{self.model} did not finish the brief. Try again please."
        try:
            body = _post(f"{self.base_url}/api/chat", payload, COMPLETE_TIMEOUT)
        except _Stuck as exc:
            raise LLMUnfinished(unfinished) from exc
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                raise LLMError(MODEL_NOT_DOWNLOADED) from exc
            log.warning("The local AI request failed.", exc_info=True)
            raise LLMError(NO_ANSWER) from exc
        except urllib.error.URLError as exc:
            raise LLMError(NOT_RUNNING) from exc
        except Exception as exc:
            log.warning("The local AI request failed.", exc_info=True)
            raise LLMError(TOO_SLOW if isinstance(exc, TimeoutError) else NO_ANSWER) from exc

        if body.get("done_reason") in {"length", "max_tokens"}:
            # Cut off by a limit of the model's own, so the JSON is incomplete.
            raise LLMUnfinished(unfinished)
        content = body.get("message", {}).get("content", "")
        if not content:
            if not info:
                raise LLMError(MODEL_NOT_DOWNLOADED)
            raise LLMUnfinished(
                f"{self.model} returned no summary text. Try again, or choose a different "
                f"Local AI model in Settings › Models."
            )
        return LLMResponse(
            content=content,
            prompt_tokens=body.get("prompt_eval_count"),
            completion_tokens=body.get("eval_count"),
        )
