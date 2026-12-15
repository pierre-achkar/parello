"""FastAPI dependencies over `AppContext`.

Each router asks for exactly the pieces it uses, so what a route touches is
visible in its signature rather than in a thousand-line closure.
"""

from __future__ import annotations

from pathlib import Path
from typing import Annotated

from fastapi import Depends, Request, WebSocket

from ..jobs import JobStore
from .context import AppContext
from .stores.dictionary import DictionaryStore
from .stores.dictation_history import DictationHistory
from .stores.dictation_prefs import DictationPrefs
from .stores.prefs import Prefs
from .stores.snippets import SnippetStore
from .stores.transforms import TransformStore


def get_context(request: Request) -> AppContext:
    return request.app.state.ctx


def socket_context(websocket: WebSocket) -> AppContext:
    """`Request` is not available on a WebSocket route, so the socket carries
    its own accessor for the same object."""
    return websocket.app.state.ctx


def get_store(ctx: "Ctx") -> JobStore:
    return ctx.store


def get_settings(ctx: "Ctx") -> Prefs:
    return ctx.settings


def get_dictionary(ctx: "Ctx") -> DictionaryStore:
    return ctx.dictionary


def get_snippets(ctx: "Ctx") -> SnippetStore:
    return ctx.snippets


def get_transforms(ctx: "Ctx") -> TransformStore:
    return ctx.transforms


def get_dictation_history(ctx: "Ctx") -> DictationHistory:
    return ctx.dictation_history


def get_dictation_prefs(ctx: "Ctx") -> DictationPrefs:
    return ctx.dictation_prefs


def get_input_dir(ctx: "Ctx") -> Path:
    return ctx.input_dir


Ctx = Annotated[AppContext, Depends(get_context)]
Store = Annotated[JobStore, Depends(get_store)]
Settings = Annotated[Prefs, Depends(get_settings)]
Dictionary = Annotated[DictionaryStore, Depends(get_dictionary)]
Snippets = Annotated[SnippetStore, Depends(get_snippets)]
Transforms = Annotated[TransformStore, Depends(get_transforms)]
DictationHistoryStore = Annotated[DictationHistory, Depends(get_dictation_history)]
DictationPreferences = Annotated[DictationPrefs, Depends(get_dictation_prefs)]
InputDir = Annotated[Path, Depends(get_input_dir)]
