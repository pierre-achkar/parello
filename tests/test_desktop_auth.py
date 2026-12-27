"""Desktop mode authenticates every web and dictation request."""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import select
import stat
import subprocess
import sys
import time

import pytest
from starlette.websockets import WebSocketDisconnect


DESKTOP_ORIGIN = "http://127.0.0.1:18421"


def test_desktop_api_requires_credentials(desktop_client):
    response = desktop_client.get("/api/desktop/health")

    assert response.status_code == 401


def test_desktop_api_accepts_native_bearer_and_webview_cookie(
    desktop_client, authorized_desktop_client
):
    bearer = authorized_desktop_client.get(
        "/api/desktop/health", headers={"Origin": DESKTOP_ORIGIN}
    )
    cookie = desktop_client.get(
        "/api/desktop/health",
        headers={"Origin": DESKTOP_ORIGIN},
        cookies={"parello_desktop": "test-desktop-token"},
    )

    assert bearer.status_code == cookie.status_code == 200
    assert bearer.json()["status"] == cookie.json()["status"] == "ok"
    assert bearer.json()["protocol_version"] == 1
    assert bearer.json()["workspace_api_version"] == 1


def test_cookie_authenticated_http_read_can_omit_origin(desktop_client):
    response = desktop_client.get(
        "/api/desktop/health",
        cookies={"parello_desktop": "test-desktop-token"},
    )

    assert response.status_code == 200


def test_foreign_origin_is_rejected_even_with_valid_credentials(authorized_desktop_client):
    response = authorized_desktop_client.get(
        "/api/desktop/health", headers={"Origin": "https://example.invalid"}
    )

    assert response.status_code == 403


def test_desktop_host_must_match_the_owned_ephemeral_port(desktop_client):
    response = desktop_client.get(
        "/api/desktop/health",
        headers={"host": "127.0.0.1:18422", "Authorization": "Bearer test-desktop-token"},
    )

    assert response.status_code == 403


def test_cookie_authenticated_websocket_requires_a_same_origin(desktop_client):
    with pytest.raises(WebSocketDisconnect):
        with desktop_client.websocket_connect(
            "/api/dictation",
            headers={"host": "127.0.0.1:18421", "Origin": "https://example.invalid"},
            cookies={"parello_desktop": "test-desktop-token"},
        ):
            pytest.fail("foreign-origin websocket unexpectedly connected")


def test_cookie_authenticated_websocket_requires_an_origin(desktop_client):
    with pytest.raises(WebSocketDisconnect):
        with desktop_client.websocket_connect(
            "/api/dictation",
            headers={"host": "127.0.0.1:18421"},
            cookies={"parello_desktop": "test-desktop-token"},
        ):
            pytest.fail("originless cookie-authenticated websocket unexpectedly connected")


def test_cookie_authenticated_mutation_requires_an_origin(desktop_client):
    response = desktop_client.post(
        "/api/dictionary",
        cookies={"parello_desktop": "test-desktop-token"},
    )

    assert response.status_code == 403


def test_native_bearer_websocket_can_connect_without_browser_origin(authorized_desktop_client):
    with authorized_desktop_client.websocket_connect(
        "/api/dictation",
        headers={"host": "127.0.0.1:18421", "Authorization": "Bearer test-desktop-token"},
    ) as websocket:
        websocket.close()


def _read_ready_line(process: subprocess.Popen[str], timeout: float) -> dict:
    assert process.stdout is not None
    readable, _, _ = select.select([process.stdout], [], [], timeout)
    if not readable:
        stderr = process.stderr.read() if process.stderr else ""
        raise AssertionError(f"desktop backend did not announce readiness: {stderr}")
    line = process.stdout.readline()
    assert line, "desktop backend exited before its ready handshake"
    return json.loads(line)


def test_desktop_cli_emits_one_authenticated_ready_handshake(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    backend_root = str(repo_root / "backend")
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(
        filter(None, (backend_root, os.environ.get("PYTHONPATH")))
    )}
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "parello.cli.desktop",
            "--port",
            "0",
            "--state-root",
            str(tmp_path / "Application Support"),
        ],
        cwd=repo_root,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdin=subprocess.PIPE,
        text=True,
    )
    try:
        ready = _read_ready_line(process, timeout=20)
        assert ready["version"] == 1
        assert 0 < ready["port"] < 65536
        assert ready["pid"] == process.pid
        assert isinstance(ready["token"], str) and len(ready["token"]) >= 32
        assert stat.S_IMODE((tmp_path / "Application Support").stat().st_mode) & 0o077 == 0

        import urllib.error
        import urllib.request

        base = f"http://127.0.0.1:{ready['port']}/api/desktop/health"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request(base, headers={"Authorization": f"Bearer {ready['token']}"})
        with opener.open(request, timeout=5) as response:
            health = json.load(response)
        assert health["status"] == "ok"
        assert health["protocol_version"] == ready["version"]

        try:
            opener.open(base, timeout=5)
        except urllib.error.HTTPError as error:
            assert error.code == 401
        else:
            raise AssertionError("desktop health endpoint accepted a missing token")

        assert process.stdout is not None
        assert select.select([process.stdout], [], [], 0.1)[0] == []
    finally:
        if process.stdin:
            process.stdin.close()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        if process.stderr:
            process.stderr.close()
        if process.stdout:
            process.stdout.close()


def test_desktop_backend_exits_when_its_owner_pipe_closes(tmp_path):
    repo_root = Path(__file__).resolve().parents[1]
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(
        filter(None, (str(repo_root / "backend"), os.environ.get("PYTHONPATH")))
    )}
    process = subprocess.Popen(
        [sys.executable, "-m", "parello.cli.desktop", "--port", "0",
         "--state-root", str(tmp_path / "owner-pipe")],
        cwd=repo_root,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdin=subprocess.PIPE,
        text=True,
    )
    try:
        ready = _read_ready_line(process, timeout=20)
        assert ready["version"] == 1
        assert process.stdin is not None
        process.stdin.close()
        assert process.wait(timeout=5) == 0
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)
        if process.stderr:
            process.stderr.close()
        if process.stdout:
            process.stdout.close()


def test_selected_rewrite_preview_requires_the_desktop_launch_token(desktop_client):
    response = desktop_client.post(
        "/api/desktop/selected-rewrite/preview",
        json={"selected_text": "private-selection-sentinel-73c2"},
    )

    assert response.status_code == 401
    assert "private-selection-sentinel-73c2" not in response.text


def test_an_idle_connection_outlives_the_pages_reload(tmp_path):
    """Home asks every 5 s; a connection closed after 5 idle seconds would drop the request that arrives just then."""
    repo_root = Path(__file__).resolve().parents[1]
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(
        filter(None, (str(repo_root / "backend"), os.environ.get("PYTHONPATH")))
    )}
    with subprocess.Popen(
        [sys.executable, "-m", "parello.cli.desktop", "--port", "0", "--state-root", str(tmp_path / "idle")],
        cwd=repo_root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    ) as process:  # leaving the block closes its stdin, which ends the backend
        ready = _read_ready_line(process, timeout=20)
        connection = http.client.HTTPConnection("127.0.0.1", ready["port"], timeout=5)
        for pause in (0, 5.2):
            time.sleep(pause)
            connection.request("GET", "/api/desktop/health", headers={"Authorization": f"Bearer {ready['token']}"})
            assert json.load(connection.getresponse())["status"] == "ok"
            connection.auto_open = False  # the second request must use the same connection
        connection.close()
