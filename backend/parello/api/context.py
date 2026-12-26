"""Everything a request handler needs, assembled once at startup.

The routers are plain modules, so the stores they work on cannot be closed
over the way they were when every route lived inside `create_app`. They hang
off `app.state.ctx` instead, and `deps.py` hands them to a handler.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

from ..core.inference import InferenceCoordinator
from ..core.recording_journal import RecordingJournal
from ..core.speaker_pack import SpeakerPack
from ..dictation.cleanup import cleanup_text
from ..dictation.stt import ResidentSTT
from .stores.dictation_model_setup import DictationModelSetup
from ..jobs import JobStore
from .stores.dictionary import DictionaryStore
from .stores.dictation_history import DictationHistory
from .stores.dictation_prefs import DictationPrefs
from .stores.prefs import Prefs
from .stores.snippets import SnippetStore
from .stores.brief_templates import BriefTemplateStore
from .stores.transforms import TransformStore


@dataclass
class AppContext:
    store: JobStore
    settings: Prefs
    dictionary: DictionaryStore
    snippets: SnippetStore
    transforms: TransformStore
    brief_templates: BriefTemplateStore
    dictation_history: DictationHistory
    dictation_prefs: DictationPrefs
    input_dir: Path
    output_dir: Path
    inference: InferenceCoordinator
    recording_journal: RecordingJournal
    dictation_model_setup: DictationModelSetup = field(default_factory=DictationModelSetup)
    speaker_pack: SpeakerPack | None = None
    local_install: dict = field(default_factory=lambda: {"state": "idle", "model": None, "completed": 0, "total": 0, "message": ""})
    local_install_cancel: threading.Event = field(default_factory=threading.Event)
    local_install_lock: threading.Lock = field(default_factory=threading.Lock)
    local_install_stop: Callable[[], None] | None = None  # ends the running pull's connection; set while it is open

    # Shared resident weights, with a fresh session owner for each socket.
    dictation_stt: Any = field(default_factory=ResidentSTT)
    dictation_cleanup: Callable[..., Any] = cleanup_text
    dictation_history_sink: Optional[Callable[[dict[str, Any]], Optional[str]]] = None
    dictation_history_update: Optional[Callable[..., Any]] = None

    # Retained as a local admission guard for the live socket. The shared
    # coordinator also excludes other participating processes.
    live_active: bool = False
    pending_file_admissions: int = 0
    live_lock: threading.Lock = field(default_factory=threading.Lock)
