import json
import os

import pytest

from helpers import shown_in_finder
from parello.core import formats


class TestTime:
    def test_clock_omits_hours_when_short(self):
        assert formats.clock(0) == "0:00"
        assert formats.clock(67) == "1:07"
        assert formats.clock(3671) == "1:01:11"

    def test_clock_clamps_negatives(self):
        assert formats.clock(-5) == "0:00"

    def test_timestamp_uses_comma_for_srt_and_dot_for_vtt(self):
        assert formats.timestamp(3661.25) == "01:01:01,250"
        assert formats.timestamp(3661.25, comma=False) == "01:01:01.250"


class TestText:
    def test_join_words_fixes_punctuation_spacing(self):
        assert formats.join_words(["Hello", "world", ",", "she", "said", "."]) == "Hello world, she said."

    def test_join_words_tightens_brackets(self):
        assert formats.join_words(["(", "quietly", ")"]) == "(quietly)"

    def test_join_words_drops_empties(self):
        assert formats.join_words(["a", "", None or "", "b"]) == "a b"

    def test_has_content_requires_alphanumerics(self):
        assert formats.has_content("hi") is True
        assert formats.has_content("... --- ...") is False

    def test_clean_collapses_whitespace(self):
        assert formats.clean("  a\n\t b  ") == "a b"


class TestParagraphs:
    def test_breaks_on_a_long_pause(self):
        segs = [{"start": 0, "end": 1, "text": "one"}, {"start": 9, "end": 10, "text": "two"}]
        assert formats.paragraphs(segs, gap=2.0) == "one\n\ntwo"

    def test_keeps_close_segments_together(self):
        segs = [{"start": 0, "end": 1, "text": "one"}, {"start": 1.1, "end": 2, "text": "two"}]
        assert formats.paragraphs(segs, gap=2.0) == "one two"

    def test_breaks_on_length(self):
        segs = [{"start": i, "end": i + 0.5, "text": "word " * 40} for i in range(4)]
        assert formats.paragraphs(segs, gap=99, max_chars=100).count("\n\n") >= 1


class TestWriters:
    def test_write_is_atomic_and_leaves_no_temp(self, tmp_path):
        p = formats.write(tmp_path / "a.txt", "hi")
        assert p.read_text() == "hi"
        assert list(tmp_path.glob("*.tmp")) == []

    def test_write_creates_parent_directories(self, tmp_path):
        p = formats.write(tmp_path / "deep" / "nested" / "a.txt", "hi")
        assert p.is_file()

    def test_srt_numbers_cues_from_one_and_skips_empties(self, tmp_path):
        cues = [{"start": 0, "end": 1, "text": "a"},
                {"start": 1, "end": 2, "text": ""},
                {"start": 2, "end": 3, "text": "b"}]
        text = formats.write_srt(tmp_path / "x.srt", cues).read_text()
        assert text.startswith("1\n00:00:00,000 --> 00:00:01,000\na")
        assert "\n2\n" in text and "\n3\n" not in text

    def test_srt_can_prefix_speakers(self, tmp_path):
        cues = [{"start": 0, "end": 1, "text": "a", "speaker": "Anna"}]
        assert "Anna: a" in formats.write_srt(tmp_path / "x.srt", cues, speaker_prefix=True).read_text()

    def test_vtt_has_the_required_header(self, tmp_path):
        text = formats.write_vtt(tmp_path / "x.vtt", [{"start": 0, "end": 1, "text": "a"}]).read_text()
        assert text.startswith("WEBVTT\n\n") and "-->" in text

    def test_speaker_text_optionally_carries_timestamps(self, tmp_path):
        utts = [{"start": 65, "end": 70, "speaker": "Anna", "text": "hi"}]
        assert formats.write_speaker_text(tmp_path / "a.txt", utts).read_text() == "Anna: hi\n"
        assert formats.write_speaker_text(tmp_path / "b.txt", utts, True).read_text() == "[1:05] Anna: hi\n"

    def test_rttm_is_start_and_duration_not_start_and_end(self, tmp_path):
        turns = [{"start": 1.5, "end": 4.0, "speaker": "Anna"}]
        field = formats.write_rttm(tmp_path / "x.rttm", turns, "rec").read_text().split()
        assert field[3] == "1.500" and field[4] == "2.500"

    def test_rttm_keeps_its_columns_when_the_recording_has_spaces_in_its_name(self, tmp_path):
        turns = [{"start": 1.5, "end": 4.0, "speaker": "Anna"}]
        field = formats.write_rttm(tmp_path / "x.rttm", turns, "Recording 3 Dec 2026, 09.05").read_text().split()
        assert field[1] == "Recording_3_Dec_2026,_09.05" and field[3] == "1.500"

    def test_json_round_trips_unicode(self, tmp_path):
        p = formats.write_json(tmp_path / "x.json", {"t": "grüß dich"})
        assert json.loads(p.read_text(encoding="utf-8"))["t"] == "grüß dich"

    @pytest.mark.skipif(not hasattr(os, "chflags"), reason="only macOS can hide a file from Finder")
    def test_finder_shows_only_the_files_for_people(self, tmp_path):
        formats.write(tmp_path / "talk.txt", "Hello.")
        formats.write_vtt(tmp_path / "talk.vtt", [{"start": 0, "end": 1, "text": "Hello."}])
        formats.write_rttm(tmp_path / "talk.rttm", [], "talk")
        for payload in ({}, {"edited": True}):   # a file that is written again is a new file
            formats.write_json(tmp_path / "talk.json", payload)
            assert shown_in_finder(tmp_path) == ["talk.txt", "talk.vtt"]

    def test_long_unicode_subtitles_keep_absolute_time(self, tmp_path):
        cues = [{"start": 3661.25, "end": 3662.5, "speaker": "Jörg",
                 "text": "Nicht 13, sondern 30 Grüße."}]
        srt = formats.write_srt(tmp_path / "a.srt", cues, speaker_prefix=True).read_text(encoding="utf-8")
        vtt = formats.write_vtt(tmp_path / "a.vtt", cues).read_text(encoding="utf-8")

        assert "01:01:01,250 --> 01:01:02,500" in srt
        assert "Jörg: Nicht 13, sondern 30 Grüße." in srt
        assert "01:01:01.250 --> 01:01:02.500" in vtt
        assert "Nicht 13, sondern 30 Grüße." in vtt


class TestSpokenDigits:
    @staticmethod
    def seg(text):
        words = [{"start": i, "end": i + 0.5, "word": w, "score": 0.9 - i / 100}
                 for i, w in enumerate(text.split())]
        return {"text": text, "words": words}

    def test_german_run_merges_timing(self):
        out = formats.spoken_digits(self.seg("Ticket drei acht vier eins ist offen"))
        assert out["text"] == "Ticket 3841 ist offen"
        w = out["words"][1]
        assert (w["word"], w["start"], w["end"], w["score"]) == ("3841", 1, 4.5, 0.86)

    def test_english_mixed_case_and_trailing_period_kept(self):
        out = formats.spoken_digits(self.seg("Call Five five Zero."))
        assert out["text"] == "Call 550."
        assert out["words"][-1]["word"] == "550."

    def test_short_comma_and_ein_unchanged(self):
        for text in ("eins zwei", "zwei vier, neun", "ein ein ein", "Oh no oh"):
            seg = self.seg(text)
            assert formats.spoken_digits(seg) == seg

    def test_comma_ends_run_after_three(self):
        out = formats.spoken_digits(self.seg("eins zwei drei, vier"))
        assert out["text"] == "123, vier"

    def test_oh_needs_two_other_digits(self):
        assert formats.spoken_digits(self.seg("oh seven eight"))["text"] == "078"
        assert formats.spoken_digits(self.seg("oh oh seven"))["text"] == "oh oh seven"
