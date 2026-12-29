"""Speaker names: numbered as people appear in the text, and kept with the right person when a recording is transcribed again."""

import json
from queue import SimpleQueue

from parello.core import audio, diarization, formats, models, pipeline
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


def transcribe(folder, monkeypatch, names):
    """The names the recording keeps, and the ones in its text. Only the two models are replaced."""
    folder.mkdir()
    source = folder / "meeting.wav"
    source.write_bytes(b"disposable test audio")

    def run_transcription(_path, output, _options, samples=None):
        payload = {"language": "en", "segments": SEGMENTS}
        path = formats.write_json(output / "meeting.json", payload)
        return pipeline.TranscribeResult(payload, [path], path, 15.0, 0.1)

    monkeypatch.setattr(pipeline, "run_transcription", run_transcription)
    monkeypatch.setattr(audio, "decode", lambda _: [0, 0])
    monkeypatch.setattr(models, "is_cached", lambda _: True)
    monkeypatch.setattr(diarization, "resolve_token", lambda *_args, **_kwargs: "test-token")
    monkeypatch.setattr(diarization, "as_waveform", lambda samples: samples)
    monkeypatch.setattr(diarization, "load_pipeline", lambda *_args, **_kwargs: (None, "speaker-model", "cpu"))
    monkeypatch.setattr(diarization, "run", lambda *_args, **_kwargs: ("turns", None))
    monkeypatch.setattr(diarization, "to_turns", lambda _: [dict(turn) for turn in TURNS])
    result = worker._do_work({
        "source": str(source), "out_dir": str(folder / "out"), "mode": "both",
        "language": "en", "origin": "upload", "speaker_names": names,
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
