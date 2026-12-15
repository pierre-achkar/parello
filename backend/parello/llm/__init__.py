"""LLM inference behind one interface: Ollama's native API on this machine.

Everything downstream -- `brief.py` today, an "ask this meeting" or
cross-meeting query later -- calls `LLMProvider.complete()`.
"""

from .base import LLMError, LLMProvider, LLMResponse
from .client import build_provider

__all__ = ["LLMError", "LLMProvider", "LLMResponse", "build_provider"]
