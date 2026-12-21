"""Request bodies. Responses stay plain dicts -- they are assembled from
`Job.to_dict()` and the result files, and a second shape to keep in step
would only drift."""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field


class RenameRequest(BaseModel):
    names: dict[str, str]
    allow_merge: bool = False


class LineSpeakerRequest(BaseModel):
    index: int
    speaker: str


class RenameRecordingTitleRequest(BaseModel):
    title: str


class RetryRequest(BaseModel):
    model: Optional[str] = None
    add_speaker_labels: bool = False


class DictionaryEntryRequest(BaseModel):
    term: str
    expansion: Optional[str] = None


class DictionaryEntryUpdateRequest(BaseModel):
    term: str
    expansion: Optional[str] = None
    starred: bool


class SnippetRequest(BaseModel):
    trigger: str
    body: str


class TransformRequest(BaseModel):
    name: str
    prompt: str


class BriefTemplateRequest(BaseModel):
    name: str
    prompt: Optional[str] = None
    sections: Optional[list[dict]] = None  # older clients: converted to a prompt


class BriefRequest(BaseModel):
    template: str = "protocol"
    language: Optional[str] = None  # "auto" = the transcript's; None = the saved setting


class TransformSelectionRequest(BaseModel):
    transform_id: str


class TaskTick(BaseModel):
    key: str = Field(max_length=20)  # "<section index>:<task index>", or "actions:<index>" for brief/v1
    done: bool
    generated_at: str = Field(max_length=40)
