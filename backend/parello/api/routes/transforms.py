"""Personal, local-only dictation Transforms."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from ..deps import Transforms
from ..schemas import TransformRequest, TransformSelectionRequest
from ..stores.transforms import (
    SelectedTransformError,
    TransformNotFound,
    TransformPersistenceError,
)

router = APIRouter(prefix="/api/transforms", tags=["transforms"])


@router.get("")
def list_transforms(transforms: Transforms) -> dict:
    return {
        "transforms": transforms.list(),
        "selected_transform_id": transforms.selected_transform_id,
    }


@router.put("/selection")
def select_transform(transforms: Transforms, body: TransformSelectionRequest) -> dict:
    try:
        selected_id = transforms.select(body.transform_id)
    except TransformNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except TransformPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {"selected_transform_id": selected_id}


@router.post("")
def add_transform(transforms: Transforms, body: TransformRequest) -> JSONResponse:
    try:
        entry = transforms.add(body.name, body.prompt)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except TransformPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return JSONResponse(entry, status_code=201)


@router.put("/{transform_id}")
def update_transform(
    transforms: Transforms, transform_id: str, body: TransformRequest
) -> dict:
    try:
        return transforms.update(transform_id, body.name, body.prompt)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except TransformNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except TransformPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc


@router.post("/{transform_id}/reset")
def reset_transform(transforms: Transforms, transform_id: str) -> dict:
    try:
        return transforms.reset(transform_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except TransformNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except TransformPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc


@router.delete("/{transform_id}")
def delete_transform(
    transforms: Transforms, transform_id: str, replacement_id: str | None = None
) -> dict:
    try:
        if not transforms.remove(transform_id, replacement_id):
            raise HTTPException(404, "This rewrite no longer exists.")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except SelectedTransformError as exc:
        raise HTTPException(409, str(exc)) from exc
    except TransformNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except TransformPersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {"ok": True}
