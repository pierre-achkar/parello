"""Local meeting summaries must not let thinking models swallow the answer."""

import json
import threading
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from parello.llm import ollama


def provider_with(monkeypatch, capabilities, content="{\"summary\": \"ok\"}", done_reason="stop"):
    sent = {}

    def fake_post(url, payload, timeout):
        if url.endswith("/api/show"):
            return {"capabilities": capabilities, "model_info": {"qwen.context_length": 32768}} if capabilities is not None else {}
        sent.update(payload)
        return {"message": {"content": content}, "done_reason": done_reason}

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
    with pytest.raises(ollama.LLMUnfinished, match="returned no summary text"):
        provider.complete("sys", "Speaker 1: hi")


@pytest.mark.parametrize("done_reason", ["length", "max_tokens"])
def test_an_answer_cut_off_at_the_limit_is_an_error_not_half_a_brief(monkeypatch, done_reason):
    provider, _ = provider_with(monkeypatch, ["completion"], content='{"summary": "statt statt statt',
                                done_reason=done_reason)
    with pytest.raises(ollama.LLMUnfinished) as caught:
        provider.complete("sys", "Speaker 1: hi", json_mode=True)
    assert str(caught.value) == "qwen3.5:4b did not finish the brief. Try again please."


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
    for jargon in ("ollama serve", "ollama pull", "127.0.0.1", "Ollama", "HTTP", "timed out"):
        assert jargon not in message
    return message


def test_missing_model_404_points_to_the_download(monkeypatch):
    message = chat_failure(monkeypatch, lambda url: urllib.error.HTTPError(url, 404, "Not Found", hdrs=None, fp=None))
    assert message == ollama.MODEL_NOT_DOWNLOADED


def test_refused_connection_says_ollama_is_not_running(monkeypatch):
    message = chat_failure(monkeypatch, lambda url: urllib.error.URLError("Connection refused"))
    assert message == ollama.NOT_RUNNING


def test_a_timeout_says_so_in_plain_words(monkeypatch):
    assert chat_failure(monkeypatch, lambda url: TimeoutError("timed out")) == ollama.TOO_SLOW


@pytest.mark.parametrize("error", [
    lambda url: urllib.error.HTTPError(url, 500, "Internal Server Error", hdrs=None, fp=None),
    lambda url: RuntimeError("model runner has unexpectedly stopped"),
])
def test_other_failures_give_the_plain_sentence(monkeypatch, error):
    assert chat_failure(monkeypatch, error) == ollama.NO_ANSWER


def test_schema_becomes_the_format_and_json_mode_stays_json(monkeypatch):
    provider, sent = provider_with(monkeypatch, ["completion"])
    schema = {"type": "object", "properties": {}}
    provider.complete("sys", "hi", json_mode=True, schema=schema)
    assert sent["format"] == schema
    provider.complete("sys", "hi", json_mode=True)
    assert sent["format"] == "json"


class FakeStream:
    """What `_open` returns for a streamed chat: JSON lines, read one at a time."""

    def __init__(self, lines):
        self.lines = iter(lines)
        self.read = 0
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.closed = True

    def __iter__(self):
        return self

    def __next__(self):
        line = next(self.lines)
        self.read += 1
        return json.dumps(line).encode() + b"\n"


def pieces(*texts):
    return [{"message": {"role": "assistant", "content": text}, "done": False} for text in texts]


def streaming(monkeypatch, lines):
    """The real `_post` and stream reader against a fake connection; `/api/show` is answered directly."""
    stream = FakeStream(lines)
    sent = {}

    def fake_open(request, timeout):
        if request.full_url.endswith("/api/show"):
            return FakeAnswer({"capabilities": ["completion"], "model_info": {"qwen.context_length": 32768}})
        sent.update(json.loads(request.data), timeout=timeout)
        return stream

    monkeypatch.setattr(ollama, "_open", fake_open)
    return ollama.OllamaProvider(model="qwen3.5:4b"), stream, sent


class FakeAnswer:
    """What `_open` returns for an unstreamed call."""

    def __init__(self, body):
        self.body = json.dumps(body).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def read(self, *_):
        body, self.body = self.body, b""
        return body


def test_a_streamed_answer_comes_back_whole_with_its_token_counts(monkeypatch):
    last = {"message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop",
            "prompt_eval_count": 12, "eval_count": 3}
    provider, stream, sent = streaming(monkeypatch, pieces('{"summary"', ': ["ok"]', "}") + [last])
    response = provider.complete("sys", "Speaker 1: hi", json_mode=True)
    assert response.content == '{"summary": ["ok"]}'
    assert (response.prompt_tokens, response.completion_tokens) == (12, 3)
    assert sent["stream"] is True
    assert stream.closed


def test_an_answer_that_only_repeats_itself_is_stopped_at_once(monkeypatch):
    def endless():
        yield from pieces('{"summary": ["Wir liefern nicht am Montag, sondern', " erst")
        while True:
            yield from pieces(" statt")

    provider, stream, _ = streaming(monkeypatch, endless())
    with pytest.raises(ollama.LLMUnfinished) as caught:
        provider.complete("sys", "Speaker 1: hi", json_mode=True)
    assert str(caught.value) == "qwen3.5:4b did not finish the brief. Try again please."
    assert stream.read < 200   # about 70 repeats, not thousands
    assert stream.closed       # which is what stops the model


# qwen3.5:2b wrote three topics of a real meeting round and round, 1,883 characters each time.
TOPICS = "".join(f'{{"title": "{title}", "discussion": ["{words}"], "outcome": ["Agreed."]}},\n    ' for title, words in (
    ("Risks", " ".join(f"risk {n}" for n in range(100))), ("Next steps", " ".join(f"step {n}" for n in range(50))),
    ("Meeting", " ".join(f"date {n}" for n in range(60)))))


@pytest.mark.parametrize("stuck", [" statt", "\n", "\n      ", "Wir schreiben den Teil neu, sonst dauert es noch ein Jahr. ",
                                   '{"decision": "Verschoben", "rationale": "Kein Budget", "status": "Final"},\n    ', TOPICS])
def test_a_repeated_word_sentence_entry_blank_line_or_group_of_topics_counts_as_stuck(stuck):
    assert ollama._repeats('{"summary": ["ok"], "decisions": [' + stuck * 400)


def test_topics_said_three_times_are_enough_and_twice_is_not():
    assert ollama._repeats('{"topics": [' + TOPICS * 3)
    assert not ollama._repeats('{"topics": [' + TOPICS * 2)


def test_a_long_real_answer_is_not_taken_for_a_stuck_one():
    # 90 entries that differ only in their number, twelve identical decisions in a row, and a rule of dashes.
    answer = '{"topics": [' + "".join(
        f'{{"title": "Punkt {n}", "discussion": ["Vorschlag: Teil neu schreiben."], "outcome": ["Entscheidung: Teil neu schreiben."]}},\n    '
        for n in range(1, 91))
    answer += '{"decision": "Verschoben", "rationale": "", "status": "Final"},\n    ' * 12 + "-" * 300 + '"Verschoben",\n    ' * 19
    assert not any(ollama._repeats(answer[:end]) for end in range(1, len(answer) + 1, 7))


def test_an_answer_that_goes_silent_counts_as_not_finished(monkeypatch):
    # qwen3.5:2b wrote blank space without end about a real meeting. The engine holds that back.
    hung_up = threading.Event()

    class Silent(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(pieces('{"summary": ["We move."]')[0]).encode() + b"\n")
            self.rfile.read(1)     # returns when the reader hangs up, which is what stops the model
            hung_up.set()

        def log_message(self, *_):
            pass

    monkeypatch.setattr(ollama, "SILENCE", 0.2)
    monkeypatch.setattr(ollama, "_show", lambda *_: {"capabilities": ["completion"]})
    with ThreadingHTTPServer(("127.0.0.1", 0), Silent) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with pytest.raises(ollama.LLMUnfinished, match="did not finish the brief"):
                ollama.OllamaProvider(f"http://127.0.0.1:{server.server_port}").complete("sys", "Speaker 1: hi")
            assert hung_up.wait(5)
        finally:
            server.shutdown()


def test_a_proxy_in_the_network_settings_never_gets_the_transcript(monkeypatch):
    # With a company's web proxy set on the Mac, the proxy got the whole meeting and the brief failed.
    got = []

    class Proxy(BaseHTTPRequestHandler):
        def do_POST(self):
            got.append(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_error(502)

        def log_message(self, *_):
            pass

    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.delenv("NO_PROXY", raising=False)
    with ThreadingHTTPServer(("127.0.0.1", 0), Proxy) as proxy:
        monkeypatch.setenv("http_proxy", f"http://127.0.0.1:{proxy.server_port}")
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        try:
            with pytest.raises(ollama.LLMError) as caught:
                ollama.OllamaProvider("http://127.0.0.1:9").complete("sys", "Speaker 1: hi")   # nothing runs there
        finally:
            proxy.shutdown()
    assert got == []
    assert str(caught.value) == ollama.NOT_RUNNING


def test_a_stream_that_ends_early_or_reports_an_error_is_a_plain_failure(monkeypatch):
    provider, _, _ = streaming(monkeypatch, pieces('{"summary"'))
    with pytest.raises(ollama.LLMError) as caught:
        provider.complete("sys", "Speaker 1: hi")
    assert str(caught.value) == ollama.NOT_RUNNING

    provider, _, _ = streaming(monkeypatch, pieces('{"summary"') + [{"error": "model runner has unexpectedly stopped"}])
    with pytest.raises(ollama.LLMError) as caught:
        provider.complete("sys", "Speaker 1: hi")
    assert str(caught.value) == ollama.NO_ANSWER
