#!/usr/bin/env python3
"""Validate the layout and metadata of the local Parello macOS app bundle."""

from __future__ import annotations

import argparse
import plistlib
import sys
from pathlib import Path

EXPECTED_BUNDLE_ID = "app.parello.desktop"


def validate_bundle(bundle: Path) -> list[str]:
    errors: list[str] = []
    contents = bundle / "Contents"
    executable = contents / "MacOS" / "ParelloDesktop"
    resources = contents / "Resources"
    plist_path = contents / "Info.plist"
    frontend = resources / "frontend"
    app_icon = resources / "AppIcon.icns"

    if not bundle.is_dir():
        return [f"App bundle not found: {bundle}"]
    if not executable.is_file() or not executable.stat().st_mode & 0o111:
        errors.append("Missing executable app binary: Contents/MacOS/ParelloDesktop")
    if not (resources / ".parello-generated-app").is_file():
        errors.append("Missing generated-bundle marker in Contents/Resources")
    if not (resources / "README.md").is_file():
        errors.append("Missing developer setup guide: Contents/Resources/README.md")
    if not (resources / "THIRD_PARTY_NOTICES.md").is_file():
        errors.append("Missing third-party notices: Contents/Resources/THIRD_PARTY_NOTICES.md")
    if not app_icon.is_file() or app_icon.stat().st_size == 0:
        errors.append("Missing app icon: Contents/Resources/AppIcon.icns")
    frontend_index = frontend / "index.html"
    if not frontend_index.is_file():
        errors.append("Missing frontend index: Contents/Resources/frontend/index.html")
    else:
        try:
            frontend_html = frontend_index.read_text(encoding="utf-8")
        except (OSError, UnicodeError) as error:
            errors.append(f"Could not read frontend index: {error}")
        else:
            if "<title>Parello</title>" not in frontend_html:
                errors.append("Frontend page title must be Parello")
    for asset in ("favicon.svg", "parello-parrot.svg"):
        if not (frontend / asset).is_file():
            errors.append(f"Missing Parello frontend identity asset: Contents/Resources/frontend/{asset}")
    backend = resources / "backend" / "parello"
    for required in ("__init__.py", "cli/desktop.py", "api/routes/live.py", "core/audio.py"):
        if not (backend / required).is_file():
            errors.append(f"Missing bundled backend source: {required}")
    assets = frontend / "assets"
    if not assets.is_dir() or not any(assets.glob("*.js")) or not any(assets.glob("*.css")):
        errors.append("Missing compiled JavaScript or CSS frontend assets in Contents/Resources/frontend/assets")

    if not plist_path.is_file():
        errors.append("Missing app metadata: Contents/Info.plist")
    else:
        try:
            metadata = plistlib.loads(plist_path.read_bytes())
        except (OSError, plistlib.InvalidFileException, ValueError) as error:
            errors.append(f"Could not read Contents/Info.plist: {error}")
        else:
            if metadata.get("CFBundleExecutable") != "ParelloDesktop":
                errors.append("Info.plist CFBundleExecutable must be ParelloDesktop")
            if metadata.get("CFBundleName") != "Parello":
                errors.append("Info.plist CFBundleName must be Parello")
            if metadata.get("CFBundleDisplayName") != "Parello":
                errors.append("App display name in Info.plist must be Parello")
            if metadata.get("CFBundleIconFile") != "AppIcon":
                errors.append("Info.plist CFBundleIconFile must be AppIcon")
            if metadata.get("CFBundleIdentifier") != EXPECTED_BUNDLE_ID:
                errors.append(f"Info.plist bundle identifier must be {EXPECTED_BUNDLE_ID}")
            if metadata.get("LSMinimumSystemVersion") != "14.0":
                errors.append("Info.plist must require macOS 14.0 or newer")
            microphone_description = metadata.get("NSMicrophoneUsageDescription")
            if not isinstance(microphone_description, str) or not microphone_description.strip():
                errors.append("Info.plist is missing NSMicrophoneUsageDescription")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path, help="path to Parello.app")
    args = parser.parse_args()
    errors = validate_bundle(args.app.expanduser())
    if errors:
        for error in errors:
            print(f"error: {error}", file=sys.stderr)
        return 1
    print(f"Bundle layout and resources are valid: {args.app}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
