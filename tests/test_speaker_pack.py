import hashlib
import io
import zipfile


def test_install_validates_archive_and_keeps_attribution(monkeypatch, tmp_path):
    from parello.core import speaker_pack

    files = {"config.yaml": b"config", "NOTICE.md": b"Attribution"}
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as bundle:
        for name, content in files.items():
            bundle.writestr(name, content)
    data = archive.getvalue()
    monkeypatch.setattr(speaker_pack, "FILES", {
        name: (len(content), hashlib.sha256(content).hexdigest()) for name, content in files.items()
    })
    monkeypatch.setattr(speaker_pack, "ARCHIVE_SIZE", len(data))
    monkeypatch.setattr(speaker_pack, "ARCHIVE_SHA256", hashlib.sha256(data).hexdigest())

    pack = speaker_pack.SpeakerPack(tmp_path / "pack")
    monkeypatch.setattr(speaker_pack, "_download_archive", lambda: b"corrupt")
    assert pack.start()["status"] in {"downloading", "failed"}
    pack.wait()
    assert pack.status()["status"] == "failed"
    assert speaker_pack.SpeakerPack(pack.directory).status()["status"] == "failed"
    assert not pack.directory.exists()

    monkeypatch.setattr(speaker_pack, "_download_archive", lambda: data)
    pack.start()
    pack.wait()
    assert pack.status()["status"] == "ready"
    assert (pack.directory / "NOTICE.md").read_bytes() == b"Attribution"
    assert speaker_pack.SpeakerPack(pack.directory).status()["status"] == "ready"

    (pack.directory / "config.yaml").write_bytes(b"damage")
    assert pack.status()["status"] == "failed"
    pack.start()
    pack.wait()
    assert pack.status()["status"] == "ready"
    assert (pack.directory / "config.yaml").read_bytes() == b"config"


def test_download_gives_up_on_standstill_not_after_a_fixed_time(monkeypatch):
    from parello.core import speaker_pack

    seen = []

    class Curl:
        def __init__(self, args, **_):
            seen.extend(args)
            self.stdout = io.BytesIO(b"pack")

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def wait(self):
            return 0

    monkeypatch.setattr(speaker_pack.subprocess, "Popen", Curl)

    assert speaker_pack._download_archive() == b"pack"
    assert seen[seen.index("--speed-time") + 1] == "60"
    assert int(seen[seen.index("--max-time") + 1]) >= 1800
