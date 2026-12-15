"""Per-launch credentials and host/origin checks for the owned desktop app."""

from __future__ import annotations

from http.cookies import SimpleCookie
import secrets
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .. import __version__

DESKTOP_COOKIE = "parello_desktop"
DESKTOP_PROTOCOL_VERSION = 1


class DesktopAuthMiddleware:
    """Protect the complete native workspace with its launch-scoped token."""

    def __init__(self, app: ASGIApp, *, token: str, port: int) -> None:
        self.app = app
        self.token = token
        self.port = port
        self.expected_host = f"127.0.0.1:{port}"
        self.expected_http_origin = f"http://{self.expected_host}"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return

        headers = scope.get("headers", [])
        hosts = [value for name, value in headers if name.lower() == b"host"]
        if len(hosts) != 1 or hosts[0].decode("latin-1").lower() != self.expected_host:
            await self._reject(scope, send, 4403, 403, "desktop_host_not_allowed")
            return

        origins = [value for name, value in headers if name.lower() == b"origin"]
        if len(origins) > 1 or (origins and not self._origin_matches(origins[0], scope)):
            await self._reject(scope, send, 4403, 403, "desktop_origin_not_allowed")
            return

        method = scope.get("method", "GET").upper()
        needs_origin = scope["type"] == "websocket" or method not in {"GET", "HEAD", "OPTIONS"}
        if not origins and needs_origin and self._has_valid_cookie(headers):
            await self._reject(scope, send, 4403, 403, "desktop_origin_required")
            return

        if not self._has_valid_token(headers):
            await self._reject(scope, send, 4401, 401, "desktop_auth_required")
            return

        await self.app(scope, receive, send)

    def _has_valid_token(self, headers: list[tuple[bytes, bytes]]) -> bool:
        values: list[str] = []
        for name, value in headers:
            if name.lower() == b"authorization":
                authorization = value.decode("latin-1")
                scheme, separator, credential = authorization.partition(" ")
                if separator and scheme.lower() == "bearer":
                    values.append(credential)
        values.extend(self._cookie_tokens(headers))
        return any(secrets.compare_digest(value, self.token) for value in values)

    def _has_valid_cookie(self, headers: list[tuple[bytes, bytes]]) -> bool:
        return any(secrets.compare_digest(value, self.token) for value in self._cookie_tokens(headers))

    @staticmethod
    def _cookie_tokens(headers: list[tuple[bytes, bytes]]) -> list[str]:
        values: list[str] = []
        for name, value in headers:
            if name.lower() != b"cookie":
                continue
            jar = SimpleCookie()
            try:
                jar.load(value.decode("latin-1"))
                cookie = jar.get(DESKTOP_COOKIE)
                if cookie is not None:
                    values.append(cookie.value)
            except Exception:
                continue
        return values

    def _origin_matches(self, value: bytes, scope: Scope) -> bool:
        try:
            origin = urlsplit(value.decode("latin-1"))
            if (origin.scheme.lower() != "http" or origin.hostname is None
                    or origin.username is not None or origin.password is not None
                    or origin.path or origin.query or origin.fragment):
                return False
            return (
                origin.hostname.lower() == "127.0.0.1"
                and (origin.port or 80) == self.port
                and scope.get("scheme") in {"http", "ws"}
            )
        except (UnicodeError, ValueError):
            return False

    @staticmethod
    async def _reject(
        scope: Scope, send: Send, websocket_code: int, http_status: int, detail: str
    ) -> None:
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": websocket_code, "reason": detail})
            return
        response = JSONResponse({"detail": detail}, status_code=http_status)
        await response(scope, _empty_receive, send)


async def _empty_receive() -> dict[str, Any]:
    return {"type": "http.request", "body": b"", "more_body": False}


router = APIRouter(tags=["desktop"])


@router.get("/api/desktop/health")
def desktop_health() -> dict[str, Any]:
    """Versioned readiness probe used by the owning native process."""
    return {
        "status": "ok",
        "protocol_version": DESKTOP_PROTOCOL_VERSION,
        "workspace_api_version": 1,
        "version": __version__,
    }
