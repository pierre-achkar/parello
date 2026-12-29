"""SQLite history for native dictations, separate from uploaded-file jobs."""

from __future__ import annotations

import base64
from contextlib import closing
import json
import math
import os
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

# Keep this at 2: 0.1.2 does not start with a higher number. It ignores columns it does not know,
# so add new columns by name in _initialize without a new number.
SCHEMA_VERSION = 2
MAX_PAGE_SIZE = 100
MAX_QUERY_CHARS = 256
MAX_TEXT_CHARS = 256 * 1024
PASTE_STATUSES = frozenset({"verified", "dispatched", "skipped", "failed"})


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


class DictationHistory:
    """Atomic, idempotent local history with stable keyset pagination."""

    def __init__(self, path: Path, *, clock: Callable[[], datetime] = _utc_now) -> None:
        self.path = Path(path)
        self._clock = clock
        self._lock = threading.RLock()
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
            os.close(fd)
        except FileExistsError:
            os.chmod(self.path, 0o600)
        connection = sqlite3.connect(self.path, timeout=5.0, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.create_function("casefold", 1, lambda value: value.casefold() if value is not None else "")
        connection.execute("PRAGMA busy_timeout = 5000")
        return connection

    def _initialize(self) -> None:
        with self._lock, closing(self._connect()) as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            version = int(connection.execute("PRAGMA user_version").fetchone()[0])
            if version > 3:  # builds before 0.2.0 used 3, with the same columns
                raise RuntimeError("Dictation history was created by a newer Parello version.")
            if version == 0:
                connection.execute("BEGIN IMMEDIATE")
                try:
                    connection.execute(
                        """CREATE TABLE dictations (
                            id TEXT PRIMARY KEY,
                            session_id TEXT NOT NULL UNIQUE,
                            created_at TEXT NOT NULL,
                            raw_text TEXT NOT NULL,
                            final_text TEXT NOT NULL,
                            language TEXT,
                            backend TEXT,
                            model_id TEXT,
                            duration_s REAL NOT NULL,
                            timing_ms TEXT NOT NULL,
                            cleanup_status TEXT NOT NULL,
                            cleanup_model TEXT,
                            cleanup_warning TEXT,
                            cleanup_mode TEXT,
                            cleaned_text TEXT,
                            paste_status TEXT,
                            paste_reason TEXT,
                            paste_at TEXT
                        )"""
                    )
                    connection.execute(
                        "CREATE INDEX dictations_created_cursor ON dictations(created_at DESC, session_id DESC)"
                    )
                    connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                    connection.commit()
                except Exception:
                    connection.rollback()
                    raise
            else:
                present = {row["name"] for row in connection.execute("PRAGMA table_info(dictations)")}
                missing = [name for name in ("cleanup_mode", "cleaned_text") if name not in present]
                if missing or version != SCHEMA_VERSION:
                    connection.execute("BEGIN IMMEDIATE")
                    try:
                        for name in missing:
                            connection.execute(f"ALTER TABLE dictations ADD COLUMN {name} TEXT")
                        connection.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
                        connection.commit()
                    except Exception:
                        connection.rollback()
                        raise

    @staticmethod
    def _record(record: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(record, dict):
            raise ValueError("A dictation history record must be an object.")
        try:
            session_id = str(uuid.UUID(str(record["session_id"])))
        except (KeyError, ValueError, TypeError, AttributeError) as exc:
            raise ValueError("A dictation history record needs a valid session UUID.") from exc

        def text(key: str, *, required: bool = False, limit: int = 200) -> str | None:
            value = record.get(key)
            if value is None and not required:
                return None
            if not isinstance(value, str):
                raise ValueError(f"{key} must be text.")
            value = value.strip() if key in {"backend", "model_id", "language", "cleanup_model"} else value
            if len(value) > limit:
                raise ValueError(f"{key} is too long.")
            return value

        raw_text = text("raw_text", required=True, limit=MAX_TEXT_CHARS)
        final_text = text("final_text", required=True, limit=MAX_TEXT_CHARS)
        duration = record.get("duration_s")
        if (isinstance(duration, bool) or not isinstance(duration, (int, float))
                or not math.isfinite(duration) or duration < 0):
            raise ValueError("duration_s must be a non-negative number.")
        timing = record.get("timing_ms")
        if not isinstance(timing, dict) or any(
            not isinstance(key, str) or (value is not None and (
                isinstance(value, bool) or not isinstance(value, (int, float))
                or not math.isfinite(value) or value < 0
            ))
            for key, value in timing.items()
        ):
            raise ValueError("timing_ms must contain non-negative numeric timings.")
        cleanup_status = text("cleanup_status", required=True, limit=32)
        if cleanup_status not in {"completed", "skipped", "failed", "pending"}:
            raise ValueError("cleanup_status is not supported.")
        return {
            "session_id": session_id,
            "raw_text": raw_text,
            "final_text": final_text,
            "language": text("language", limit=64),
            "backend": text("backend", limit=100),
            "model_id": text("model_id", limit=200),
            "duration_s": float(duration),
            "timing_ms": {key: float(value) if value is not None else None for key, value in timing.items()},
            "cleanup_status": cleanup_status,
            "cleanup_model": text("cleanup_model", limit=200),
            "cleanup_warning": text("cleanup_warning", limit=2000),
            "cleanup_mode": record.get("cleanup_mode") if record.get("cleanup_mode") in {"minimal", "polished"} else None,
        }

    def add(self, record: dict[str, Any]) -> str:
        value = self._record(record)
        created_at = _iso(self._clock())
        proposed_id = str(uuid.uuid4())
        with self._lock, closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                connection.execute(
                    """INSERT INTO dictations (
                        id, session_id, created_at, raw_text, final_text, language, backend,
                        model_id, duration_s, timing_ms, cleanup_status, cleanup_model,
                        cleanup_warning, cleanup_mode
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(session_id) DO NOTHING""",
                    (proposed_id, value["session_id"], created_at, value["raw_text"],
                     value["final_text"], value["language"], value["backend"], value["model_id"],
                     value["duration_s"], json.dumps(value["timing_ms"], separators=(",", ":")),
                     value["cleanup_status"], value["cleanup_model"], value["cleanup_warning"],
                     value["cleanup_mode"]),
                )
                row = connection.execute(
                    "SELECT id FROM dictations WHERE session_id = ?", (value["session_id"],)
                ).fetchone()
                connection.commit()
            except Exception:
                connection.rollback()
                raise
        return str(row["id"])

    def get(self, record_id: str) -> dict[str, Any] | None:
        with self._lock, closing(self._connect()) as connection:
            row = connection.execute("SELECT * FROM dictations WHERE id = ?", (record_id,)).fetchone()
        return self._item(row) if row else None

    def list(self, query: str = "", before: str | None = None, limit: int = 25) -> dict[str, Any]:
        if not isinstance(query, str) or len(query) > MAX_QUERY_CHARS:
            raise ValueError("Search query is too long.")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_PAGE_SIZE:
            raise ValueError(f"limit must be between 1 and {MAX_PAGE_SIZE}.")

        clauses: list[str] = []
        parameters: list[Any] = []
        if query:
            pattern = "%" + query.casefold().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            clauses.append(
                "(casefold(raw_text) LIKE ? ESCAPE '\\' OR casefold(final_text) LIKE ? ESCAPE '\\')"
            )
            parameters.extend((pattern, pattern))
        if before is not None:
            created_at, session_id = self._decode_cursor(before)
            clauses.append("(created_at < ? OR (created_at = ? AND session_id < ?))")
            parameters.extend((created_at, created_at, session_id))
        where = " WHERE " + " AND ".join(clauses) if clauses else ""
        with self._lock, closing(self._connect()) as connection:
            rows = connection.execute(
                f"SELECT * FROM dictations{where} ORDER BY created_at DESC, session_id DESC LIMIT ?",
                (*parameters, limit + 1),
            ).fetchall()
            total = connection.execute("SELECT COUNT(*) FROM dictations").fetchone()[0]
        has_more = len(rows) > limit
        visible = rows[:limit]
        next_cursor = self._encode_cursor(visible[-1]) if has_more and visible else None
        return {"items": [self._item(row) for row in visible], "next_cursor": next_cursor, "total": total}

    def delete(self, record_id: str) -> bool:
        with self._lock, closing(self._connect()) as connection:
            cursor = connection.execute("DELETE FROM dictations WHERE id = ?", (record_id,))
        return cursor.rowcount == 1

    def update_cleanup(
        self,
        record_id: str,
        *,
        final_text: str,
        cleanup_status: str,
        cleanup_model: str | None,
        cleanup_warning: str | None,
        cleanup_ms: float,
    ) -> dict[str, Any] | None:
        """Update cleanup provenance while preserving raw text and paste outcome."""
        if not isinstance(final_text, str) or len(final_text) > MAX_TEXT_CHARS:
            raise ValueError("final_text must be text within the history size limit.")
        if cleanup_status not in {"completed", "skipped", "failed", "pending"}:
            raise ValueError("cleanup_status is not supported.")
        if cleanup_model is not None and (not isinstance(cleanup_model, str) or len(cleanup_model) > 200):
            raise ValueError("cleanup_model must be text of at most 200 characters.")
        if cleanup_warning is not None and (
            not isinstance(cleanup_warning, str) or len(cleanup_warning) > 2000
        ):
            raise ValueError("cleanup_warning must be text of at most 2000 characters.")
        if (isinstance(cleanup_ms, bool) or not isinstance(cleanup_ms, (int, float))
                or not math.isfinite(cleanup_ms) or cleanup_ms < 0):
            raise ValueError("cleanup_ms must be a non-negative number.")

        with self._lock, closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                row = connection.execute(
                    "SELECT timing_ms FROM dictations WHERE id = ?", (record_id,)
                ).fetchone()
                if row is None:
                    connection.commit()
                    return None
                timing = json.loads(row["timing_ms"])
                timing["cleanup"] = float(cleanup_ms)
                connection.execute(
                    """UPDATE dictations
                       SET final_text = ?, timing_ms = ?, cleanup_status = ?,
                           cleanup_model = ?, cleanup_warning = ?,
                           cleaned_text = CASE ? WHEN 'completed' THEN NULL ELSE cleaned_text END
                       WHERE id = ?""",
                    (final_text, json.dumps(timing, separators=(",", ":")), cleanup_status,
                     cleanup_model, cleanup_warning, cleanup_status, record_id),
                )
                updated = connection.execute(
                    "SELECT * FROM dictations WHERE id = ?", (record_id,)
                ).fetchone()
                connection.commit()
            except Exception:
                connection.rollback()
                raise
        return self._item(updated) if updated else None

    def use_original(self, record_id: str) -> dict[str, Any] | None:
        """Make the saved text the raw transcript again; history only, never what was inserted."""
        with self._lock, closing(self._connect()) as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                connection.execute(
                    """UPDATE dictations SET
                       cleaned_text = CASE cleanup_status WHEN 'completed' THEN final_text ELSE cleaned_text END,
                       final_text = raw_text, cleanup_status = 'skipped', cleanup_warning = NULL WHERE id = ?""",
                    (record_id,),
                )
                row = connection.execute("SELECT * FROM dictations WHERE id = ?", (record_id,)).fetchone()
                connection.commit()
            except Exception:
                connection.rollback()
                raise
        return self._item(row) if row else None

    def use_cleaned(self, record_id: str) -> dict[str, Any] | None:
        """Undo `use_original`. Unchanged when no cleaned text was set aside."""
        with self._lock, closing(self._connect()) as connection:
            connection.execute(
                """UPDATE dictations SET final_text = cleaned_text, cleanup_status = 'completed',
                   cleaned_text = NULL WHERE id = ? AND cleaned_text IS NOT NULL""",
                (record_id,),
            )
            connection.commit()
            row = connection.execute("SELECT * FROM dictations WHERE id = ?", (record_id,)).fetchone()
        return self._item(row) if row else None

    def acknowledge_paste(
        self, record_id: str, session_id: str, status: str, reason: str | None = None
    ) -> bool:
        try:
            normalized_session = str(uuid.UUID(session_id))
        except (ValueError, TypeError, AttributeError):
            return False
        if status not in PASTE_STATUSES or (reason is not None and (not isinstance(reason, str) or len(reason) > 64)):
            raise ValueError("Paste outcome is invalid.")
        with self._lock, self._connect() as connection:
            cursor = connection.execute(
                """UPDATE dictations SET paste_status = ?, paste_reason = ?, paste_at = ?
                   WHERE id = ? AND session_id = ? AND paste_status IS NULL""",
                (status, reason, _iso(self._clock()), record_id, normalized_session),
            )
        return cursor.rowcount == 1

    def _encode_cursor(self, row: sqlite3.Row) -> str:
        raw = json.dumps([row["created_at"], row["session_id"]], separators=(",", ":")).encode()
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    @staticmethod
    def _decode_cursor(cursor: str) -> tuple[str, str]:
        try:
            if not isinstance(cursor, str) or len(cursor) > 512:
                raise ValueError
            padded = cursor + "=" * (-len(cursor) % 4)
            created_at, session_id = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
            if not isinstance(created_at, str):
                raise ValueError
            session_id = str(uuid.UUID(session_id))
            datetime.fromisoformat(created_at.replace("Z", "+00:00"))
            return created_at, session_id
        except (ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError("before must be a valid dictation history cursor.") from exc

    @staticmethod
    def _item(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        item["timing_ms"] = json.loads(item.pop("timing_ms"))
        return item
