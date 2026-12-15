import json

import pytest

from parello.core import relabel


@pytest.fixture
def out_dir(tmp_path):
    stem = "meeting"
    (tmp_path / f"{stem}.diarized.json").write_text(json.dumps({
        "utterances": [
            {"start": 0.0, "end": 2.0, "speaker": "Speaker 1", "text": "hello"},
            {"start": 2.5, "end": 4.0, "speaker": "Speaker 2", "text": "hi back"},
            {"start": 4.5, "end": 5.0, "speaker": "Speaker 1", "text": "bye"},
        ]}), encoding="utf-8")
    (tmp_path / f"{stem}.speakers.json").write_text(json.dumps({
        "audio": "/x/meeting.wav",
        "speakers": ["Speaker 1", "Speaker 2"],
        "turns": [{"start": 0.0, "end": 2.0, "speaker": "Speaker 1"},
                  {"start": 2.5, "end": 4.0, "speaker": "Speaker 2"}],
    }), encoding="utf-8")
    return tmp_path


class TestCurrentSpeakers:
    def test_lists_in_order_of_first_appearance(self, out_dir):
        assert relabel.current_speakers(out_dir, "meeting") == ["Speaker 1", "Speaker 2"]

    def test_empty_when_nothing_is_there(self, tmp_path):
        assert relabel.current_speakers(tmp_path, "nope") == []


class TestValidate:
    def test_drops_no_op_renames(self):
        assert relabel.validate({"A": "A", "B": "Ben"}, ["A", "B"]) == {"B": "Ben"}

    def test_rejects_unknown_speaker(self):
        with pytest.raises(ValueError, match="not a speaker"):
            relabel.validate({"Nobody": "X"}, ["A"])

    def test_rejects_empty_name(self):
        with pytest.raises(ValueError, match="empty"):
            relabel.validate({"A": "   "}, ["A"])

    def test_rejects_collision(self):
        with pytest.raises(ValueError, match="same name"):
            relabel.validate({"A": "Ben"}, ["A", "Ben"])

    def test_rejects_overlong_name(self):
        with pytest.raises(ValueError, match="too long"):
            relabel.validate({"A": "x" * 61}, ["A"])

    def test_collapses_line_breaks_rather_than_rejecting(self):
        # A newline must never reach the text outputs, where it would look
        # like a new utterance.
        assert relabel.validate({"A": "a\nb"}, ["A"]) == {"A": "a b"}

    def test_normalises_whitespace(self):
        assert relabel.validate({"A": "  Anna   Marie "}, ["A"]) == {"A": "Anna Marie"}


class TestApply:
    def test_rewrites_every_output(self, out_dir):
        relabel.apply(out_dir, "meeting", {"Speaker 1": "Anna", "Speaker 2": "Ben"})

        assert (out_dir / "meeting.diarized.txt").read_text().startswith("Anna: hello")
        assert "Ben: hi back" in (out_dir / "meeting.diarized.srt").read_text()

        diarized = json.loads((out_dir / "meeting.diarized.json").read_text())
        assert [u["speaker"] for u in diarized["utterances"]] == ["Anna", "Ben", "Anna"]

        speakers = json.loads((out_dir / "meeting.speakers.json").read_text())
        assert speakers["speakers"] == ["Anna", "Ben"]
        assert "Anna" in (out_dir / "meeting.rttm").read_text()

    def test_partial_rename_leaves_others_alone(self, out_dir):
        relabel.apply(out_dir, "meeting", {"Speaker 2": "Ben"})
        text = (out_dir / "meeting.diarized.txt").read_text()
        assert "Speaker 1: hello" in text and "Ben: hi back" in text

    def test_empty_mapping_is_a_no_op(self, out_dir):
        assert relabel.apply(out_dir, "meeting", {}) == []

    def test_renaming_twice_is_stable(self, out_dir):
        relabel.apply(out_dir, "meeting", {"Speaker 1": "Anna"})
        relabel.apply(out_dir, "meeting", {"Anna": "Anna Marie"})
        assert relabel.current_speakers(out_dir, "meeting") == ["Anna Marie", "Speaker 2"]

    def test_honours_the_timestamp_setting(self, out_dir):
        relabel.apply(out_dir, "meeting", {"Speaker 1": "Anna"}, timestamps=True)
        assert (out_dir / "meeting.diarized.txt").read_text().startswith("[0:00] Anna:")

    def test_rename_preserves_live_ids_and_does_not_touch_other_versions_or_source(self, tmp_path):
        source = tmp_path / "meeting.wav"
        source.write_bytes(b"disposable source audio")
        selected = tmp_path / "selected-version"
        prior = tmp_path / "prior-version"
        selected.mkdir()
        prior.mkdir()
        data = {
            "schema": "diarized/v1",
            "audio": str(source),
            "utterances": [{
                "start": 3661.25, "end": 3662.5, "speaker": "Speaker 1",
                "text": "Nicht 13, sondern 30 Grüße.", "live_segment_ids": ["live-segment-7"],
            }],
        }
        (selected / "meeting.diarized.json").write_text(json.dumps(data), encoding="utf-8")
        prior_json = prior / "meeting.diarized.json"
        prior_json.write_text(json.dumps({"utterances": [{"speaker": "Speaker 1", "text": "prior"}]}),
                              encoding="utf-8")
        prior_before = prior_json.read_bytes()
        source_before = source.read_bytes()

        relabel.apply(selected, "meeting", {"Speaker 1": "Jörg"}, timestamps=True)

        diarized = json.loads((selected / "meeting.diarized.json").read_text(encoding="utf-8"))
        utterance = diarized["utterances"][0]
        assert utterance["speaker"] == "Jörg"
        assert utterance["live_segment_ids"] == ["live-segment-7"]
        assert utterance["start"] == 3661.25 and utterance["end"] == 3662.5
        assert "01:01:01,250 --> 01:01:02,500" in (selected / "meeting.diarized.srt").read_text()
        assert "[1:01:01] Jörg: Nicht 13, sondern 30 Grüße." in (selected / "meeting.diarized.txt").read_text()
        assert prior_json.read_bytes() == prior_before
        assert source.read_bytes() == source_before


class TestDamagedFiles:
    """Renaming reads result files back off disk, where a killed run or a
    hand-edit can leave rows that are not the shape the pipeline wrote."""

    def test_malformed_rows_are_skipped_not_fatal(self, tmp_path):
        (tmp_path / "a.diarized.json").write_text(json.dumps({
            "utterances": [
                {"start": 0.0, "end": 1.0, "speaker": "Speaker 1", "text": "hi"},
                {"start": 1.0, "end": 2.0, "text": "no speaker"},
                "not a row",
                {"start": 2.0, "end": 3.0, "speaker": 7, "text": "wrong type"},
            ]}), encoding="utf-8")
        assert relabel.current_speakers(tmp_path, "a") == ["Speaker 1"]
        relabel.apply(tmp_path, "a", {"Speaker 1": "Anna"})
        assert "Anna: hi" in (tmp_path / "a.diarized.txt").read_text()

    def test_a_json_list_instead_of_an_object_is_ignored(self, tmp_path):
        (tmp_path / "a.diarized.json").write_text("[1, 2, 3]", encoding="utf-8")
        assert relabel.current_speakers(tmp_path, "a") == []
