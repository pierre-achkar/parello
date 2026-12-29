"""Speaker names: numbered as people appear in the text, and kept with the right person when a recording is transcribed again."""

import json
from queue import SimpleQueue

from parello.core import audio, diarization, formats, models, pipeline, relabel
from parello.jobs import worker

# Somebody coughs before the first word; then two people speak.
TURNS = [
    {"start": 1.0, "end": 1.4, "speaker": "SPEAKER_00"},
    {"start": 10.0, "end": 12.0, "speaker": "SPEAKER_01"},
    {"start": 13.0, "end": 15.0, "speaker": "SPEAKER_02"},
]
SEGMENTS = [
    {"start": 10.0, "end": 12.0, "text": "The archive opens on Tuesday."},
    {"start": 13.0, "end": 15.0, "text": "Then I will come on Wednesday."},
]


def every_five_seconds(*voices):
    """One line every five seconds, each spoken by the voice the model hears."""
    times = [{"start": 5.0 * i, "end": 5.0 * i + 5} for i in range(len(voices))]
    return ([{**time, "speaker": voice} for time, voice in zip(times, voices)],
            [{**time, "text": f"Line {i + 1}."} for i, time in enumerate(times)])


def transcribe(folder, monkeypatch, names, turns=TURNS, segments=SEGMENTS, earlier=None):
    """The names the recording keeps, and the ones in its text. Only the two models are replaced."""
    folder.mkdir()
    source = folder / "meeting.wav"
    source.write_bytes(b"disposable test audio")

    def run_transcription(_path, output, _options, samples=None):
        payload = {"language": "en", "segments": segments}
        path = formats.write_json(output / "meeting.json", payload)
        return pipeline.TranscribeResult(payload, [path], path, 15.0, 0.1)

    monkeypatch.setattr(pipeline, "run_transcription", run_transcription)
    monkeypatch.setattr(audio, "decode", lambda _: [0, 0])
    monkeypatch.setattr(models, "is_cached", lambda _: True)
    monkeypatch.setattr(diarization, "resolve_token", lambda *_args, **_kwargs: "test-token")
    monkeypatch.setattr(diarization, "as_waveform", lambda samples: samples)
    monkeypatch.setattr(diarization, "load_pipeline", lambda *_args, **_kwargs: (None, "speaker-model", "cpu"))
    monkeypatch.setattr(diarization, "run", lambda *_args, **_kwargs: ("turns", None))
    monkeypatch.setattr(diarization, "to_turns", lambda _: [dict(turn) for turn in turns])
    result = worker._do_work({
        "source": str(source), "out_dir": str(folder / "out"), "mode": "both",
        "language": "en", "origin": "upload", "speaker_names": names, "earlier_out_dir": earlier,
    }, SimpleQueue())
    assert result["speaker_labels_failed"] is False
    text = json.loads((folder / "out" / "meeting.diarized.json").read_text(encoding="utf-8"))
    return result["speakers"], [row["speaker"] for row in text["utterances"]]


def test_speakers_are_numbered_as_they_appear_in_the_text(tmp_path, monkeypatch):
    assert transcribe(tmp_path / "1", monkeypatch, []) == (["Speaker 1", "Speaker 2"], ["Speaker 1", "Speaker 2"])


def test_names_stay_with_the_right_person_when_a_recording_is_transcribed_again(tmp_path, monkeypatch):
    names = ["Tom", "Anna"]  # what a recording keeps after a rename: the order of the text
    for run in ("1", "2"):
        names, spoken = transcribe(tmp_path / run, monkeypatch, names)
        assert spoken == ["Tom", "Anna"]
        assert names == ["Tom", "Anna"]


def transcribed_again_after(correct, voices, tmp_path, monkeypatch):
    """The names in the text of the second run, when somebody corrected the first one."""
    heard = every_five_seconds(*voices)
    transcribe(tmp_path / "1", monkeypatch, [], *heard)
    first = tmp_path / "1" / "out"
    correct(first)
    names = relabel.current_speakers(first, "meeting")
    return transcribe(tmp_path / "2", monkeypatch, names, *heard, earlier=str(first))[1]


def test_names_stay_right_after_a_line_was_given_to_somebody_else(tmp_path, monkeypatch):
    def correct(first):
        relabel.apply(first, "meeting", {"Speaker 1": "Tom", "Speaker 2": "Anna"})
        relabel.reassign_line(first, "meeting", 0, "Anna")  # now the text begins with Anna

    assert transcribed_again_after(correct, "ABAB", tmp_path, monkeypatch) == ["Tom", "Anna", "Tom", "Anna"]


def test_voices_merged_into_one_person_stay_merged(tmp_path, monkeypatch):
    def correct(first):
        relabel.apply(first, "meeting", {"Speaker 1": "Tom", "Speaker 2": "Tom"})

    assert transcribed_again_after(correct, "ABCA", tmp_path, monkeypatch) == ["Tom", "Tom", "Speaker 3", "Tom"]


def test_a_voice_stays_with_the_person_who_got_all_its_lines(tmp_path, monkeypatch):
    def correct(first):
        relabel.apply(first, "meeting", {"Speaker 1": "Tom", "Speaker 2": "Anna"})
        relabel.reassign_line(first, "meeting", 3, "Anna")  # the only line of the third voice

    assert transcribed_again_after(correct, "ABAC", tmp_path, monkeypatch) == ["Tom", "Anna", "Tom", "Anna"]


def test_a_new_voice_never_gets_a_number_that_is_taken():
    assert diarization.label_speakers([{"speaker": "A"}, {"speaker": "B"}], ["Speaker 2"]) == {
        "A": "Speaker 2", "B": "Speaker 3"}
