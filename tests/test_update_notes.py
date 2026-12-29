from __future__ import annotations

import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

from update_notes import update_notes  # noqa: E402

NOTES = """# Release notes

## Parello 0.2.0

- **Pause** a recording.

Your recordings stay.

**New**

- Details

## Parello 0.1.2

- Old

## Parello 0.1.1

- Older
"""


def test_the_update_window_shows_the_start_of_the_versions_notes_and_a_link_to_the_rest() -> None:
    assert update_notes(NOTES, "0.2.0") == (
        "- **Pause** a recording.\n\nYour recordings stay.\n\n"
        "[All changes](https://github.com/pierre-achkar/parello/releases/tag/v0.2.0)")
    assert update_notes(NOTES, "0.1.2").startswith("- Old\n\n[All changes]")


@pytest.mark.parametrize("notes", [NOTES.replace("0.2.0", "0.2.0-beta"), "## Parello 0.2.0\n\n**New**\n\n- Details\n", ""])
def test_a_version_without_a_short_text_stops_the_release(notes: str) -> None:
    with pytest.raises(SystemExit, match="0.2.0"):
        update_notes(notes, "0.2.0")
