#!/usr/bin/env python3
"""Try Parello on a short two-speaker German/English conversation.

Downloads six short clips (about 1 MB) from the public Perle-ai/ASR_Code_Switch
dataset (MIT) into ~/.cache/parello/demo/, joins them into one WAV, then runs
the same transcription and speaker-labelling code the app uses. Everything
else stays on this Mac. Run it with the setup venv's python.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
import warnings
import wave
from pathlib import Path

DATASET = "Perle-ai/ASR_Code_Switch"
SUBSET = "data/german_english"
SR = 16_000
GAP_S = 0.6
CLIPS_PER_GENDER = 3
MIN_CHARS, MAX_CHARS = 70, 140  # about 4 to 9 seconds of speech each
CACHE = Path.home() / ".cache" / "parello" / "demo"


def pick_clips(rows: list[dict], per_gender: int = CLIPS_PER_GENDER) -> list[dict]:
    """Same clips every time: most code-switched first, alternating FEMALE, MALE, FEMALE, ..."""
    pools = {}
    for gender in ("FEMALE", "MALE"):
        pool = [r for r in rows if r["gender"] == gender and MIN_CHARS <= len(r["transcript"]) <= MAX_CHARS]
        pools[gender] = sorted(pool, key=lambda r: (-r["ensemble_score"], r["file_name"]))[:per_gender]
    picked = []
    for pair in zip(pools["FEMALE"], pools["MALE"]):
        picked.extend(pair)
    return picked


def join(clips: list, gap_s: float = GAP_S):
    """Trimmed clips with gap_s of silence between them. Returns (samples, [(start_s, end_s)])."""
    import numpy as np

    gap = np.zeros(int(gap_s * SR), dtype=np.float32)
    parts, spans, t = [], [], 0.0
    for i, samples in enumerate(clips):
        if i:
            parts.append(gap)
            t += gap_s
        parts.append(samples)
        spans.append((t, t + len(samples) / SR))
        t += len(samples) / SR
    return np.concatenate(parts), spans


def build_audio() -> tuple[Path, list[dict]]:
    import numpy as np
    from huggingface_hub import hf_hub_download

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from eval_speakers import trim_silence
    from parello.core import audio

    print(f"Downloading 6 short public clips (~1 MB) from {DATASET} (MIT) to {CACHE} ...")
    meta = hf_hub_download(DATASET, f"{SUBSET}/metadata.jsonl", repo_type="dataset", cache_dir=CACHE / "hf")
    rows = [json.loads(line) for line in Path(meta).read_text().splitlines() if line.strip()]
    chosen = pick_clips(rows)
    clips = []
    for row in chosen:
        path = hf_hub_download(DATASET, f"{SUBSET}/{row['file_name']}", repo_type="dataset", cache_dir=CACHE / "hf")
        clips.append(trim_silence(audio.decode(Path(path))))
    samples, _ = join(clips)
    out = CACHE / "demo-conversation.wav"
    with wave.open(str(out), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(SR)
        wav.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    return out, chosen


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.parse_args()
    warnings.filterwarnings("ignore")
    CACHE.mkdir(parents=True, exist_ok=True)

    from parello.core import asr, audio, diarization, formats, models, pipeline
    from parello.core.env import default_env_files

    wav, _ = build_audio()
    duration = audio.probe_duration(wav) or 0.0
    print(f"Demo audio: {wav} ({formats.clock(duration)}).")
    print("It is constructed from a public dataset: six clips by different people, "
          "joined to read as a two-person German/English conversation.\n")

    out_dir = Path(tempfile.mkdtemp(prefix="demo-", dir=CACHE))
    if not asr.module_available("parakeet_mlx"):
        print("Speech recognition needs parakeet-mlx. Run scripts/setup.sh first.")
        return 1
    opts = pipeline.TranscribeOptions(formats=("json", "txt")).resolve()
    if not models.is_cached(opts.model):
        print(f"The speech model {opts.model} is not prepared. Run scripts/setup.sh first.")
        return 1
    samples = audio.decode(wav)
    print(f"Transcribing with {opts.backend} ({opts.model}) ...")
    started = time.monotonic()
    result = pipeline.run_transcription(wav, out_dir, opts, samples=samples)
    transcribe_s = time.monotonic() - started
    segments = result.payload["segments"]

    speakers_s = None
    utterances = segments
    note = None
    try:
        token = diarization.resolve_token(None, default_env_files())
    except RuntimeError:
        token = ""
        note = ("Speaker labels are off: no Hugging Face token found. Re-run scripts/setup.sh "
                "and paste one, or put HF_TOKEN=... in ~/.parello/.env.")
    if token and not models.is_cached(diarization.DEFAULT_MODEL):
        print(f"The speaker model {diarization.DEFAULT_MODEL} is not prepared.")
        print("  Accepting its terms and downloading it (about 31 MB) is a one-time step: run scripts/setup.sh.")
        token = ""
        note = "Speaker labels are off: the speaker model is not prepared yet."
    if token:
        print("Labelling speakers ...")
        started = time.monotonic()
        try:
            diar = pipeline.run_diarization(
                wav, out_dir, pipeline.DiarizeOptions(token=token, timestamps=True),
                transcript=result.payload, samples=samples)
            utterances = diar.utterances
        except Exception as exc:  # keep the transcript even if speakers fail
            note = f"Speaker labels failed ({type(exc).__name__}: {exc}). Showing the transcript only."
        speakers_s = time.monotonic() - started

    print("\n--- Transcript " + "-" * 50)
    for u in utterances:
        label = f"{u['speaker']}: " if "speaker" in u else ""
        print(f"[{formats.clock(u['start'])}] {label}{u['text'].strip()}")
    if note:
        print(f"\n{note}")

    print("\n--- Timings " + "-" * 53)
    print(f"Audio length   {duration:5.1f} s")
    print(f"Transcription  {transcribe_s:5.1f} s")
    if speakers_s is not None:
        print(f"Speakers       {speakers_s:5.1f} s")
    print(f"\nFiles: {out_dir}")
    print(f"To try it in the app, import this file: {wav}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
