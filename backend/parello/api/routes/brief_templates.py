"""Built-in and custom brief templates."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

from ..deps import Ctx
from ..schemas import BriefTemplateRequest
from ..stores.brief_templates import TemplateNotFound, TemplatePersistenceError, prompt_from_sections

router = APIRouter(prefix="/api/brief-templates", tags=["brief-templates"])


def _call(fn, *args):
    try:
        return fn(*args)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except TemplateNotFound as exc:
        raise HTTPException(404, str(exc)) from exc
    except TemplatePersistenceError as exc:
        raise HTTPException(503, str(exc)) from exc


def _prompt(body: BriefTemplateRequest) -> str | None:
    if body.prompt is not None or body.sections is None:
        return body.prompt
    try:
        return prompt_from_sections(body.sections)
    except (KeyError, TypeError) as exc:
        raise HTTPException(400, "Sections need a title.") from exc


@router.get("")
def list_templates(ctx: Ctx) -> dict:
    return {"templates": ctx.brief_templates.list()}


@router.post("")
def add_template(ctx: Ctx, body: BriefTemplateRequest) -> JSONResponse:
    return JSONResponse(_call(ctx.brief_templates.add, body.name, _prompt(body)), status_code=201)


@router.put("/{template_id}")
def update_template(ctx: Ctx, template_id: str, body: BriefTemplateRequest) -> dict:
    return _call(ctx.brief_templates.update, template_id, body.name, _prompt(body))


@router.delete("/{template_id}")
def delete_template(ctx: Ctx, template_id: str) -> dict:
    _call(ctx.brief_templates.remove, template_id)
    return {"ok": True}
