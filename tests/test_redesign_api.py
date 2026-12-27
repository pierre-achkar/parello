import threading
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from parello.api import create_app
from parello.api.routes import settings as settings_routes
from parello.api.stores.prefs import clean
from parello.core import catalog


@pytest.fixture
def client(tmp_path):
    app = create_app(tmp_path / "in", tmp_path / "out", default_output_parent=tmp_path / "Documents" / "Parello")
    return TestClient(app, base_url="http://127.0.0.1")


@pytest.mark.parametrize("raw, saved", [
    ("  Mara   Lind ", "Mara Lind"), ("", ""), (None, ""), (7, ""), ("x" * 60, "x" * 30), ("Zoë\n", "Zoë"),
])
def test_display_name_is_one_short_line(raw, saved):
    assert clean({"display_name": raw})["display_name"] == saved


def test_a_missing_output_folder_is_reported(client, tmp_path):
    gone = tmp_path / "gone"
    client.post("/api/settings?partial=true", json={"output_folder": str(gone)})
    assert client.get("/api/settings").json()["output_folder_missing"] is True
    gone.mkdir()
    assert client.get("/api/settings").json()["output_folder_missing"] is False
    client.post("/api/settings?partial=true", json={"output_folder": ""})
    assert client.get("/api/settings").json()["output_folder_missing"] is False


def test_the_missing_folder_flag_is_never_stored(client, tmp_path):
    saved = client.post("/api/settings?partial=true",
                        json={"output_folder": str(tmp_path / "gone"), "output_folder_missing": False}).json()
    assert saved["output_folder_missing"] is True
    assert "output_folder_missing" not in client.app.state.ctx.settings.get()


def test_what_to_record_from_is_kept_by_later_partial_saves(client):
    saved = client.post("/api/settings?partial=true", json={"meeting_sources": ["system"]}).json()
    assert saved["meeting_sources"] == ["system"]
    later = client.post("/api/settings?partial=true", json={"timestamps": True}).json()
    assert later["meeting_sources"] == ["system"]
    assert client.get("/api/settings").json()["meeting_sources"] == ["system"]


def test_a_drive_that_does_not_answer_does_not_hold_up_the_settings(client, tmp_path, monkeypatch):
    answer, looks = threading.Event(), []

    def stuck(folder):
        looks.append(folder)
        answer.wait(10)
        return True

    monkeypatch.setattr(settings_routes, "_is_gone", stuck)
    monkeypatch.setattr(settings_routes, "FOLDER_ANSWER_S", 0.05)
    try:
        started = time.monotonic()
        client.post("/api/settings?partial=true", json={"output_folder": str(tmp_path)})
        for _ in range(3):
            assert client.get("/api/settings").json()["output_folder_missing"] is False
        assert time.monotonic() - started < 5
        assert len(looks) == 1  # one waiting look, however often the app asks
    finally:
        answer.set()


def test_a_drive_that_does_not_answer_does_not_hold_up_finder(client, tmp_path, monkeypatch):
    answer = threading.Event()
    monkeypatch.setattr(settings_routes, "_nearest_folder", lambda folder: answer.wait(10) and folder)
    monkeypatch.setattr(settings_routes, "FOLDER_ANSWER_S", 0.05)
    try:
        started = time.monotonic()
        assert client.get("/api/settings/output-folder-location").status_code == 504
        assert time.monotonic() - started < 5
    finally:
        answer.set()


def test_a_look_that_fails_does_not_block_the_next_one(monkeypatch):
    def broken(folder):
        raise ValueError("embedded null byte")

    monkeypatch.setattr(settings_routes, "_is_gone", broken)
    assert settings_routes._folder_missing("/chosen") is False
    monkeypatch.setattr(settings_routes, "_is_gone", lambda folder: True)
    assert settings_routes._folder_missing("/chosen") is True


def test_finder_opens_the_nearest_folder_that_exists(client, tmp_path):
    where = "/api/settings/output-folder-location"
    assert client.get(where).json() == {"path": str(tmp_path)}  # the default is made with the first transcript
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    client.post("/api/settings?partial=true", json={"output_folder": str(chosen)})
    assert client.get(where).json() == {"path": str(chosen)}


@pytest.mark.parametrize("free, text", [
    (1, "It needs 2.5 GB, and 1 GB is free on this Mac."),
    (4, "It needs 2.5 GB plus 2 GB to spare, and 4 GB is free on this Mac."),
    (1.6, "It needs 2.5 GB, and 1.6 GB is free on this Mac."),
    (5, None),
])
def test_the_disk_warning_gives_real_numbers(free, text):
    assert catalog.disk_warning(catalog.entry(catalog.PARAKEET_ID), {"free_disk_gb": free}) == text


def test_free_space_is_never_overstated(tmp_path):
    usage = SimpleNamespace(free=1_690_000_000)
    machine = catalog.machine_profile(sysctl=lambda _: None, disk_usage=lambda _: usage, cache_dir=tmp_path)
    assert machine["free_disk_gb"] == 1.6


def test_memory_is_read_from_sysctl_by_its_full_path(tmp_path, monkeypatch):
    # An app can be started with a search path that lacks /usr/sbin. Without the memory size
    # no model is ever judged too large for this Mac.
    commands = []

    def run(command, **_):
        commands.append(command)
        return SimpleNamespace(stdout="17179869184\n")

    monkeypatch.setattr(catalog.subprocess, "run", run)
    machine = catalog.machine_profile(disk_usage=lambda _: SimpleNamespace(free=10**10), cache_dir=tmp_path)
    assert machine["memory_gb"] == 16
    assert {command[0] for command in commands} == {"/usr/sbin/sysctl"}
