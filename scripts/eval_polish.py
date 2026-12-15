"""Measure Polished cleanup per local model: lines applied vs kept by the meaning guard,
language kept, fillers and stutters removed, and latency. Uses the app's own cleanup_text.

    PYTHONPATH=backend python scripts/eval_polish.py --model qwen3.5:4b [--model ...] [--out results.json]
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import time

from parello.dictation import cleanup
from parello.dictation.cleanup import cleanup_text, spoken_language

# Record what the model proposed, also when the meaning guard rejects it.
_proposed: list[str] = []
_guard = cleanup.meaning_guard
cleanup.meaning_guard = lambda raw, cleaned: (_proposed.append(cleaned), _guard(raw, cleaned))[1]

# (language, line). "real" lines are Parakeet output from QA recordings;
# the rest are spoken-style lines with fillers, repeats and false starts.
FIXTURES = [
    ("en", "Um so welcome everyone this is the the weekly planning call."),
    ("en", "Ah thanks Priya I think we we should start with the budget."),
    ("en", "Right the budget is 4250 euros and we are not going over that."),
    ("en", "Okay and Jonas did you finish the the latency work?"),
    ("en", "Yes the latency went from 380 to 120 milliseconds which as you know great."),
    ("en", "Great so we are not shipping on Monday it is the fourteenth not the thirteenth."),
    ("en", "Um I will send the the release notes by Friday."),
    ("en", "And are we still need to test the reader on a narrow window?"),
    ("en", "Perfect anything else from from anyone."),
    ("en", "So uh basically what I wanted to say is that the the export is is kind of slow on big files."),
    ("en", "We could, um, we could maybe move the demo to Thursday, if Ben is okay with that."),
    ("en", "I don't think we we need a contractor for this, uh, Ben can handle it."),
    ("de", "Danke Anna. Die Tests sind fertig, aber wir liefern nicht am Montag. Sondern erst am Mittwoch."),
    ("de", "Gut. Dann informiere ich das Vertriebsteam bis Freitag. Gibt es noch offene Fehler?"),
    ("de", "Ja, zwei kleine Fähre im Export. Ich kümmere mich morgen darum."),
    ("de", "Also ähm ich hab mir die die Zahlen angeschaut und wir sind ungefähr bei zehn Prozent drunter."),
    ("de", "Ähm, kannst du mir die Tabelle, äh, bis heute Abend schicken?"),
    ("de", "Wir wir müssen das nicht heute entscheiden, das hat auch bis nächste Woche Zeit."),
    ("de", "Ich glaube, äh, Sie haben das Angebot schon bekommen, oder?"),
    ("de", "Das Budget bleibt bei 4250 Euro, da gehen wir nicht drüber."),
    ("mixed", "Okay, let's start with the budget review. Ich habe die Zahlen angeschaut."),
    ("mixed", "That's fine. Wir liegen etwa 10% unter dem Plan."),
    ("mixed", "Um, the deadline is Friday, aber ich bin mir nicht sicher, ob das klappt."),
    ("mixed", "Ja, also, we we should ask Anna, sie kennt den Kunden am besten."),
    ("mixed", "Können wir das, uh, in the next sprint machen?"),
]

FILLERS = re.compile(r"\b(um|uh|ah|äh|ähm|uhm|erm)\b", re.I)
REPEAT = re.compile(r"\b(\w+) \1\b", re.I)


def language_of(text: str) -> str:
    hint = spoken_language(text)
    return "mixed" if hint.startswith("mixed") else "de" if hint == "German" else "en" if hint == "English" else "?"


def disfluencies(text: str) -> int:
    return len(FILLERS.findall(text)) + len(REPEAT.findall(text))


def ollama_size(model: str) -> tuple[str, str]:
    import urllib.request
    listed = subprocess.run(["ollama", "list"], capture_output=True, text=True).stdout
    disk = next((" ".join(l.split()[2:4]) for l in listed.splitlines() if l.split()[:1] == [model]), "?")
    with urllib.request.urlopen("http://127.0.0.1:11434/api/ps") as r:
        loaded = json.load(r).get("models", [])
    size = next((m.get("size", 0) for m in loaded if m.get("name") == model or m.get("model") == model), 0)
    return disk, f"{size / 1e9:.1f} GB" if size else "?"


def run(model: str) -> dict:
    cleanup_text("Okay, um, let's start.", "auto", None, model=model, mode="polished", timeout_s=120)  # load
    rows = []
    for lang, raw in FIXTURES:
        _proposed.clear()
        started = time.monotonic()
        result = cleanup_text(raw, "auto", None, model=model, mode="polished", timeout_s=60)
        ms = round((time.monotonic() - started) * 1000)
        out = result.text if result.applied else raw
        rows.append({
            "language": lang, "raw": raw, "out": out, "applied": result.applied,
            "changed": result.applied and out != raw, "warning": result.warning, "ms": ms,
            "proposed": _proposed[-1] if _proposed else None,
            "language_kept": language_of(out) == language_of(raw),
            "disfluencies_before": disfluencies(raw), "disfluencies_after": disfluencies(out),
        })
        print(f"  {lang:5} {'ok  ' if result.applied else 'kept'} {ms:5} ms  {out[:70]}"
              + (f"   [{result.warning}]" if result.warning else ""), flush=True)
    disk, memory = ollama_size(model)
    summary = {"model": model, "disk": disk, "memory": memory, "lines": len(rows),
               "median_ms": sorted(r["ms"] for r in rows)[len(rows) // 2]}
    for lang in ("en", "de", "mixed"):
        part = [r for r in rows if r["language"] == lang]
        summary[f"applied_{lang}"] = f"{sum(r['applied'] for r in part)}/{len(part)}"
    summary["language_kept"] = f"{sum(r['language_kept'] for r in rows)}/{len(rows)}"
    before = sum(r["disfluencies_before"] for r in rows)
    summary["disfluencies_removed"] = f"{before - sum(r['disfluencies_after'] for r in rows)}/{before}"
    summary["guard_reasons"] = sorted({r["warning"] for r in rows if r["warning"]})
    return {"summary": summary, "rows": rows}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", action="append", required=True)
    ap.add_argument("--out")
    args = ap.parse_args()
    results = []
    for model in args.model:
        print(f"== {model}", flush=True)
        results.append(run(model))
        print(json.dumps(results[-1]["summary"], ensure_ascii=False), flush=True)
    if args.out:
        with open(args.out, "w") as f:
            json.dump(results, f, indent=2, ensure_ascii=False)


if __name__ == "__main__":
    main()
