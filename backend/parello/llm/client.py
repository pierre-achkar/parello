"""Builds the brief provider from saved settings: Ollama, on this machine."""

from __future__ import annotations

from typing import Any

from .base import LLMProvider
from .ollama import DEFAULT_BASE_URL as OLLAMA_DEFAULT_URL
from .ollama import DEFAULT_MODEL as OLLAMA_DEFAULT_MODEL
from .ollama import OllamaProvider


def build_provider(settings: dict[str, Any]) -> LLMProvider:
    return OllamaProvider(
        base_url=settings.get("llm_local_url") or OLLAMA_DEFAULT_URL,
        model=settings.get("llm_local_model") or OLLAMA_DEFAULT_MODEL,
    )
