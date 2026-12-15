"""The app starts its own Ollama only when it has one and none is running."""

from parello.llm import bundled


def _fake_binary(tmp_path):
    binary = tmp_path / "ollama"
    binary.write_text("#!/bin/sh\necho \"$1 $OLLAMA_HOST $OLLAMA_NO_CLOUD\" > \"$(dirname \"$0\")/started\"\nexec sleep 30\n")
    binary.chmod(0o755)
    return binary


def test_starts_the_bundled_ollama_when_nothing_answers(tmp_path, monkeypatch):
    monkeypatch.setattr(bundled, "_answers", lambda url: False)
    process = bundled.start(str(_fake_binary(tmp_path)), url="http://127.0.0.1:11434")
    try:
        assert process is not None
        for _ in range(100):
            if (tmp_path / "started").exists():
                break
            process.poll()
            __import__("time").sleep(0.02)
        assert (tmp_path / "started").read_text().strip() == "serve 127.0.0.1:11434 1"
    finally:
        process.terminate()
        process.wait(5)


def test_a_running_ollama_wins(tmp_path, monkeypatch):
    monkeypatch.setattr(bundled, "_answers", lambda url: True)
    assert bundled.start(str(_fake_binary(tmp_path))) is None
    assert not (tmp_path / "started").exists()


def test_without_a_bundled_binary_nothing_starts(tmp_path, monkeypatch):
    monkeypatch.delenv("PARELLO_OLLAMA_BIN", raising=False)
    monkeypatch.setattr(bundled, "_answers", lambda url: False)
    assert bundled.start() is None
    assert bundled.start(str(tmp_path / "missing")) is None
