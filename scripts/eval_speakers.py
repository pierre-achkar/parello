"""Measure speaker diarization and word-level speaker accuracy on the shipped path.

Datasets: AMI test meetings (public, human references) and constructed German/English
conversations built from the ServiceNow clips. Data is downloaded only with --download.
Audio stays in the data dir and is never committed; the JSON report goes to a git-ignored path.
"""

from __future__ import annotations

import argparse
import bisect
import json
import os
import platform
import random
import sys
import time
import urllib.request
import warnings
from datetime import date
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import benchmark_meetings as bm  # noqa: E402
import eval_codeswitch as ec  # noqa: E402

warnings.filterwarnings("ignore", message=r".*torchcodec.*")

SR = ec.SR
DATASETS = ("ami", "servicenow-convo")
AMI_SETUP = "https://raw.githubusercontent.com/pyannote/AMI-diarization-setup/main"
AMI_AUDIO = "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus/{id}/audio/{id}.Mix-Headset.wav"
GAP_RANGE_S = (0.2, 0.8)


# --- constructed conversations ------------------------------------------------

def trim_silence(samples, frame_s: float = 0.02, rel: float = 0.02, pad_s: float = 0.05):
    """Drop leading/trailing frames whose RMS is below `rel` of the loudest frame."""
    import numpy as np

    n = int(frame_s * SR)
    frames = len(samples) // n
    if not frames:
        return samples
    rms = np.sqrt((samples[: frames * n].reshape(frames, n) ** 2).mean(axis=1))
    loud = np.flatnonzero(rms > rel * rms.max())
    pad = int(pad_s * SR)
    return samples[max(0, loud[0] * n - pad): min(len(samples), (loud[-1] + 1) * n + pad)]


def build_conversations(clips: list[dict], n: int, target_s: float, seed: int) -> list[dict]:
    """n conversations (first n//2 rounded down are Finn+Mira, the rest add Johanna); no clip reused.

    Each clip needs "samples" (already trimmed) and "voice". Per-voice clip quotas are split evenly
    across the conversations that use the voice, so Johanna's clips spread over the 3-speaker ones.
    Returns dicts with "id", "samples", "turns" ([{start, end, speaker}]).
    """
    import numpy as np

    rng = random.Random(seed)
    pools: dict[str, list[dict]] = {}
    for c in clips:
        pools.setdefault(c["voice"], []).append(c)
    for pool in pools.values():
        rng.shuffle(pool)
    n_two = n // 2 if n > 1 else n
    kinds = [("M-Finn", "F-Mira")] * n_two + [("M-Finn", "F-Mira", "F-Johanna")] * (n - n_two)
    users = {v: sum(v in k for k in kinds) for v in pools}
    out = []
    for i, voices in enumerate(kinds):
        quota = {v: len(pools[v]) // users[v] for v in voices if v in pools}
        parts, turns, t, last = [], [], 0.0, None
        while t < target_s:
            left = {v: q for v, q in quota.items() if q > 0}
            if not left:
                break
            others = {v: q for v, q in left.items() if v != last}
            if last in left and (not others or rng.random() < 0.2):
                voice = last
            else:
                voice = rng.choices(list(others), weights=list(others.values()))[0]
            quota[voice] -= 1
            clip = pools[voice].pop()
            if parts:
                gap = rng.uniform(*GAP_RANGE_S)
                parts.append(np.zeros(int(gap * SR), dtype=np.float32))
                t += len(parts[-1]) / SR
            dur = len(clip["samples"]) / SR
            parts.append(clip["samples"])
            turns.append({"start": round(t, 3), "end": round(t + dur, 3), "speaker": voice, "clip": clip["id"]})
            t += dur
            last = voice
        out.append({"id": f"convo-{i + 1}-{len(voices)}spk", "samples": np.concatenate(parts), "turns": turns})
    return out


# --- scoring -------------------------------------------------------------------

def reference_speaker_at(turns: list[dict]):
    """Return f(t) -> the single reference speaker at t, None for silence, "" for overlapped speech."""
    events: dict[float, list] = {}
    for tr in turns:
        events.setdefault(tr["start"], []).append((1, tr["speaker"]))
        events.setdefault(tr["end"], []).append((-1, tr["speaker"]))
    points, states, active = [], [], {}
    for pt in sorted(events):
        for d, spk in events[pt]:
            active[spk] = active.get(spk, 0) + d
        points.append(pt)
        live = [s for s, c in active.items() if c > 0]
        states.append(None if not live else live[0] if len(live) == 1 else "")
    def at(t: float):
        i = bisect.bisect_right(points, t) - 1
        return states[i] if i >= 0 else None
    return at


def word_speaker_error(words: list[tuple[float, str]], ref_turns: list[dict]) -> dict:
    """words: (midpoint, hypothesis speaker). Optimal one-to-one hypothesis->reference speaker mapping."""
    import numpy as np
    from scipy.optimize import linear_sum_assignment

    at = reference_speaker_at(ref_turns)
    pairs, no_ref, overlap = [], 0, 0
    for mid, hyp in words:
        ref = at(mid)
        if ref is None:
            no_ref += 1
        elif ref == "":
            overlap += 1
        else:
            pairs.append((hyp, ref))
    hyps, refs = sorted({h for h, _ in pairs}), sorted({r for _, r in pairs})
    counts = np.zeros((len(hyps), len(refs)))
    for h, r in pairs:
        counts[hyps.index(h), refs.index(r)] += 1
    mapping = {}
    if pairs:
        rows, cols = linear_sum_assignment(-counts)
        mapping = {hyps[i]: refs[j] for i, j in zip(rows, cols)}
    errors = sum(1 for h, r in pairs if mapping.get(h) != r)
    return {"scored": len(pairs), "errors": errors, "skipped_no_reference": no_ref,
            "skipped_overlap": overlap, "mapping": mapping}


def hypothesis_words(segments: list[dict], utterances: list[dict]) -> list[tuple[float, str]]:
    """(midpoint, speaker of the merged utterance containing it) for every timestamped word."""
    starts = [u["start"] for u in utterances]
    out = []
    for seg in segments:
        for w in seg.get("words") or []:
            if w.get("start") is None or w.get("end") is None:
                continue
            mid = (w["start"] + w["end"]) / 2
            out.append((mid, utterances[max(0, bisect.bisect_right(starts, mid) - 1)]["speaker"]))
    return out


# --- data ----------------------------------------------------------------------

def _download(url: str, dest: Path) -> None:
    if dest.exists():
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    for attempt in range(4):  # the AMI mirror answers 503 now and then
        try:
            with urllib.request.urlopen(url, timeout=60) as r, part.open("wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            break
        except OSError:
            if attempt == 3:
                raise
            time.sleep(5 * (attempt + 1))
    part.rename(dest)


def _read_rows(path: Path) -> list[list[str]]:
    return [line.split() for line in path.read_text().splitlines() if line.strip()]


def load_ami(data_dir: Path, download: bool, meetings: list[str] | None) -> list[dict]:
    root = data_dir / "ami"
    if download:
        _download(f"{AMI_SETUP}/lists/test.meetings.txt", root / "test.meetings.txt")
    if not meetings:
        if not (root / "test.meetings.txt").exists():
            raise RuntimeError(f"ami data missing at {root}; pass --download to fetch it")
        meetings = (root / "test.meetings.txt").read_text().split()
    items = []
    for m in meetings:
        files = {
            root / f"{m}.wav": AMI_AUDIO.format(id=m),
            root / f"{m}.rttm": f"{AMI_SETUP}/only_words/rttms/test/{m}.rttm",
            root / f"{m}.uem": f"{AMI_SETUP}/uems/test/{m}.uem",
        }
        for path, url in files.items():
            if download:
                _download(url, path)
            elif not path.exists():
                raise RuntimeError(f"ami file missing: {path}; pass --download to fetch it")
        turns = [{"start": float(r[3]), "end": float(r[3]) + float(r[4]), "speaker": r[7]}
                 for r in _read_rows(root / f"{m}.rttm") if r[0] == "SPEAKER"]
        uem = _read_rows(root / f"{m}.uem")[0]
        items.append({"id": m, "path": root / f"{m}.wav", "turns": turns, "uem": (float(uem[2]), float(uem[3]))})
    return items


def load_convos(data_dir: Path, download: bool, n: int, seed: int, target_s: float) -> list[dict]:
    from parello.core import audio

    clips = ec.load_servicenow(data_dir, download)
    for c in clips:
        c["samples"] = trim_silence(audio.decode(c["path"]))
    return build_conversations(clips, n, target_s, seed)


# --- evaluation ----------------------------------------------------------------

def _annotation(turns: list[dict], uri: str):
    from pyannote.core import Annotation, Segment

    ann = Annotation(uri=uri)
    for t in turns:
        ann[Segment(t["start"], t["end"])] = t["speaker"]
    return ann


def diarize(pipeline, device: str, samples, uri: str):
    """The pipeline.run_diarization path: no speaker hints, one CPU retry. Returns (annotation, exclusive, device)."""
    from parello.core import diarization

    waveform = diarization.as_waveform(samples)
    try:
        return (*diarization.run(pipeline, waveform, uri), device)
    except (RuntimeError, NotImplementedError):
        if device == "cpu":
            raise
        import torch

        pipeline.to(torch.device("cpu"))
        return (*diarization.run(pipeline, waveform, uri), "cpu")


def evaluate(dataset: str, items: list[dict], pipeline, device: str) -> dict:
    from pyannote.core import Segment, Timeline
    from pyannote.metrics.diarization import DiarizationErrorRate

    from parello.core import asr, audio, diarization, merge
    from parello.core.pipeline import DiarizeOptions
    from parello.dictation import stt

    opts, d = SimpleNamespace(model=stt.PARAKEET_MODEL), DiarizeOptions()
    metric = DiarizationErrorRate(collar=0.0, skip_overlap=False)
    files, totals = [], dict.fromkeys(("scored", "errors", "skipped_no_reference", "skipped_overlap"), 0)
    for item in items:
        samples = item["samples"] if "samples" in item else audio.decode(item["path"])
        audio_s = len(samples) / SR
        ref = _annotation(item["turns"], item["id"])
        uem = Timeline([Segment(*item["uem"])]) if "uem" in item else Timeline([Segment(0, audio_s)])

        t0 = time.perf_counter()
        hyp, exclusive, device = diarize(pipeline, device, samples, item["id"])
        diar_s = time.perf_counter() - t0
        comp = metric(ref, hyp, uem=uem, detailed=True)

        t0 = time.perf_counter()
        segments, _ = asr.run_parakeet_at_pauses(samples, opts, None)
        asr_s = time.perf_counter() - t0
        turns = diarization.to_turns(exclusive if exclusive is not None else hyp)
        utts = merge.merge({"segments": segments, "language": None}, turns,
                           max_gap=d.max_gap, split_gap=d.split_gap, smoothing=d.smoothing)
        lo, hi = uem.extent().start, uem.extent().end
        words = [(m, s) for m, s in hypothesis_words(segments, utts) if lo <= m <= hi]
        ws = word_speaker_error(words, item["turns"])
        for k in totals:
            totals[k] += ws[k]
        total = comp["total"]
        files.append({
            "id": item["id"], "audio_s": round(audio_s, 1), "der": comp["diarization error rate"],
            "missed": comp["missed detection"] / total, "false_alarm": comp["false alarm"] / total,
            "confusion": comp["confusion"] / total,
            "speakers_detected": len(hyp.labels()), "speakers_reference": len(ref.labels()),
            "word_speaker_error": ws["errors"] / ws["scored"] if ws["scored"] else None,
            "words": {k: ws[k] for k in totals}, "speaker_mapping": ws["mapping"],
            "diarization_s": round(diar_s, 2), "asr_s": round(asr_s, 2),
        })
        print(f"{dataset} {item['id']}: DER {files[-1]['der']:.1%}, speakers "
              f"{files[-1]['speakers_detected']}/{files[-1]['speakers_reference']}, "
              f"diar {diar_s:.0f}s, asr {asr_s:.0f}s", file=sys.stderr)

    comps = metric[:]
    total = comps["total"]
    audio_s = sum(f["audio_s"] for f in files)
    return {
        "dataset": dataset, "files": files, "audio_s": round(audio_s, 1),
        "der": abs(metric), "missed": comps["missed detection"] / total,
        "false_alarm": comps["false alarm"] / total, "confusion": comps["confusion"] / total,
        "speaker_count_exact": sum(f["speakers_detected"] == f["speakers_reference"] for f in files),
        "speaker_count_mae": sum(abs(f["speakers_detected"] - f["speakers_reference"]) for f in files) / len(files),
        "word_speaker_error": totals["errors"] / totals["scored"] if totals["scored"] else None,
        "words": totals,
        "diarization_s": round(sum(f["diarization_s"] for f in files), 1),
        "asr_s": round(sum(f["asr_s"] for f in files), 1),
    }


def table(results: list[dict]) -> str:
    pct = lambda v: "-" if v is None else f"{v:.1%}"
    lines = ["| dataset | files | audio min | DER | miss | FA | conf | spk exact | spk MAE | word spk err | scored words "
             "| skipped (silence/overlap) | diar s | ASR s | diar s/audio-h | ASR s/audio-h |",
             "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in results:
        h = r["audio_s"] / 3600
        w = r["words"]
        lines.append(
            f"| {r['dataset']} | {len(r['files'])} | {r['audio_s'] / 60:.1f} | {pct(r['der'])} | {pct(r['missed'])} "
            f"| {pct(r['false_alarm'])} | {pct(r['confusion'])} | {r['speaker_count_exact']}/{len(r['files'])} "
            f"| {r['speaker_count_mae']:.2f} | {pct(r['word_speaker_error'])} | {w['scored']} "
            f"| {w['skipped_no_reference']}/{w['skipped_overlap']} | {r['diarization_s']} | {r['asr_s']} "
            f"| {r['diarization_s'] / h:.0f} | {r['asr_s'] / h:.0f} |")
    lines += ["", "| dataset | file | audio s | DER | miss | FA | conf | speakers det/ref | word spk err | diar s | ASR s |",
              "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in results:
        for f in r["files"]:
            lines.append(
                f"| {r['dataset']} | {f['id']} | {f['audio_s']} | {pct(f['der'])} | {pct(f['missed'])} "
                f"| {pct(f['false_alarm'])} | {pct(f['confusion'])} | {f['speakers_detected']}/{f['speakers_reference']} "
                f"| {pct(f['word_speaker_error'])} | {f['diarization_s']} | {f['asr_s']} |")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--download", action="store_true", help="fetch the public datasets (otherwise missing data is an error)")
    p.add_argument("--data-dir", type=Path, default=Path("~/.cache/parello/eval").expanduser())
    p.add_argument("--datasets", nargs="+", choices=DATASETS, default=list(DATASETS))
    p.add_argument("--ami-meetings", nargs="+", help="AMI test meeting ids (default: all 16)")
    p.add_argument("--conversations", type=int, default=4, help="constructed conversations to build")
    p.add_argument("--conversation-minutes", type=float, default=5.0)
    p.add_argument("--limit", type=int, help="evaluate only the first N files per dataset")
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--output", type=Path, default=Path(f"outputs/eval-speakers-{date.today().isoformat()}.json"))
    args = p.parse_args(argv)

    from parello.core import diarization
    from parello.core.env import default_env_files

    os.environ["HF_HUB_OFFLINE"] = "0" if args.download else "1"
    data = {}
    if "ami" in args.datasets:
        data["ami"] = load_ami(args.data_dir, args.download, args.ami_meetings)[: args.limit]
    if "servicenow-convo" in args.datasets:
        data["servicenow-convo"] = load_convos(
            args.data_dir, args.download, args.conversations, args.seed, args.conversation_minutes * 60)[: args.limit]
    os.environ["HF_HUB_OFFLINE"] = "1"  # models are never downloaded

    token = diarization.resolve_token(None, default_env_files())
    device = diarization.pick_device("auto")
    pipeline, model, device = diarization.load_pipeline(diarization.DEFAULT_MODEL, token, device)
    ec.make_strategies(["parakeet-pauses"])  # caches and warms the Parakeet model before timing

    results = [evaluate(ds, items, pipeline, device) for ds, items in data.items()]

    from parello.dictation import stt
    report = {
        "date": date.today().isoformat(),
        "revision": bm._harness_revision(),
        "hardware": {"machine": platform.machine(), "cpu_brand": bm._sysctl_value("machdep.cpu.brand_string"),
                     "memory_total_bytes": bm._sysctl_value("hw.memsize"), "python": platform.python_version()},
        "models": {"diarization": model, "parakeet": stt.PARAKEET_MODEL},
        "packages": {m: bm._runtime_version(m) for m in ("torch", "pyannote.audio", "pyannote.metrics", "parakeet_mlx")},
        "args": {"limit": args.limit, "seed": args.seed, "conversations": args.conversations,
                 "conversation_minutes": args.conversation_minutes, "ami_meetings": args.ami_meetings},
        "results": results,
    }
    out = ec._unique_path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(table(results))
    print(f"\nwrote {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
