"""Vocabulary and abbreviation entries that bias the ASR prompt."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from ..deps import Dictionary
from ..schemas import DictionaryEntryRequest, DictionaryEntryUpdateRequest
from ..stores.dictionary import DictionaryEntryNotFound, DictionaryPersistenceError

router = APIRouter(prefix="/api/dictionary", tags=["dictionary"])


@router.get("")
def list_entries(dictionary: Dictionary) -> dict:
    return {"entries": dictionary.list()}


@router.post("")
def add_entry(dictionary: Dictionary, body: DictionaryEntryRequest) -> JSONResponse:
    try:
        entry = dictionary.add(body.term, body.expansion)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except DictionaryPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return JSONResponse(entry, status_code=201)


@router.put("/{entry_id}")
def update_entry(
    dictionary: Dictionary, entry_id: str, body: DictionaryEntryUpdateRequest
) -> dict:
    try:
        return dictionary.update(entry_id, body.term, body.expansion, body.starred)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except DictionaryEntryNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except DictionaryPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc


@router.delete("/{entry_id}")
def delete_entry(dictionary: Dictionary, entry_id: str) -> dict:
    try:
        if not dictionary.remove(entry_id):
            raise HTTPException(404, "This term no longer exists.")
    except DictionaryPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {"ok": True}
