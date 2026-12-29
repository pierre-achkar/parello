"""Personal, local-only exact-utterance snippets."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from ..deps import Snippets
from ..schemas import SnippetRequest
from ..stores.snippets import SnippetNotFound, SnippetPersistenceError

router = APIRouter(prefix="/api/snippets", tags=["snippets"])


@router.get("")
def list_snippets(snippets: Snippets) -> dict:
    return {"snippets": snippets.list()}


@router.post("")
def add_snippet(snippets: Snippets, body: SnippetRequest) -> JSONResponse:
    try:
        entry = snippets.add(body.trigger, body.body)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except SnippetPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return JSONResponse(entry, status_code=201)


@router.put("/{snippet_id}")
def update_snippet(snippets: Snippets, snippet_id: str, body: SnippetRequest) -> dict:
    try:
        return snippets.update(snippet_id, body.trigger, body.body)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except SnippetNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except SnippetPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc


@router.delete("/{snippet_id}")
def delete_snippet(snippets: Snippets, snippet_id: str) -> dict:
    try:
        if not snippets.remove(snippet_id):
            raise HTTPException(404, "This insert no longer exists.")
    except SnippetPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {"ok": True}
