import pytest

from parello.core import audio


class TestDecode:
    def test_require_ffmpeg_finds_standard_macos_install_when_not_on_path(self, monkeypatch, tmp_path):
        executable = tmp_path / "ffmpeg"
        executable.write_text("#!/bin/sh\nexit 0\n")
        executable.chmod(0o755)
        monkeypatch.setattr(audio.shutil, "which", lambda _name: None)
        monkeypatch.setattr(audio, "_SYSTEM_BINARY_DIRS", (tmp_path,))

        assert audio.require_ffmpeg() == str(executable)

    def test_require_ffmpeg_error_is_actionable_when_binary_is_missing(self, monkeypatch):
        monkeypatch.setattr(audio.shutil, "which", lambda _name: None)
        monkeypatch.setattr(audio, "_SYSTEM_BINARY_DIRS", ())

        with pytest.raises(RuntimeError, match="audio tools are missing. Reinstall Parello"):
            audio.require_ffmpeg()

    def test_decodes_to_normalised_mono_floats(self, tone_wav, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        samples = audio.decode(tone_wav)
        assert samples.ndim == 1
        assert len(samples) == pytest.approx(32_000, rel=0.01)   # 2 s at 16 kHz
        assert samples.dtype.name == "float32"
        assert -1.0 <= samples.min() and samples.max() <= 1.0

    def test_rejects_a_file_with_no_audio_stream(self, tmp_path, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        bad = tmp_path / "fake.wav"; bad.write_text("not audio")
        with pytest.raises(RuntimeError, match="^This file could not be read"):
            audio.decode(bad)

    def test_probe_duration(self, tone_wav, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        assert audio.probe_duration(tone_wav) == pytest.approx(2.0, abs=0.05)

    def test_decoded_samples_can_be_handed_to_torch_without_a_copy(self, tone_wav, has_ffmpeg):
        """`diarization.as_waveform` relies on this: a copy would duplicate the
        whole recording in memory for the length of the run."""
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        samples = audio.decode(tone_wav)
        assert samples.flags.writeable and samples.flags.c_contiguous

    def test_rejects_audio_too_short_to_model(self, tmp_path, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        import subprocess
        blip = tmp_path / "blip.wav"
        subprocess.run(
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.05",
             "-ar", "16000", "-ac", "1", str(blip)],
            check=True, capture_output=True,
        )
        with pytest.raises(RuntimeError, match="At least"):
            audio.decode(blip)

    def test_a_video_container_decodes_to_its_audio_track(self, tmp_path, has_ffmpeg):
        if not has_ffmpeg:
            pytest.skip("ffmpeg not installed")
        import subprocess
        clip = tmp_path / "clip.mp4"
        subprocess.run(
            ["ffmpeg", "-v", "error",
             "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1",
             "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
             "-shortest", str(clip)],
            check=True, capture_output=True,
        )
        assert len(audio.decode(clip)) == pytest.approx(16_000, rel=0.05)

    def test_probe_duration_is_none_for_an_unreadable_file(self, tmp_path):
        junk = tmp_path / "junk.wav"; junk.write_text("not audio")
        assert audio.probe_duration(junk) is None
