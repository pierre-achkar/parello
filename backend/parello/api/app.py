"""FastAPI application backing the web UI.

Assembly only: build the stores, put them on `app.state`, mount the routers
from `routes/`, and serve the built frontend. Every handler lives in its own
module under `routes/`.

The Mac app runs in desktop mode, which requires its per-launch token on
every HTTP request and WebSocket upgrade. Without a token the app is open to
loopback hosts only; that mode exists for tests.
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .. import __version__
from ..core.inference import InferenceCoordinator
from ..core.model_preparation import DISK_FULL, is_disk_full
from ..core.recording_journal import RecordingJournal
from ..core.speaker_pack import SpeakerPack
from ..jobs import JobStore
from . import routes
from .context import AppContext
from .desktop_auth import DesktopAuthMiddleware, router as desktop_router
from .routes.selected_rewrite import router as selected_rewrite_router
from .stores.dictionary import DictionaryStore
from .stores.dictation_history import DictationHistory
from .stores.dictation_model_setup import DictationModelSetup
from .stores.dictation_prefs import DictationPrefs
from .stores.prefs import Prefs, adopt_legacy_local_model
from .stores.snippets import SnippetStore
from .stores.brief_templates import BriefTemplateStore
from .stores.transforms import TransformStore
from .web import mount_frontend

log = logging.getLogger(__name__)

LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "[::1]", "::1")


def create_app(input_dir: Path, output_dir: Path, state_file: Optional[Path] = None,
               allowed_hosts: Optional[list[str]] = None,
               settings_file: Optional[Path] = None,
               dictionary_file: Optional[Path] = None,
               desktop_token: Optional[str] = None,
               desktop_port: Optional[int] = None,
               snippets_file: Optional[Path] = None,
               default_output_parent: Optional[Path] = None) -> FastAPI:
    if (desktop_token is None) != (desktop_port is None):
        raise ValueError("desktop_token and desktop_port must be provided together")
    if desktop_token is not None and (not desktop_token or not 1 <= desktop_port <= 65535):
        raise ValueError("Desktop mode requires a non-empty token and valid bound port")

    input_dir = input_dir.expanduser().resolve()
    output_dir = output_dir.expanduser().resolve()
    input_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)

    state_root = next((path.parent for path in (
        state_file, settings_file, dictionary_file, snippets_file
    ) if path is not None),
                      output_dir.parent / ".parello")

    inference = InferenceCoordinator()
    speaker_pack = SpeakerPack(state_root / "speaker-labels" / "community-1-3533c8c") if desktop_token else None
    recording_journal = RecordingJournal(input_dir / ".live-sessions")
    # An app restart must turn prior in-progress sessions into recoverable
    # Interrupted entries before the UI asks for them.
    recording_journal.recover_interrupted()
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        try:
            yield
        finally:
            app.state.ctx.dictation_model_setup.close()
            if speaker_pack:
                speaker_pack.wait()

    app = FastAPI(
        title="Parello", version=__version__, docs_url=None, redoc_url=None,
        lifespan=lifespan,
    )
    settings = Prefs(settings_file)
    app.state.ctx = AppContext(
        store=JobStore(
            output_root=output_dir,
            input_root=input_dir,
            state_file=state_file,
            inference_coordinator=inference,
            audio_retention=lambda: settings.get()["audio_retention"],
            discard_journal=recording_journal.discard_stopped,
            speaker_pack_dir=speaker_pack.directory if speaker_pack else None,
            output_parent=(lambda: Path(settings.get()["output_folder"] or default_output_parent))
            if default_output_parent is not None else None,
        ),
        settings=settings,
        dictionary=DictionaryStore(dictionary_file),
        snippets=SnippetStore(snippets_file or state_root / "snippets.json"),
        transforms=TransformStore(state_root / "transforms.json"),
        brief_templates=BriefTemplateStore(state_root / "brief-templates.json"),
        dictation_history=DictationHistory(state_root / "dictations.sqlite"),
        dictation_model_setup=DictationModelSetup(
            state_file=state_root / "model-preparation.json",
        ),
        dictation_prefs=DictationPrefs(state_root / "dictation-prefs.json"),
        input_dir=input_dir,
        output_dir=output_dir,
        inference=inference,
        recording_journal=recording_journal,
        speaker_pack=speaker_pack,
    )
    adopt_legacy_local_model(app.state.ctx.settings, app.state.ctx.dictation_prefs)
    inference.make_room = app.state.ctx.dictation_stt.unload
    app.state.ctx.dictation_history_sink = lambda record: (
        app.state.ctx.dictation_history.add(record)
        if app.state.ctx.dictation_prefs.get()["history_enabled"]
        else None
    )
    app.state.ctx.dictation_history_update = app.state.ctx.dictation_history.update_cleanup

    @app.exception_handler(OSError)
    @app.exception_handler(HTTPException)
    async def full_disk(request, exc):
        # FastAPI hides a full disk during an upload behind a 400 about the body, with it as the cause.
        if is_disk_full(exc) or is_disk_full(exc.__cause__):
            log.warning("The disk is full.", exc_info=exc)
            return JSONResponse({"detail": DISK_FULL}, status_code=507)
        if isinstance(exc, HTTPException):
            return await http_exception_handler(request, exc)
        raise exc

    # Binding to loopback is not on its own enough to keep a browser out. Any
    # page you visit can resolve its own domain to 127.0.0.1 and then talk to
    # this server as a same-origin peer -- DNS rebinding -- which would hand it
    # your uploads and transcripts. Pinning the Host header closes that: a
    # rebound request still carries the attacker's domain.
    app.add_middleware(TrustedHostMiddleware,
                       allowed_hosts=list(allowed_hosts or LOOPBACK_HOSTS))

    for router in routes.ALL:
        app.include_router(router)

    if desktop_token is not None and desktop_port is not None:
        app.include_router(desktop_router)
        app.include_router(selected_rewrite_router)
        app.add_middleware(DesktopAuthMiddleware, token=desktop_token, port=desktop_port)

    # Last, so the SPA fallback cannot shadow an /api route.
    mount_frontend(app)
    return app
