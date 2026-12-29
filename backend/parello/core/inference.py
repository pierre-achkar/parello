"""One per-user lock for work that loads or runs local inference models.

This coordinates Parello's participating processes. It cannot
reserve the GPU from unrelated applications or external Ollama clients.
"""

from __future__ import annotations

import errno
import fcntl
import os
import platform
import subprocess
import threading
from multiprocessing.reduction import DupFd
from pathlib import Path
from typing import Callable, Optional

OWNER_KINDS = frozenset({"brief", "dictation", "diarize", "file", "live", "transcribe", "model-removal", "model-load", "polish"})
_OWNER_METADATA_BYTES = 64
_BUSY_REASONS = {
    "live": "A recording is running.",
    **dict.fromkeys(("file", "transcribe", "diarize"), "Parello is transcribing a recording."),
    "dictation": "A dictation is running.",
    "brief": "Parello is writing a brief.",
    "polish": "Parello is polishing a transcript.",
    "model-load": "The local AI model is loading.",
}

# Each of these loads its own multi-GB model, so dictation's resident copy makes room first.
HEAVY_OWNERS = frozenset({"brief", "file", "live"})

_registry_lock = threading.Lock()
_thread_locks: dict[Path, threading.Lock] = {}


class BusyError(RuntimeError):
    """A different local task currently owns inference resources."""

    def __init__(self, owner: Optional[str] = None):
        self.owner = owner if owner in OWNER_KINDS else None
        reason = _BUSY_REASONS.get(self.owner, "Parello is busy with another task.")
        super().__init__(f"{reason} Try again when it is finished.")


def _detach_transferred_fd(handle) -> int:
    """Receive a descriptor only after the spawn process has inherited it."""
    return handle.detach()


class _DeferredDuplicateHandle:
    """A lock descriptor transfer created while multiprocessing serializes args.

    Creating ``multiprocessing.reduction.DupFd`` before ``Process.start`` uses
    the process-wide resource sharer. If the spawned worker dies before it
    detaches that handle, the sharer can keep the duplicated flock descriptor
    open until the entire backend exits. Deferring ``DupFd`` until pickling lets
    the spawn launcher own and close the transferred descriptor on every exit
    path.
    """

    def __init__(self, fd: int):
        self._fd: Optional[int] = fd

    def __reduce__(self):
        if self._fd is None:
            raise RuntimeError("Cannot transfer a closed inference handle.")
        return (_detach_transferred_fd, (DupFd(self._fd),))

    def close(self) -> None:
        # No descriptor is duplicated until __reduce__ runs in Process.start.
        self._fd = None


def default_lock_path() -> Path:
    """Return the lock shared by Parello's processes for this user."""
    if platform.system() == "Darwin":
        cache_root = Path.home() / "Library" / "Caches" / "Parello"
    else:
        cache_root = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "parello"
    return cache_root / "inference.lock"


def _thread_lock_for(path: Path) -> threading.Lock:
    with _registry_lock:
        return _thread_locks.setdefault(path, threading.Lock())


def _read_owner(fd: int) -> Optional[str]:
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        raw = os.read(fd, _OWNER_METADATA_BYTES).decode("ascii", errors="ignore").strip()
    except OSError:
        return None
    return raw if raw in OWNER_KINDS else None


def _read_owner_path(path: Path) -> Optional[str]:
    try:
        with path.open("rb") as stream:
            raw = stream.read(_OWNER_METADATA_BYTES).decode("ascii", errors="ignore").strip()
    except OSError:
        return None
    return raw if raw in OWNER_KINDS else None


def _hold_off_idle_sleep() -> Optional[subprocess.Popen]:
    """Keep the Mac awake while local inference runs.

    On battery a Mac sleeps about a minute after its screen locks and then wakes for
    seconds at a time, so a 40 s job took over ten minutes (measured 2026-12-13).
    `-w` ends caffeinate with this process, so a crash cannot keep the Mac awake.
    """
    if platform.system() != "Darwin":
        return None
    try:
        return subprocess.Popen(
            ["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError:
        return None


class Lease:
    """An idempotently releasable advisory lock held for one inference task."""

    def __init__(self, owner: str, fd: int, thread_lock: threading.Lock):
        self.owner = owner
        self._fd: Optional[int] = fd
        self._thread_lock = thread_lock
        self._state_lock = threading.Lock()
        self._awake = _hold_off_idle_sleep()

    def duplicate_handle(self) -> _DeferredDuplicateHandle:
        """Defer transferring a handle that keeps the lock alive in a worker."""
        with self._state_lock:
            if self._fd is None:
                raise RuntimeError("Cannot share a released inference lease.")
            return _DeferredDuplicateHandle(self._fd)

    def release(self) -> None:
        with self._state_lock:
            if self._fd is None:
                return
            fd, self._fd = self._fd, None

        if self._awake is not None:
            self._awake.terminate()
            self._awake.wait()
        try:
            os.ftruncate(fd, 0)
        finally:
            try:
                os.close(fd)
            finally:
                self._thread_lock.release()

    def __enter__(self) -> "Lease":
        return self

    def __exit__(self, exc_type, exc_value, traceback) -> None:
        self.release()


def close_duplicate_handle(handle: Optional[_DeferredDuplicateHandle]) -> None:
    """Cancel a not-yet-transferred handle when process startup fails."""
    if handle is None:
        return
    handle.close()


class InferenceCoordinator:
    """Coordinates inference in this process and across participating processes."""

    def __init__(self, lock_path: Optional[Path] = None):
        self.lock_path = Path(lock_path or default_lock_path()).expanduser().resolve()
        self._thread_lock = _thread_lock_for(self.lock_path)
        self.make_room: Optional[Callable[[], None]] = None

    def try_acquire(self, owner: str) -> Lease:
        """Acquire the per-user OS lock without waiting for another task."""
        if not isinstance(owner, str) or owner not in OWNER_KINDS:
            raise ValueError(f"owner kind must be one of {', '.join(sorted(OWNER_KINDS))}")

        if not self._thread_lock.acquire(blocking=False):
            raise BusyError(_read_owner_path(self.lock_path))

        fd: Optional[int] = None
        try:
            self.lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
                raise BusyError(_read_owner(fd)) from None

            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, owner.encode("ascii"))
            if owner in HEAVY_OWNERS and self.make_room is not None:
                self.make_room()
            return Lease(owner, fd, self._thread_lock)
        except BaseException:
            if fd is not None:
                try:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except OSError:
                    pass
                os.close(fd)
            self._thread_lock.release()
            raise
