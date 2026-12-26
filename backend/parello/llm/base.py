"""The interface every LLM provider adapter implements.

One request in, one response out -- no streaming, no chat history. A brief
is generated from a whole transcript in a single call, so there is nothing
here to stream progressively.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Protocol


class LLMError(Exception):
    """Wraps whatever the provider or transport raised, with a message a
    person can read -- so callers don't need to know if they're looking at
    a connection refusal, an HTTP error, or a malformed response."""


class LLMUnfinished(LLMError):
    """The model started an answer and did not finish it. Asking again can work."""


@dataclass
class LLMResponse:
    content: str
    prompt_tokens: Optional[int] = None
    completion_tokens: Optional[int] = None


class LLMProvider(Protocol):
    """Implemented by `ollama.OllamaProvider`."""

    def complete(self, system: str, user: str, *, json_mode: bool = False,
                 schema: dict | None = None) -> LLMResponse:
        """Send one prompt, get one response. A `schema` (JSON Schema dict)
        implies JSON and constrains decoding where the provider supports it.

        Must never silently truncate `user` -- raise `LLMError` instead if it
        cannot fit. A caller handing over a whole meeting transcript is
        relying on the model actually reading all of it.
        """
        ...
