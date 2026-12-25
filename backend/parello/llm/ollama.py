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
of this module, not a hope.
"""

from __future__ import annotations

import json
import logging
import urllib.error
import urllib.request
from typing import Optional

from .base import LLMError, LLMResponse

log = logging.getLogger(__name__)

DEFAULT_BASE_URL = "http://127.0.0.1:11434"
DEFAULT_MODEL = "qwen3.5:4b"
DICTATION_BASE_URL = "http://127.0.0.1:11434"
DICTATION_ENDPOINTS = frozenset({"api/tags", "api/show", "api/chat"})
MODEL_NOT_DOWNLOADED = "The local AI model isn’t downloaded yet. Download it in Settings › Models."
NOT_RUNNING = "Ollama isn’t running right now. Try again in a moment."

# Deliberately generous chars-per-token for German/English mixed text, used
# only to size num_ctx -- never to decide whether to send. Overestimating
# costs a little unused KV-cache memory; underestimating is the one failure
# mode this whole module exists to rule out.
CHARS_PER_TOKEN = 2.5
COMPLETION_HEADROOM_TOKENS = 4096   # a filled meeting-protocol JSON is long
MIN_CTX = 8192
SHOW_TIMEOUT = 10.0
COMPLETE_TIMEOUT = 900.0   # a slow first load plus an hour-long transcript


class _RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request_json(request, timeout: float, opener=None) -> dict:
    open_request = opener.open if opener is not None else urllib.request.urlopen
    with open_request(request, timeout=timeout) as r:
        return json.load(r)


def _post(url: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    return _request_json(req, timeout)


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
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        _RejectRedirects(),
    )
    return _request_json(request, timeout, opener)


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
            "stream": False,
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

        try:
            body = _post(f"{self.base_url}/api/chat", payload, COMPLETE_TIMEOUT)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                raise LLMError(MODEL_NOT_DOWNLOADED) from exc
            raise LLMError(f"Ollama request failed: {exc}") from exc
        except urllib.error.URLError as exc:
            raise LLMError(NOT_RUNNING) from exc
        except Exception as exc:
            raise LLMError(f"Ollama request failed: {exc}") from exc

        content = body.get("message", {}).get("content", "")
        if not content:
            raise LLMError(
                f"{self.model} returned no summary text. Try again, or choose a different "
                f"Local AI model in Settings › Models."
                if info else
                MODEL_NOT_DOWNLOADED
            )
        return LLMResponse(
            content=content,
            prompt_tokens=body.get("prompt_eval_count"),
            completion_tokens=body.get("eval_count"),
        )
