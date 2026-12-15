"""Measure German/English code-switching accuracy of the final-transcript strategies.

Public datasets with human references: Perle-ai/ASR_Code_Switch (de-en) and
ServiceNow-AI/asr_codeswitched (en_de). Data is downloaded only with --download.
Audio and transcripts stay in the data dir and are never committed; the JSON
report goes to a git-ignored path.
"""

from __future__ import annotations

import argparse
import collections
import functools
import json
import os
import platform
import sys
import time
from datetime import date
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import benchmark_meetings as bm  # noqa: E402

SR = 16_000
GAP_S = 1.0
STRATEGIES = ("parakeet-pauses",)
DATASETS = ("perle", "servicenow")
SERVICENOW_FILE = "en_de/test-00000-of-00001.parquet"


def join_clips(clips: list[dict], max_s: float) -> tuple[list, str, int]:
    """Concatenate clips with GAP_S of silence between them; stop before max_s. Returns (samples, reference, clip count)."""
    import numpy as np

    gap = np.zeros(int(GAP_S * SR), dtype=np.float32)
    parts, refs, total = [], [], 0.0
    for clip in clips:
        dur = len(clip["samples"]) / SR
        if refs and total + GAP_S + dur > max_s:
            break
        if refs:
            parts.append(gap)
            total += GAP_S
        parts.append(clip["samples"])
        refs.append(clip["reference"])
        total += dur
    return (np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)), " ".join(refs), len(refs)


def english_recall(words: list[str], languages: list[str], hypothesis: str) -> tuple[int, int]:
    """(English reference words found in the hypothesis as a bag, English reference word count)."""
    english = [t for w, lang in zip(words, languages) if lang.lower() == "en" for t in bm._tokens(w)]
    bag = collections.Counter(bm._tokens(hypothesis))
    hit = 0
    for t in english:
        if bag[t] > 0:
            bag[t] -= 1
            hit += 1
    return hit, len(english)


def _hf_import():
    try:
        import huggingface_hub
    except ImportError as exc:
        raise RuntimeError("install huggingface_hub to use this script") from exc
    return huggingface_hub


def load_perle(data_dir: Path, download: bool) -> list[dict]:
    from parello.core import audio

    root = data_dir / "perle" / "data" / "german_english"
    if download:
        _hf_import().snapshot_download(
            "Perle-ai/ASR_Code_Switch", repo_type="dataset", local_dir=data_dir / "perle",
            allow_patterns=["data/german_english/*"],
        )
    meta = root / "metadata.jsonl"
    if not meta.exists():
        raise RuntimeError(f"perle data missing at {root}; pass --download to fetch it")
    rows = [json.loads(line) for line in meta.read_text().splitlines() if line.strip()]
    return [
        {"id": r["file_name"], "path": root / r["file_name"], "reference": r["transcript"], "decode": audio.decode}
        for r in rows
    ]


def load_servicenow(data_dir: Path, download: bool) -> list[dict]:
    root = data_dir / "servicenow"
    parquet = root / SERVICENOW_FILE
    if download:
        _hf_import().hf_hub_download(
            "ServiceNow-AI/asr_codeswitched", SERVICENOW_FILE, repo_type="dataset", local_dir=root,
        )
    if not parquet.exists():
        raise RuntimeError(f"servicenow data missing at {parquet}; pass --download to fetch it")
    try:
        import pyarrow.parquet as pq
    except ImportError as exc:
        raise RuntimeError("servicenow reading requires pyarrow; install with `pip install -e '.[benchmark]'`") from exc
    rows = pq.read_table(parquet).to_pylist()
    clips = []
    for r in rows:
        wav = root / f"{r['ID']}.wav"
        if not wav.exists():
            wav.write_bytes(r["audio"]["bytes"])
        clips.append({
            "id": str(r["ID"]), "path": wav, "reference": r["utterance"],
            "words": r["words"], "languages": r["word_languages"], "voice": r.get("voice"),
        })
    return clips


def make_strategies(names: list[str]) -> dict:
    """Name -> fn(samples) -> text. Models load once (parakeet's loader is cached here, not in shipped code)."""
    import parakeet_mlx
    from parello.core import asr
    from parello.dictation import stt

    parakeet_mlx.from_pretrained = functools.lru_cache(maxsize=None)(parakeet_mlx.from_pretrained)

    def opts(model):
        return SimpleNamespace(model=model, initial_prompt=None)

    def text(segments):
        return " ".join(s["text"].strip() for s in segments if s["text"].strip())

    fns = {
        "parakeet-pauses": lambda x: text(asr.run_parakeet_at_pauses(x, opts(stt.PARAKEET_MODEL), None)[0]),
    }
    import numpy as np

    warm = np.zeros(SR, dtype=np.float32)
    for n in names:
        fns[n](warm)  # load models before timing so the first strategy's time excludes model load
    return {n: fns[n] for n in names}


def _agg(rows: list[dict], wall: float, audio_s: float, recall: tuple[int, int] | None) -> dict:
    scores = [r["score"] for r in rows]
    ref_words = sum(s["reference_words"] for s in scores)
    ref_chars = sum(s["reference_characters"] for s in scores)
    out = {
        "items": len(rows),
        "wer": sum(s["word_errors"] for s in scores) / ref_words if ref_words else None,
        "cer": sum(s["character_errors"] for s in scores) / ref_chars if ref_chars else None,
        "empty_outputs": sum(1 for r in rows if not r["hypothesis"].strip()),
        "wall_s": round(wall, 2),
        "audio_s": round(audio_s, 2),
        "rtf": round(wall / audio_s, 3) if audio_s else None,
    }
    if recall and recall[1]:
        out["english_recall"] = recall[0] / recall[1]
    return out


def evaluate(dataset: str, clips: list[dict], modes: list[str], strategies: dict, long_minutes: float) -> list[dict]:
    from parello.core import audio

    for c in clips:
        c["samples"] = audio.decode(c["path"])
    results = []
    for mode in modes:
        if mode == "clips":
            items = [(c["id"], c["samples"], c["reference"], [c]) for c in clips]
        else:
            samples, reference, n = join_clips(clips, long_minutes * 60)
            items = [("long", samples, reference, clips[:n])]
        audio_s = sum(len(i[1]) for i in items) / SR
        for name, fn in strategies.items():
            rows, hits, total = [], 0, 0
            start = time.perf_counter()
            for ident, samples, reference, used in items:
                hyp = fn(samples)
                rows.append({"id": ident, "hypothesis": hyp, "score": bm.score_text(reference, hyp)})
                rows[-1]["wer"] = rows[-1]["score"]["wer"]
                if "words" in used[0]:
                    if mode == "clips":
                        h, t = english_recall(used[0]["words"], used[0]["languages"], hyp)
                    else:
                        h, t = english_recall(
                            [w for c in used for w in c["words"]], [x for c in used for x in c["languages"]], hyp)
                    hits, total = hits + h, total + t
            wall = time.perf_counter() - start
            print(f"{dataset} {mode} {name}: {wall:.1f}s", file=sys.stderr)
            results.append({
                "dataset": dataset, "mode": mode, "strategy": name,
                **_agg(rows, wall, audio_s, (hits, total) if clips and "words" in clips[0] else None),
                "clips": [{"id": r["id"], "wer": r["wer"], "hypothesis": r["hypothesis"]} for r in rows],
            })
    return results


def table(results: list[dict]) -> str:
    lines = ["| dataset | mode | strategy | items | WER | CER | EN recall | empty | wall s | audio s | RTF |",
             "|---|---|---|---|---|---|---|---|---|---|---|"]
    pct = lambda v: "-" if v is None else f"{v:.1%}"
    for r in results:
        lines.append(
            f"| {r['dataset']} | {r['mode']} | {r['strategy']} | {r['items']} | {pct(r['wer'])} | {pct(r['cer'])} "
            f"| {pct(r.get('english_recall'))} | {r['empty_outputs']} | {r['wall_s']} | {r['audio_s']} | {r['rtf']} |")
    return "\n".join(lines)


def _unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    n = 2
    while path.with_name(f"{path.stem}-{n}{path.suffix}").exists():
        n += 1
    return path.with_name(f"{path.stem}-{n}{path.suffix}")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--download", action="store_true", help="fetch the public datasets (otherwise missing data is an error)")
    p.add_argument("--data-dir", type=Path, default=Path("~/.cache/parello/eval").expanduser())
    p.add_argument("--datasets", nargs="+", choices=DATASETS, default=list(DATASETS))
    p.add_argument("--strategies", nargs="+", choices=STRATEGIES, default=list(STRATEGIES))
    p.add_argument("--modes", nargs="+", choices=("clips", "long"), default=["clips", "long"])
    p.add_argument("--limit", type=int, help="evaluate only the first N clips per dataset")
    p.add_argument("--long-minutes", type=float, default=10.0)
    p.add_argument("--output", type=Path, default=Path(f"outputs/eval-codeswitch-{date.today().isoformat()}.json"))
    args = p.parse_args(argv)

    os.environ["HF_HUB_OFFLINE"] = "0" if args.download else "1"
    loaders = {"perle": load_perle, "servicenow": load_servicenow}
    data = {}
    for ds in args.datasets:
        data[ds] = loaders[ds](args.data_dir, args.download)[: args.limit]
    os.environ["HF_HUB_OFFLINE"] = "1"  # models are never downloaded
    strategies = make_strategies(args.strategies)

    results = []
    for ds, clips in data.items():
        results += evaluate(ds, clips, args.modes, strategies, args.long_minutes)

    from parello.dictation import stt
    report = {
        "date": date.today().isoformat(),
        "revision": bm._harness_revision(),
        "hardware": {"machine": platform.machine(), "cpu_brand": bm._sysctl_value("machdep.cpu.brand_string"),
                     "memory_total_bytes": bm._sysctl_value("hw.memsize"), "python": platform.python_version()},
        "models": {"parakeet": stt.PARAKEET_MODEL},
        "packages": {m: bm._runtime_version(m) for m in ("mlx", "parakeet_mlx")},
        "args": {"limit": args.limit, "long_minutes": args.long_minutes, "modes": args.modes},
        "results": results,
    }
    out = _unique_path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(table(results))
    print(f"\nwrote {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
