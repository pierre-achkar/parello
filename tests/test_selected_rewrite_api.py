"""The selected-rewrite preview is desktop-only, bounded, and private."""

from __future__ import annotations

import importlib
import json
import logging

import pytest

from parello.dictation.cleanup import MAX_INPUT_CHARS
from parello.dictation.selected_rewrite import SelectedRewriteError, SelectedRewriteResult

PATH = "/api/desktop/selected-rewrite/preview"
TOKEN = "Bearer test-desktop-token"
SOURCE = "private-selection-sentinel-73c2"


def _require_route(client):
    response = client.post(
        PATH,
        content=b"{",
        headers={**_headers(), "content-type": "application/json"},
    )
    assert response.status_code == 400, "selected rewrite preview must be registered in desktop mode"
    return importlib.import_module("parello.api.routes.selected_rewrite")


def _headers():
    return {"Authorization": TOKEN}


def test_preview_uses_active_transform_and_local_model_without_persisting_source(
    monkeypatch, desktop_client, tmp_path, caplog,
):
    route_module = _require_route(desktop_client)
    app = desktop_client.app
    transform = app.state.ctx.transforms.add("Concise rewrite", "Use concise words.")
    observed = []

    def fake_rewrite(selected_text, active_transform, model):
        observed.append((selected_text, active_transform, model))
        return SelectedRewriteResult("A safe candidate.", model, 12)

    monkeypatch.setattr(route_module, "rewrite_selected_text", fake_rewrite)
    payload = {"selected_text": SOURCE}

    with caplog.at_level(logging.INFO):
        unauthorized = desktop_client.post(PATH, json=payload)
        response = desktop_client.post(PATH, json=payload, headers=_headers())

    assert unauthorized.status_code == 401
    assert response.status_code == 200
    assert set(response.json()) == {
        "candidate", "transform_id", "transform_name", "model", "elapsed_ms",
    }
    assert response.json() == {
        "candidate": "A safe candidate.",
        "transform_id": transform["id"],
        "transform_name": "Concise rewrite",
        "model": "qwen3.5:4b",
        "elapsed_ms": 12,
    }
    assert observed == [(SOURCE, transform, "qwen3.5:4b")]
    assert SOURCE not in response.text
    assert SOURCE not in caplog.text
    assert app.state.ctx.dictation_history.list(query=SOURCE)["items"] == []
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert SOURCE.encode() not in path.read_bytes()


def test_preview_route_is_mounted_only_in_desktop_mode(desktop_client, persistent_dictation_client):
    standalone_client, _standalone_app, _state = persistent_dictation_client

    desktop_response = desktop_client.post(
        PATH,
        content=b"{",
        headers={**_headers(), "content-type": "application/json"},
    )
    standalone_response = standalone_client.post(PATH, content=b"{", headers={"content-type": "application/json"})

    assert desktop_response.status_code == 400
    assert standalone_response.status_code == 405


@pytest.mark.parametrize(
    "body",
    [
        b'{"selected_text":',
        b'{}',
        b'{"selected_text":42}',
        b'{"selected_text":"  \n"}',
        (b'{"selected_text":"' + SOURCE.encode() + b'","window":"private"}'),
        (b'{"selected_text":"' + SOURCE.encode() + b'\\ud800"}'),
    ],
    ids=["malformed", "missing", "non-string", "blank", "extra-metadata", "invalid-unicode"],
)
def test_invalid_request_shapes_are_rejected_without_echoing_selection(
    body, desktop_client, monkeypatch,
):
    route_module = _require_route(desktop_client)

    def must_not_rewrite(*_args, **_kwargs):
        raise AssertionError("invalid request must be rejected before inference")

    monkeypatch.setattr(route_module, "rewrite_selected_text", must_not_rewrite)
    response = desktop_client.post(
        PATH,
        content=body,
        headers={**_headers(), "content-type": "application/json"},
    )

    assert response.status_code == 400
    assert SOURCE not in response.text


def test_oversized_character_and_body_limits_are_rejected_before_inference(desktop_client, monkeypatch):
    route_module = _require_route(desktop_client)

    def must_not_rewrite(*_args, **_kwargs):
        raise AssertionError("oversized request must be rejected before inference")

    monkeypatch.setattr(route_module, "rewrite_selected_text", must_not_rewrite)
    too_many_chars = desktop_client.post(
        PATH,
        json={"selected_text": SOURCE + "x" * (MAX_INPUT_CHARS + 1)},
        headers=_headers(),
    )
    too_many_bytes = desktop_client.post(
        PATH,
        content=b'{"selected_text":"' + b"x" * (MAX_INPUT_CHARS * 12 + 257) + b'"}',
        headers={**_headers(), "content-type": "application/json"},
    )

    assert too_many_chars.status_code == 400
    assert too_many_bytes.status_code == 413
    assert SOURCE not in too_many_chars.text + too_many_bytes.text


def test_streaming_body_is_stopped_when_it_crosses_the_byte_limit(desktop_client, monkeypatch):
    route_module = _require_route(desktop_client)

    def must_not_rewrite(*_args, **_kwargs):
        raise AssertionError("oversized streaming request must be rejected before inference")

    monkeypatch.setattr(route_module, "rewrite_selected_text", must_not_rewrite)
    chunks = iter((
        b'{"selected_text":"',
        b"x" * (route_module.MAX_BODY_BYTES + 1),
        b'"}',
    ))

    response = desktop_client.post(
        PATH,
        content=chunks,
        headers={**_headers(), "content-type": "application/json"},
    )

    assert response.status_code == 413
    assert SOURCE not in response.text


def test_maximum_supplementary_unicode_selection_fits_escaped_body_limit(desktop_client, monkeypatch):
    route_module = _require_route(desktop_client)
    observed_lengths = []

    def fake_rewrite(selected_text, active_transform, model):
        observed_lengths.append(len(selected_text))
        return SelectedRewriteResult("safe candidate", model, 1)

    monkeypatch.setattr(route_module, "rewrite_selected_text", fake_rewrite)
    selected_text = "🧭" * MAX_INPUT_CHARS
    encoded = json.dumps(
        {"selected_text": selected_text}, ensure_ascii=True, separators=(",", ":")
    ).encode("utf-8")
    assert len(encoded) <= route_module.MAX_BODY_BYTES

    response = desktop_client.post(
        PATH,
        content=encoded,
        headers={**_headers(), "content-type": "application/json"},
    )

    assert response.status_code == 200
    assert observed_lengths == [MAX_INPUT_CHARS]
    assert selected_text not in response.text


def test_service_failures_are_generic_and_do_not_echo_text_or_log_it(desktop_client, monkeypatch, caplog):
    route_module = _require_route(desktop_client)

    def failed_rewrite(*_args, **_kwargs):
        raise SelectedRewriteError(f"unsafe details: {SOURCE}")

    monkeypatch.setattr(route_module, "rewrite_selected_text", failed_rewrite)
    with caplog.at_level(logging.INFO):
        response = desktop_client.post(PATH, json={"selected_text": SOURCE}, headers=_headers())

    assert response.status_code == 503
    assert SOURCE not in response.text
    assert SOURCE not in caplog.text


def test_a_failed_rewrite_says_why(desktop_client, monkeypatch):
    route_module = _require_route(desktop_client)
    message = "The rewrite took too long. Try again, or select less text."

    def failed_rewrite(*_args, **_kwargs):
        raise SelectedRewriteError(message)

    monkeypatch.setattr(route_module, "rewrite_selected_text", failed_rewrite)
    response = desktop_client.post(PATH, json={"selected_text": SOURCE}, headers=_headers())

    assert (response.status_code, response.json()["detail"]) == (503, message)
