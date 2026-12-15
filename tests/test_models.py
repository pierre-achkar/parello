import os
import subprocess
import sys

import pytest

from parello.core import models


class TestDownloadTransport:
    """huggingface_hub's Xet transfer stalls partway through a large download
    on this setup -- reproducibly dead at ~128 MiB of parakeet's 2.5 GB, with
    the process alive and the byte count frozen. Plain HTTPS pulls the same
    file without pausing, so the package opts out by default."""

    def test_xet_is_disabled_by_default(self):
        assert os.environ.get("HF_HUB_DISABLE_XET") == "1"

    def test_it_is_set_before_huggingface_hub_reads_it(self):
        """The constant is captured at hub import time, so `import parello`
        has to win the race -- checked in a clean interpreter, since this one
        imported both long ago."""
        out = subprocess.run(
            [sys.executable, "-c",
             "import parello, huggingface_hub.constants as k; print(k.HF_HUB_DISABLE_XET)"],
            capture_output=True, text=True, timeout=120,
        )
        assert out.stdout.strip() == "True", out.stderr

    def test_an_explicit_choice_is_left_alone(self):
        """setdefault, not assignment: anyone who wants Xet can have it."""
        out = subprocess.run(
            [sys.executable, "-c",
             "import parello, os; print(os.environ['HF_HUB_DISABLE_XET'])"],
            capture_output=True, text=True, timeout=120,
            env={**os.environ, "HF_HUB_DISABLE_XET": "0"},
        )
        assert out.stdout.strip() == "0", out.stderr


class TestIsCached:
    def test_local_paths_need_no_download(self, tmp_path):
        assert models.is_cached(str(tmp_path)) is True

    def test_bare_aliases_are_unknowable_so_assumed_present(self):
        assert models.is_cached("large-v3-turbo") is True

    def test_missing_repo_is_not_cached(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        assert models.is_cached("org/never-downloaded") is False

    def test_repo_with_a_populated_snapshot_is_cached(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        snap = tmp_path / "models--org--thing" / "snapshots" / "abc"
        snap.mkdir(parents=True)
        (snap / "weights.bin").write_bytes(b"x")
        assert models.is_cached("org/thing") is True

    def test_an_empty_snapshot_does_not_count(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        (tmp_path / "models--org--thing" / "snapshots" / "abc").mkdir(parents=True)
        assert models.is_cached("org/thing") is False

    def test_a_download_still_in_flight_is_not_cached(self, tmp_path, monkeypatch):
        """The snapshot appears as soon as the first small file lands, so an
        interrupted 2.5 GB pull leaves a directory holding only config.json and
        used to read as fully cached -- which then hands the caller the short
        "already on disk" budget for a download that has barely started."""
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        repo = tmp_path / "models--org--thing"
        snap = repo / "snapshots" / "abc"
        snap.mkdir(parents=True)
        (snap / "config.json").write_text("{}")
        blobs = repo / "blobs"
        blobs.mkdir()
        (blobs / "deadbeef.incomplete").write_bytes(b"partial")

        assert models.is_cached("org/thing") is False
        assert models.download_note("org/thing") is not None

    def test_it_is_cached_once_the_incomplete_blob_is_gone(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        repo = tmp_path / "models--org--thing"
        snap = repo / "snapshots" / "abc"
        snap.mkdir(parents=True)
        (snap / "config.json").write_text("{}")
        blobs = repo / "blobs"
        blobs.mkdir()
        (blobs / "deadbeef").write_bytes(b"the whole thing")

        assert models.is_cached("org/thing") is True


class TestDownloadNote:
    def test_none_when_cached(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        assert models.download_note("large-v3-turbo") is None

    def test_mentions_the_size_when_known(self, tmp_path, monkeypatch):
        monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
        note = models.download_note("mlx-community/parakeet-tdt-0.6b-v3")
        assert "2.5 GB" in note and "once" in note


class TestResolveCachedPath:
    def test_resolves_a_local_model_only_when_required_files_exist(self, tmp_path):
        (tmp_path / "config.json").write_text("{}")
        (tmp_path / "model.safetensors").write_bytes(b"weights")

        assert models.resolve_cached_path(
            str(tmp_path), required_files=("config.json", "model.safetensors")
        ) == tmp_path.resolve()
        assert models.resolve_cached_path(
            str(tmp_path), required_files=("config.json", "missing.bin")
        ) is None

    def test_hub_resolution_is_explicitly_local_only(self, tmp_path, monkeypatch):
        snapshot = tmp_path / "snapshot"
        snapshot.mkdir()
        (snapshot / "config.json").write_text("{}")
        (snapshot / "weights.npz").write_bytes(b"weights")
        calls = []

        def snapshot_download(repo_id, *, cache_dir, local_files_only):
            calls.append((repo_id, cache_dir, local_files_only))
            return str(snapshot)

        import huggingface_hub
        monkeypatch.setattr(huggingface_hub, "snapshot_download", snapshot_download)

        assert models.resolve_cached_path(
            "org/model", required_files=("config.json", "weights.npz")
        ) == snapshot.resolve()
        assert calls == [("org/model", str(models.hub_cache_dir()), True)]

    def test_missing_hub_snapshot_returns_none_without_network_fallback(self, monkeypatch):
        import huggingface_hub

        def unavailable(repo_id, *, cache_dir, local_files_only):
            assert local_files_only is True
            raise OSError("not cached")

        monkeypatch.setattr(huggingface_hub, "snapshot_download", unavailable)

        assert models.resolve_cached_path("org/not-cached") is None
