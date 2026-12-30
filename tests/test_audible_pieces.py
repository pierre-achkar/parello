"""Pieces with no speech-level audio are not sent to Parakeet, which invents text from them."""
import numpy as np

from parello.core.audio import SAMPLE_RATE, audible_pieces


def tone(seconds, rms):
    t = np.arange(int(seconds * SAMPLE_RATE)) / SAMPLE_RATE
    return np.sin(2 * np.pi * 220 * t) * rms * np.sqrt(2)


def test_skips_room_noise_and_keeps_quiet_speech():
    samples = np.concatenate([tone(5, 0.0009), tone(5, 0.0029), tone(5, 0.0005)])
    pieces = [(0, 5 * SAMPLE_RATE), (5 * SAMPLE_RATE, 10 * SAMPLE_RATE), (10 * SAMPLE_RATE, 15 * SAMPLE_RATE)]
    assert audible_pieces(samples, pieces) == [pieces[1]]


def test_one_loud_half_second_keeps_the_piece():
    samples = np.concatenate([tone(4, 0.0005), tone(0.5, 0.01), tone(4, 0.0005)])
    assert audible_pieces(samples, [(0, len(samples))]) == [(0, len(samples))]


def test_a_short_word_at_the_very_end_keeps_the_piece():
    talk, word = tone(4, 0.01), np.concatenate([tone(3.6, 0.0005), tone(0.2, 0.01), tone(0.18, 0.0005)])
    pieces = [(0, len(talk)), (len(talk), len(talk) + len(word))]
    assert audible_pieces(np.concatenate([talk, word]), pieces) == pieces


def test_an_entirely_quiet_talk_is_still_transcribed():
    samples = np.concatenate([tone(3, 0.001), tone(2, 0.0002)] * 2)
    pieces = [(0, 5 * SAMPLE_RATE), (5 * SAMPLE_RATE, 10 * SAMPLE_RATE)]
    assert audible_pieces(samples, pieces) == pieces


def test_a_room_in_which_nobody_speaks_has_nothing_to_transcribe():
    room = np.random.default_rng(0).normal(0, 0.0005, 10 * SAMPLE_RATE)
    room[4 * SAMPLE_RATE:][:480] += tone(0.03, 0.005)  # a key is pressed
    pieces = [(0, 5 * SAMPLE_RATE), (5 * SAMPLE_RATE, 10 * SAMPLE_RATE)]
    assert audible_pieces(room, pieces) == []


def test_no_speech_writes_an_empty_transcript_instead_of_raising(tmp_path, monkeypatch):
    from parello.core import asr, audio, models, pipeline

    monkeypatch.setattr(models, "resolve_inference_model", lambda *_: None)
    monkeypatch.setattr(audio, "probe_duration", lambda _: 3.0)
    monkeypatch.setattr(audio, "decode", lambda _: [0.0] * 16000)
    monkeypatch.setattr(asr, "run_parakeet_at_pauses", lambda *_: ([], "en"))
    result = pipeline.run_transcription(
        tmp_path / "quiet.wav", tmp_path, pipeline.TranscribeOptions(language="en"))
    assert result.payload["no_speech"] is True and result.payload["segments"] == []
    assert (tmp_path / "quiet.json").is_file()


def test_worker_reports_no_speech_and_skips_speaker_labels(tmp_path, monkeypatch):
    from queue import SimpleQueue

    from parello.core import audio, catalog, models, pipeline
    from parello.jobs import worker

    source = tmp_path / "quiet.wav"
    source.write_bytes(b"x")
    monkeypatch.setattr(models, "is_cached", lambda _: True)
    monkeypatch.setattr(audio, "decode", lambda _: [0.0] * 16000)

    def transcribe(_p, output, _o, samples=None):
        payload = {"language": "en", "segments": [], "no_speech": True}
        return pipeline.TranscribeResult(payload, [], None, 1.0, 0.1)

    def boom(*_a, **_k):
        raise AssertionError("diarization must not run")

    monkeypatch.setattr(pipeline, "run_transcription", transcribe)
    monkeypatch.setattr(pipeline, "run_diarization", boom)
    result = worker._do_work({"source": str(source), "out_dir": str(tmp_path / "out"), "mode": "both",
                              "language": "en", "origin": "upload"}, SimpleQueue())
    assert result["no_speech"] is True and result["speakers"] == []
    assert result["speaker_labels_failed"] is False
