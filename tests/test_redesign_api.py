import pytest

from parello.api.stores.prefs import clean


@pytest.mark.parametrize("raw, saved", [
    ("  Mara   Lind ", "Mara Lind"), ("", ""), (None, ""), (7, ""), ("x" * 60, "x" * 30), ("Zoë\n", "Zoë"),
])
def test_display_name_is_one_short_line(raw, saved):
    assert clean({"display_name": raw})["display_name"] == saved
