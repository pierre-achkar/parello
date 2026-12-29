from __future__ import annotations

import plistlib
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from macos_app_bundle import validate_bundle  # noqa: E402


@pytest.fixture
def app_bundle(tmp_path: Path) -> Path:
    bundle = tmp_path / "Parello.app"
    contents = bundle / "Contents"
    executable = contents / "MacOS" / "ParelloDesktop"
    resources = contents / "Resources"
    (executable.parent).mkdir(parents=True)
    (resources / "frontend" / "assets").mkdir(parents=True)
    executable.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    executable.chmod(0o755)
    (resources / "README.md").write_text("Developer release setup", encoding="utf-8")
    (resources / "THIRD_PARTY_NOTICES.md").write_text("Third-party notices", encoding="utf-8")
    (resources / "AppIcon.icns").write_bytes(b"synthetic app icon")
    (resources / "frontend" / "index.html").write_text("<html><head><title>Parello</title></head><body><main>Parello</main></body></html>", encoding="utf-8")
    (resources / "frontend" / "favicon.svg").write_text("<svg/>", encoding="utf-8")
    (resources / "frontend" / "parrot-side.svg").write_text("<svg/>", encoding="utf-8")
    (resources / "frontend" / "assets" / "app.js").write_text("void 0;", encoding="utf-8")
    (resources / "frontend" / "assets" / "app.css").write_text("body { color: black; }", encoding="utf-8")
    for name in ("__init__.py", "cli/desktop.py", "api/routes/live.py", "core/audio.py"):
        source = resources / "backend/parello" / name
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text("# fixture backend source\n")
    (resources / ".parello-generated-app").touch()
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump(
            {
                "CFBundleExecutable": "ParelloDesktop",
                "CFBundleName": "Parello",
                "CFBundleDisplayName": "Parello",
                "CFBundleIdentifier": "app.parello.desktop",
                "CFBundleIconFile": "AppIcon",
                "LSMinimumSystemVersion": "14.0",
                "NSMicrophoneUsageDescription": "Parello records local dictation.",
            },
            stream,
        )
    return bundle


def test_the_microphone_question_names_both_uses() -> None:
    plist = SCRIPTS.parent / "desktop/ParelloApp/Resources/Info.plist"
    question = plistlib.loads(plist.read_bytes())["NSMicrophoneUsageDescription"]
    assert "dictation" in question and "recording meetings" in question and "stays on this Mac" in question


def test_accepts_complete_developer_bundle(app_bundle: Path) -> None:
    assert validate_bundle(app_bundle) == []


def test_reports_missing_frontend_assets(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/frontend/index.html").unlink()

    errors = validate_bundle(app_bundle)

    assert any("frontend index" in error.lower() for error in errors)


def test_rejects_bundle_without_parello_frontend_identity(app_bundle: Path) -> None:
    index = app_bundle / "Contents/Resources/frontend/index.html"
    index.write_text("<html><head><title>OldName</title></head></html>", encoding="utf-8")

    errors = validate_bundle(app_bundle)

    assert any("frontend page title" in error.lower() for error in errors)


def test_reports_missing_browser_icon(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/frontend/favicon.svg").unlink()

    errors = validate_bundle(app_bundle)

    assert any("favicon.svg" in error.lower() for error in errors)


def test_reports_missing_small_workspace_mark(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/frontend/parrot-side.svg").unlink()

    errors = validate_bundle(app_bundle)

    assert any("parrot-side.svg" in error.lower() for error in errors)


def test_reports_missing_third_party_notices(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/THIRD_PARTY_NOTICES.md").unlink()

    errors = validate_bundle(app_bundle)

    assert any("third-party notice" in error.lower() for error in errors)


def test_rejects_bundle_with_old_visible_name(app_bundle: Path) -> None:
    plist_path = app_bundle / "Contents/Info.plist"
    data = plistlib.loads(plist_path.read_bytes())
    data["CFBundleDisplayName"] = "OldName"
    data["CFBundleName"] = "OldName"
    plist_path.write_bytes(plistlib.dumps(data))

    errors = validate_bundle(app_bundle)

    assert any("display name" in error.lower() for error in errors)
    assert any("cfbundlename" in error.lower() for error in errors)


def test_rejects_bundle_without_app_icon(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/AppIcon.icns").unlink()

    errors = validate_bundle(app_bundle)

    assert any("app icon" in error.lower() for error in errors)


def test_rejects_unexpected_bundle_identifier(app_bundle: Path) -> None:
    plist_path = app_bundle / "Contents/Info.plist"
    data = plistlib.loads(plist_path.read_bytes())
    data["CFBundleIdentifier"] = "com.example.parello"
    plist_path.write_bytes(plistlib.dumps(data))

    errors = validate_bundle(app_bundle)

    assert any("bundle identifier" in error.lower() for error in errors)


def test_rejects_bundle_without_matching_backend(app_bundle: Path) -> None:
    (app_bundle / "Contents/Resources/backend/parello/api/routes/live.py").unlink()
    assert any("bundled backend" in error for error in validate_bundle(app_bundle))
