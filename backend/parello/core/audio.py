"""Audio decoding and input discovery.

Everything goes through the ffmpeg binary rather than torchaudio/torchcodec:
one less fragile dependency, and it accepts any format ffmpeg can open. This
module is deliberately free of torch and numpy-model imports so it stays cheap.
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
from pathlib import Path
from typing import Optional

log = logging.getLogger(__name__)

SAMPLE_RATE = 16_000

# Below this, the models have nothing to work with: ASR hallucinates on
# near-empty input, and pyannote cannot embed a speaker at all.
MIN_SECONDS = 0.2

# ffprobe is only consulted for an estimate, so it is never worth a long wait.
PROBE_TIMEOUT = 30.0

# GUI-launched macOS apps inherit a restricted PATH that often omits Homebrew.
# Search standard package-manager locations as a fallback while preferring PATH.
_SYSTEM_BINARY_DIRS = (
    Path("/opt/homebrew/bin"),  # Homebrew on Apple Silicon
    Path("/usr/local/bin"),     # Homebrew on Intel / custom installs
    Path("/opt/local/bin"),     # MacPorts
)

AUDIO_EXTS = {
    ".wav", ".mp3", ".m4a", ".mp4", ".flac", ".ogg", ".opus",
    ".aac", ".wma", ".webm", ".mkv", ".mov", ".aiff", ".caf",
}


def _find_binary(name: str) -> Optional[str]:
    exe = shutil.which(name)
    if exe:
        return exe
    for directory in _SYSTEM_BINARY_DIRS:
        candidate = directory / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


_TOOLS_MISSING = "Parello’s audio tools are missing. Reinstall Parello."


# The page puts the file's name in front, so these do not repeat it.
_UNREADABLE = "This file could not be read. Try playing it, or export it again as WAV or AAC."


def require_ffmpeg() -> str:
    exe = _find_binary("ffmpeg")
    if not exe:
        log.warning("ffmpeg was not found.")
        raise RuntimeError(_TOOLS_MISSING)
    return exe


def require_ffprobe() -> str:
    exe = _find_binary("ffprobe")
    if not exe:
        log.warning("ffprobe was not found.")
        raise RuntimeError(_TOOLS_MISSING)
    return exe


def probe_duration(path: Path) -> Optional[float]:
    """Duration in seconds, or None when ffprobe is unavailable or unsure.

    A malformed file can make ffprobe scan the whole stream, so this is bounded:
    the duration is only ever used for a progress estimate and a sanity check,
    and neither is worth blocking an upload on.
    """
    exe = _find_binary("ffprobe")
    if not exe:
        return None
    try:
        proc = subprocess.run(
            [exe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=PROBE_TIMEOUT,
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        log.debug("ffprobe could not read %s: %s", path.name, exc)
        return None
    try:
        seconds = float(proc.stdout.strip())
    except ValueError:
        return None
    # ffprobe reports "N/A" as nan for streams it cannot measure.
    return seconds if seconds > 0 and seconds == seconds else None


def decode(path: Path, sample_rate: int = SAMPLE_RATE):
    """Decode any ffmpeg-readable file to a mono float32 numpy array in [-1, 1].

    The returned array is freshly allocated and writable, so callers may hand it
    straight to torch without copying it again.
    """
    import numpy as np

    cmd = [
        require_ffmpeg(), "-nostdin", "-threads", "0", "-loglevel", "error",
        "-i", str(path),
        # Drop video, subtitle and data streams explicitly: a .mp4 or .mkv
        # carries them, and only the audio is wanted here.
        "-vn", "-sn", "-dn",
        "-f", "s16le", "-ac", "1", "-acodec", "pcm_s16le", "-ar", str(sample_rate), "-",
    ]
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError as exc:
        log.warning("Could not run ffmpeg to decode %s: %s", path.name, exc)
        raise RuntimeError(_UNREADABLE) from exc
    if proc.returncode != 0:
        detail = proc.stderr.decode(errors="replace").strip().splitlines()
        log.warning("ffmpeg failed to decode %s: %s", path.name, detail[-1] if detail else "no error output")
        raise RuntimeError(_UNREADABLE)

    raw = proc.stdout
    # A truncated final frame would make frombuffer raise on the element size;
    # dropping the stray byte is what every player does with a clipped file.
    if len(raw) % 2:
        log.warning("%s decoded to an odd number of bytes; dropping the trailing byte.", path.name)
        raw = raw[:-1]

    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if samples.size == 0:
        log.warning("%s decoded to zero samples.", path.name)
        raise RuntimeError("This file contains no audio.")
    if samples.size < sample_rate * MIN_SECONDS:
        raise RuntimeError(
            f"{path.name} is only {samples.size / sample_rate:.2f}s long. "
            f"At least {MIN_SECONDS:g}s of audio is needed."
        )
    return samples


def split_at_pauses(
    samples,
    *,
    sample_rate: int = SAMPLE_RATE,
    frame_s: float = 0.05,
    min_pause_s: float = 0.35,
    min_piece_s: float = 3.0,
    max_piece_s: float = 20.0,
) -> list[tuple[int, int]]:
    """Sample ranges that cut speech in the middle of pauses, never inside a word.

    Used for Parakeet's final meeting transcript: a window that starts in one language
    and switches to another tends to drop the second language, so pieces follow the
    speaker's own pauses. Pieces are at least `min_piece_s` long unless the audio
    is shorter, and a piece longer than `max_piece_s` is split at its quietest frame.
    The pause threshold is relative to the recording's own quiet floor and speech level.
    """
    import numpy as np

    total = len(samples)
    frame = max(1, int(frame_s * sample_rate))
    count = total // frame
    if count < 2:
        return [(0, total)] if total else []
    frames = np.asarray(samples[:count * frame], dtype=np.float64).reshape(count, frame)
    energy = np.sqrt((frames ** 2).mean(axis=1))
    # Quiet = below 3x the 20th-percentile level (measured best on test recordings).
    # In dense talk the 20th percentile is itself speech and nearly every frame would
    # count as a pause; then use 15% of the way from the quiet floor to the speech level.
    threshold = max(float(np.percentile(energy, 20)) * 3, 1e-4)
    quiet = energy < threshold
    if quiet.mean() > 0.8:
        floor, loud = float(np.percentile(energy, 5)), float(np.percentile(energy, 95))
        quiet = energy < max(floor + 0.15 * (loud - floor), 1e-4)

    cuts, run = [0], 0
    for index, is_quiet in enumerate(quiet):
        if is_quiet:
            run += 1
            continue
        if run * frame_s >= min_pause_s:  # a long enough pause just ended
            cut = (index - run // 2) * frame
            if cut - cuts[-1] >= min_piece_s * sample_rate:
                cuts.append(cut)
        run = 0
    cuts.append(total)

    pieces: list[tuple[int, int]] = []
    longest = int(max_piece_s * sample_rate)
    for start, end in zip(cuts, cuts[1:]):
        while end - start > longest:
            low = (start + longest // 2) // frame
            high = min((start + longest) // frame, count)
            cut = (low + int(np.argmin(energy[low:high]))) * frame
            pieces.append((start, cut))
            start = cut
        pieces.append((start, end))
    return pieces



# Below this, a piece's loudest half second is no meeting speech. Measured on MacBook-mic
# recordings: Parakeet invented lines ("En el partido.", "Yeah, yeah.") from pieces peaking at
# 0.0006-0.0009 and garbled distant speech from other rooms at 0.0007-0.002, while the quietest
# real meeting speech (a call played softly through the speakers) peaked at 0.0029.
SPEECH_FLOOR_RMS = 0.002


def is_audible(samples) -> bool:
    """Whether the loudest half second reaches SPEECH_FLOOR_RMS. The rest at the end counts as one too."""
    import numpy as np

    window = SAMPLE_RATE // 2
    power = np.pad(np.asarray(samples, dtype=np.float64) ** 2, (0, -len(samples) % window))
    return len(power) > 0 and float(np.sqrt(power.reshape(-1, window).mean(axis=1).max())) >= SPEECH_FLOOR_RMS


def _stands_out(samples) -> bool:
    """Whether some quarter of a second is more than twice as loud as the quiet parts.

    The middle one of its five 50 ms counts, so a key press does not. Measured on very quiet sound: at
    most 2 of 100 stretches of steady noise reach that, and at least 99 of 100 words and sentences.
    """
    import numpy as np

    frame = SAMPLE_RATE // 20
    count = max(1, len(samples) // frame)
    energy = np.sqrt((np.asarray(samples[:count * frame]).reshape(count, -1) ** 2).mean(axis=1))
    quarters = np.lib.stride_tricks.sliding_window_view(energy, min(5, count))
    return bool(np.median(quarters, axis=1).max() > 2 * np.percentile(energy, 20))


def audible_pieces(samples, pieces: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """The pieces that are audible. When none are, all of them if anything stands out, so very quiet
    talk is still transcribed, and none in a room where nobody speaks: the model invents words there."""
    heard = [(start, end) for start, end in pieces if is_audible(samples[start:end])]
    return heard or (pieces if _stands_out(samples) else [])
