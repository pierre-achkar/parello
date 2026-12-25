"""Local meeting summaries must not let thinking models swallow the answer."""

import urllib.error

import pytest

from parello.llm import ollama


def provider_with(monkeypatch, capabilities, content="{\"summary\": \"ok\"}"):
    sent = {}

    def fake_post(url, payload, timeout):
        if url.endswith("/api/show"):
            return {"capabilities": capabilities, "model_info": {"qwen.context_length": 32768}} if capabilities is not None else {}
        sent.update(payload)
        return {"message": {"content": content}}

    monkeypatch.setattr(ollama, "_post", fake_post)
    return ollama.OllamaProvider(model="qwen3.5:4b"), sent


def test_thinking_models_answer_without_hidden_reasoning(monkeypatch):
    provider, sent = provider_with(monkeypatch, ["completion", "thinking"])
    assert provider.complete("sys", "Speaker 1: hi", json_mode=True).content
    assert sent["think"] is False


def test_models_without_thinking_get_no_think_flag(monkeypatch):
    provider, sent = provider_with(monkeypatch, ["completion"])
    provider.complete("sys", "Speaker 1: hi")
    assert "think" not in sent


def test_empty_answer_points_to_settings_not_to_a_missing_pull(monkeypatch):
    provider, _ = provider_with(monkeypatch, ["completion"], content="")
    with pytest.raises(ollama.LLMError, match="returned no summary text"):
        provider.complete("sys", "Speaker 1: hi")


def test_unknown_model_says_how_to_get_it(monkeypatch):
    provider, _ = provider_with(monkeypatch, None, content="")
    with pytest.raises(ollama.LLMError) as caught:
        provider.complete("sys", "Speaker 1: hi")
    assert str(caught.value) == ollama.MODEL_NOT_DOWNLOADED


def chat_failure(monkeypatch, error):
    def fake_post(url, payload, timeout):
        if url.endswith("/api/show"):
            return {}
        raise error(url)

    monkeypatch.setattr(ollama, "_post", fake_post)
    with pytest.raises(ollama.LLMError) as caught:
        ollama.OllamaProvider(model="qwen3.5:4b").complete("sys", "Speaker 1: hi")
    message = str(caught.value)
    for jargon in ("ollama serve", "ollama pull", "127.0.0.1"):
        assert jargon not in message
    return message


def test_missing_model_404_points_to_the_download(monkeypatch):
    message = chat_failure(monkeypatch, lambda url: urllib.error.HTTPError(url, 404, "Not Found", hdrs=None, fp=None))
    assert message == ollama.MODEL_NOT_DOWNLOADED


def test_refused_connection_says_ollama_is_not_running(monkeypatch):
    message = chat_failure(monkeypatch, lambda url: urllib.error.URLError("Connection refused"))
    assert message == ollama.NOT_RUNNING


def test_schema_becomes_the_format_and_json_mode_stays_json(monkeypatch):
    provider, sent = provider_with(monkeypatch, ["completion"])
    schema = {"type": "object", "properties": {}}
    provider.complete("sys", "hi", json_mode=True, schema=schema)
    assert sent["format"] == schema
    provider.complete("sys", "hi", json_mode=True)
    assert sent["format"] == "json"
