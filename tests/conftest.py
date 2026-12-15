import subprocess
import wave
from pathlib import Path

import pytest


@pytest.fixture(scope="session")
def tone_wav(tmp_path_factory) -> Path:
    """A real 2-second 16 kHz mono WAV, so decode tests exercise ffmpeg for real."""
    import math
    import struct

    path = tmp_path_factory.mktemp("audio") / "tone.wav"
    rate, seconds = 16_000, 2
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = b"".join(
            struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * n / rate)))
            for n in range(rate * seconds)
        )
        w.writeframes(frames)
    return path


@pytest.fixture(scope="session")
def has_ffmpeg() -> bool:
    try:
        subprocess.run(["ffmpeg", "-version"], capture_output=True, check=True)
        return True
    except (OSError, subprocess.CalledProcessError):
        return False


def words(spec):
    return [{"start": s, "end": e, "word": w, "score": 1.0} for s, e, w in spec]


@pytest.fixture
def sample_dictation():
    """Synthetic v1 result with stable identity and complete local provenance."""
    return {
        "session_id": "00000000-0000-4000-8000-000000000001",
        "raw_text": "We ship the local model today.",
        "final_text": "We ship the local model today!",
        "language": "en",
        "backend": "parakeet",
        "model_id": "local-test-model",
        "duration_s": 1.25,
        "timing_ms": {"transcription": 410, "cleanup": 90, "total": 500},
        "cleanup_status": "completed",
        "cleanup_model": "local-test-cleanup",
        "cleanup_warning": None,
    }


@pytest.fixture
def transcript():
    """Two speakers, with one word landing inside the wrong speaker's turn."""
    return {
        "segments": [
            {"id": 0, "start": 0.0, "end": 2.1, "text": "hello there how are you",
             "words": words([(0.0, 0.4, "hello"), (0.5, 0.9, "there"), (1.0, 1.3, "how"),
                             (1.4, 1.7, "are"), (1.8, 2.1, "you")])},
            {"id": 1, "start": 3.2, "end": 5.0, "text": "I am fine thanks",
             "words": words([(3.2, 3.6, "I"), (3.7, 4.05, "am"),
                             (4.1, 4.5, "fine"), (4.6, 5.0, "thanks,")])},
            {"id": 2, "start": 9.0, "end": 10.6, "text": "much later remark",
             "words": words([(9.0, 9.5, "much"), (9.6, 10.0, "later"), (10.1, 10.6, "remark.")])},
        ]
    }


@pytest.fixture
def turns():
    return [
        {"start": 0.0, "end": 2.2, "speaker": "Speaker 1"},
        {"start": 3.2, "end": 3.95, "speaker": "Speaker 2"},
        {"start": 3.95, "end": 5.1, "speaker": "Speaker 1"},
        {"start": 9.0, "end": 10.7, "speaker": "Speaker 2"},
    ]


@pytest.fixture
def fake_service():
    """A deterministic dictation harness that never loads or calls a model."""
    import threading
    from types import SimpleNamespace

    from parello.dictation.service import DictationService
    from parello.core.inference import BusyError

    class FakeClock:
        def __init__(self):
            self.value = 100.0

        def __call__(self):
            return self.value

    class FakeLease:
        def __init__(self, coordinator):
            self.coordinator = coordinator

        def release(self):
            self.coordinator.release_count += 1
            self.coordinator.held = False
            self.coordinator.lease_released.set()

    class FakeCoordinator:
        def __init__(self):
            self.held = False
            self.lease_released = threading.Event()
            self.release_count = 0

        def try_acquire(self, owner):
            assert owner == "dictation"
            if self.held:
                raise BusyError("dictation")
            self.held = True
            self.lease_released.clear()
            return FakeLease(self)

    class FakeSTT:
        def __init__(self):
            self.prepare_entered = threading.Event()
            self.prepare_finished = threading.Event()
            self.prepare_gate = None
            self.finish_entered = threading.Event()
            self.finish_gate = None
            self.feed_entered = threading.Event()
            self.feed_gate = None
            self.finished = {"raw_text": "hello world", "language": "en",
                             "backend": "parakeet", "model": "local-test-model",
                             "duration_s": 0.25}
            self.prepare_profiles = []
            self.begin_calls = []
            self.feed_calls = []
            self.cancel_calls = []
            self.cancel_finished = threading.Event()
            self.method_thread_ids = {name: [] for name in ("prepare", "begin", "feed", "finish", "cancel")}

        def prepare(self, profile):
            self.method_thread_ids["prepare"].append(threading.get_ident())
            self.prepare_profiles.append(dict(profile))
            self.prepare_entered.set()
            if self.prepare_gate is not None:
                assert self.prepare_gate.wait(5)
            self.prepare_finished.set()
            return {"status": "ready", "backend": "parakeet",
                    "model": "local-test-model", "language": profile["language"],
                    "partials": True}

        def begin(self, session_id):
            self.method_thread_ids["begin"].append(threading.get_ident())
            self.begin_calls.append(session_id)

        def feed(self, session_id, samples):
            self.method_thread_ids["feed"].append(threading.get_ident())
            self.feed_entered.set()
            if self.feed_gate is not None:
                assert self.feed_gate.wait(5)
            self.feed_calls.append((session_id, tuple(samples)))
            return {"finalized": "hello", "draft": "world", "elapsed": 0.25}

        def finish(self, session_id):
            self.method_thread_ids["finish"].append(threading.get_ident())
            self.finish_entered.set()
            if self.finish_gate is not None:
                assert self.finish_gate.wait(5)
            return self.finished

        def cancel(self, session_id):
            self.method_thread_ids["cancel"].append(threading.get_ident())
            self.cancel_calls.append(session_id)
            self.cancel_finished.set()

    stt = FakeSTT()
    coordinator = FakeCoordinator()
    events = []
    event_condition = threading.Condition()
    history = []
    clock = FakeClock()

    def emit(event):
        with event_condition:
            events.append(event)
            event_condition.notify_all()

    def clean(raw_text, language, prompt, *, model=None, cancelled=None, preserve_numbers=False, mode=None):
        if cancelled is not None and cancelled.is_set():
            return SimpleNamespace(text="", applied=False, warning=None,
                                   model=model or "local-test-cleanup", cancelled=True)
        return SimpleNamespace(text=raw_text.upper(), applied=True, warning=None,
                               model=model or "local-test-cleanup", cancelled=False)

    service = DictationService(
        stt=stt,
        cleanup=clean,
        coordinator=coordinator,
        history_sink=history.append,
        clock=clock,
        emit=emit,
    )

    class Harness:
        def __init__(self):
            self.service = service
            self.stt = stt
            self.coordinator = coordinator
            self.events = events
            self.history = history
            self.cleanup = clean
            self.clock = clock

        def deliver_stt_result(self, text):
            stt.finished = {**stt.finished, "raw_text": text}
            if stt.finish_gate is not None:
                stt.finish_gate.set()

        def wait_for_event(self, kind, timeout=2):
            with event_condition:
                return event_condition.wait_for(
                    lambda: any(event["type"] == kind for event in events), timeout
                )

    return Harness()


@pytest.fixture
def local_dictation_runner(fake_service):
    """Run corpus text through the real session coordinator and injected local adapters."""
    import json
    import struct
    import uuid

    corpus_path = Path(__file__).parent / "fixtures/dictation/corpus.json"
    cases = {
        case["id"]: case
        for case in json.loads(corpus_path.read_text(encoding="utf-8"))["corpus"]
    }

    class LocalDictationRunner:
        def run_fixture(self, case_id: str, *, cleanup: bool = False) -> dict:
            case = cases[case_id]
            session_id = str(uuid.uuid4())
            fake_service.events.clear()
            fake_service.history.clear()
            fake_service.stt.finished = {
                "raw_text": case["expected_text"],
                "language": case["language"],
                "backend": "parakeet",
                "model": "local-test-model",
                "duration_s": case["duration_s"],
            }
            fake_service.service.start(session_id, {
                "language": case["language"],
                "preference": "fast",
                "cleanup": cleanup,
                "local_model": "local-test-cleanup",
            })
            frame = uuid.UUID(session_id).bytes + struct.pack("<Qf", 1, 0.125)
            fake_service.service.feed(frame)
            fake_service.service.stop(session_id)

            event = next(
                event for event in reversed(fake_service.events)
                if event["type"] == "result"
            )
            record = fake_service.history[-1]
            payload = event["payload"]
            return {
                "backend": record["backend"],
                "model": record["model_id"],
                "text": payload["raw_text"],
                "final_text": payload["final_text"],
                "cleanup_status": payload["cleanup_status"],
                "timing_ms": payload["timing_ms"],
            }

    return LocalDictationRunner()


@pytest.fixture
def desktop_client(tmp_path, fake_service):
    """Desktop-mode API without credentials, for checking the auth boundary."""
    from fastapi.testclient import TestClient

    from parello.api import create_app

    app = create_app(
        input_dir=tmp_path / "desktop-input",
        output_dir=tmp_path / "desktop-output",
        state_file=tmp_path / "desktop-state.json",
        settings_file=tmp_path / "desktop-settings.json",
        dictionary_file=tmp_path / "desktop-dictionary.json",
        desktop_token="test-desktop-token",
        desktop_port=18421,
    )
    app.state.ctx.dictation_stt = fake_service.stt
    app.state.ctx.dictation_cleanup = fake_service.cleanup
    app.state.ctx.dictation_history_sink = fake_service.history.append
    app.state.ctx.inference = fake_service.coordinator
    with TestClient(app, base_url="http://127.0.0.1:18421") as client:
        yield client


@pytest.fixture
def persistent_dictation_client(tmp_path, fake_service):
    """A local app with the production SQLite sink and synthetic model output."""
    from fastapi.testclient import TestClient

    from parello.api import create_app

    state = tmp_path / "state"
    app = create_app(
        input_dir=tmp_path / "input",
        output_dir=tmp_path / "output",
        state_file=state / "jobs.json",
        settings_file=state / "settings.json",
        dictionary_file=state / "dictionary.json",
    )
    app.state.ctx.dictation_stt = fake_service.stt
    app.state.ctx.dictation_cleanup = fake_service.cleanup
    app.state.ctx.inference = fake_service.coordinator
    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client, app, state


@pytest.fixture
def transform_store(tmp_path):
    """A temporary local Transform store seeded with the built-in presets."""
    from parello.api.stores.transforms import TransformStore

    return TransformStore(tmp_path / "transforms.json")


@pytest.fixture
def authorized_desktop_client(desktop_client):
    desktop_client.headers.update({"Authorization": "Bearer test-desktop-token"})
    return desktop_client


@pytest.fixture(autouse=True)
def _sixteen_gb_mac(monkeypatch):
    """Fresh dictation prefs pick the polishing model by memory; keep tests host-independent."""
    from parello.core import catalog
    monkeypatch.setattr(catalog, "total_memory_gb", lambda: 16)
