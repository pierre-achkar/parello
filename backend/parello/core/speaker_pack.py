"""Explicit installation of the pinned, attributed Community-1 release."""

import hashlib
import io
import logging
import shutil
import stat
import subprocess
import tempfile
import threading
import zipfile
from functools import lru_cache
from pathlib import Path

ARCHIVE_URL = (
    "https://github.com/pierre-achkar/parello-models/releases/download/"
    "community-1-3533c8c/community-1-3533c8c.zip"
)
ARCHIVE_SIZE = 32_824_469
ARCHIVE_SHA256 = "145ca81d5ff897b938195f34895fb9c855dc0b0b100c7386e496207b89f36a4c"
FILES = {
    "config.yaml": (444, "5ce2bfa9a938dc132cec1172592d65173cbb8f444ea1e4133f10f9391de155be"),
    "embedding/pytorch_model.bin": (26_646_242, "6f10ff60898a1d185fa22e1d11e0bfa8a92efec811f11bca48cb8cafebefd929"),
    "plda/plda.npz": (133_852, "9b77bcd840692710dd3496f62ecfeed8d8e5f002fd991b785079b244eab7d255"),
    "plda/xvec_transform.npz": (134_376, "325f1ce8e48f7e55e9c8aa47e05d2766b7c48c4b25b8de8dd751e7a4cc5fbe8f"),
    "segmentation/pytorch_model.bin": (5_906_507, "7ad24338d844fb95985486eb1a464e32d229f6d7a03c9abe60f978bacf3f816e"),
    "NOTICE.md": (1_733, "149527352b4ca2c7cff16f464abc04aad7a048229daec2652ebf30fd120a85ac"),
    "SHA256SUMS": (515, "66ba35d9893d92c1d258934f61c39ab93716e5fa9341dbc5dcd4215c492f6bd0"),
}
log = logging.getLogger(__name__)


@lru_cache(maxsize=32)
def _matches(path: Path, expected_digest: str, fingerprint: tuple) -> bool:
    # The fingerprint invalidates this result if a previously checked file changes.
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest() == expected_digest


def installed(directory: Path) -> bool:
    try:
        for name, (size, digest) in FILES.items():
            path = directory / name
            info = path.stat(follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_size != size:
                return False
            if not _matches(path, digest, (info.st_ino, info.st_mtime_ns, info.st_ctime_ns)):
                return False
        return True
    except OSError:
        return False


def _download_archive() -> bytes:
    # System curl gives up when nothing moves for a minute, not after a short fixed time: 33 MB take long
    # on a slow line, above all while the speech model downloads next to it.
    # Disable ~/.curlrc; this request is public and deliberately anonymous.
    args = [
        "/usr/bin/curl", "--disable", "--fail", "--silent", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--max-redirs", "3",
        "--connect-timeout", "15", "--speed-limit", "1000", "--speed-time", "60", "--max-time", "3600",
        "--max-filesize", str(ARCHIVE_SIZE), ARCHIVE_URL,
    ]
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        assert process.stdout is not None
        data = process.stdout.read(ARCHIVE_SIZE + 1)
        if len(data) > ARCHIVE_SIZE:
            process.kill()
            raise ValueError("Speaker pack exceeded its expected size.")
        if process.wait():
            raise OSError("The speaker pack could not be downloaded.")
        return data


class SpeakerPack:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self._request_marker = directory.parent / f".{directory.name}.requested"
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._failed = False

    def status(self) -> dict:
        with self._lock:
            return self._status()

    def start(self) -> dict:
        with self._lock:
            if self._status()["status"] in ("missing", "failed"):
                try:
                    self._request_marker.parent.mkdir(parents=True, exist_ok=True)
                    self._request_marker.touch()
                except OSError:
                    self._failed = True
                    return self._status()
                self._failed = False
                self._thread = threading.Thread(target=self._install, name="parello-speaker-pack", daemon=True)
                self._thread.start()
            return self._status()

    def wait(self, timeout: float = 2) -> None:
        with self._lock:
            thread = self._thread
        if thread:
            thread.join(timeout)

    def _status(self) -> dict:
        if self._thread is not None and self._thread.is_alive():
            return {"status": "downloading"}
        if installed(self.directory):
            return {"status": "ready"}
        return {"status": "failed" if self._failed or self._request_marker.is_file() else "missing"}

    def _install(self) -> None:
        try:
            data = _download_archive()
            if len(data) != ARCHIVE_SIZE or hashlib.sha256(data).hexdigest() != ARCHIVE_SHA256:
                raise ValueError("Speaker pack did not match the pinned release.")

            self.directory.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".speaker-pack-", dir=self.directory.parent) as temp:
                staged = Path(temp) / "model"
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    if len(archive.infolist()) != len(FILES) or set(archive.namelist()) != set(FILES):
                        raise ValueError("Unexpected speaker pack contents.")
                    for name, (size, _) in FILES.items():
                        if archive.getinfo(name).file_size != size:
                            raise ValueError("Unexpected size for a speaker pack file.")
                        target = staged / name
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(archive.read(name))
                if self.directory.exists():
                    # Only replace an incomplete copy after a fresh pack is verified.
                    shutil.rmtree(self.directory)
                staged.replace(self.directory)
        except Exception:
            log.warning("Could not install the Community-1 speaker pack.", exc_info=True)
            with self._lock:
                self._failed = True
