#!/usr/bin/env python3
"""Print what the update window shows for a version: the start of its release notes."""

from __future__ import annotations

import re
import sys
from pathlib import Path


def update_notes(release_notes: str, version: str) -> str:
    heading = re.search(rf"^## Parello {re.escape(version)}[ \t]*$", release_notes, re.MULTILINE)
    rest = release_notes[heading.end():] if heading else ""
    text = re.split(r"^(?:\*\*|## )", rest, maxsplit=1, flags=re.MULTILINE)[0].strip()
    if not text:
        raise SystemExit(f'docs/release-notes.md needs a short text right below "## Parello {version}". '
                         "The update window shows it.")
    return f"{text}\n\n[All changes](https://github.com/pierre-achkar/parello/releases/tag/v{version})"


if __name__ == "__main__":
    notes = Path(__file__).resolve().parents[1] / "docs" / "release-notes.md"
    print(update_notes(notes.read_text(encoding="utf-8"), sys.argv[1]))
