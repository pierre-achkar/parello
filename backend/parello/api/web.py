"""Serving the built frontend.

The UI is a Vite/React app under `frontend/`, built to `api/static/`. That
directory is generated, not checked in, so a clone that has never run
`npm run build` would otherwise 404 on `/` with nothing to explain why --
`mount_frontend` serves a short page saying what to run instead.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles


log = logging.getLogger(__name__)

# Installed: package data next to this module. Developing from a clone with
# `npm run dev`, Vite serves the app itself and proxies /api here instead.
STATIC_DIR = Path(__file__).parent / "static"

NOT_BUILT = """<!doctype html>
<html><head><meta charset="utf-8"><title>Parello</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:34rem;margin:20vh auto;padding:0 1.5rem}
code{background:#eee;padding:.15em .4em;border-radius:4px}</style></head>
<body>
<h1>The frontend has not been built</h1>
<p>Parello's API is running, but the web UI is compiled from <code>frontend/</code>
and no build output was found.</p>
<pre><code>cd frontend
npm install
npm run build</code></pre>
<p>Then reload this page. While working on the UI, <code>npm run dev</code> serves it
on its own port with hot reload and proxies the API here.</p>
</body></html>"""


def _reject_unknown_api(path: str) -> None:
    """The catch-all below is registered last, but it still matches any /api
    path no route claimed -- including a traversal attempt the file routes
    refused to match. Those must stay 404s rather than being answered with
    the app shell."""
    if path.startswith("api/"):
        raise HTTPException(404, "No such endpoint.")


def mount_frontend(app: FastAPI) -> None:
    static_dir = Path(os.environ.get("PARELLO_STATIC_DIR") or STATIC_DIR).expanduser()
    index = static_dir / "index.html"

    if not index.is_file():
        log.warning("No frontend build in %s; serving build instructions.", static_dir)

        @app.get("/{path:path}", response_class=HTMLResponse, include_in_schema=False)
        def not_built(path: str = "") -> HTMLResponse:
            _reject_unknown_api(path)
            return HTMLResponse(NOT_BUILT, status_code=503)

        return

    assets = static_dir / "assets"
    if assets.is_dir():
        app.mount("/assets", StaticFiles(directory=assets), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str = "") -> FileResponse:
        """Any non-API path renders the app; the client router takes it from
        there. A file that really exists (favicon, a manifest) is served as
        itself, so only unknown paths fall through to the shell."""
        _reject_unknown_api(path)
        if path:
            candidate = (static_dir / path).resolve()
            if candidate.is_file() and static_dir.resolve() in candidate.parents:
                return FileResponse(candidate)
        return FileResponse(index)
