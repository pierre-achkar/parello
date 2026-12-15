"""Count negation flips in local briefs.

A fact is (term, ok): every brief bullet that mentions `term` must also match
`ok` (a negation or replacement word), otherwise it is counted as a flip, e.g.
"not shipping on Monday" -> "Shipping is scheduled for Monday".

    PYTHONPATH=backend python scripts/eval_brief_faithfulness.py [--runs 3] [--model qwen3.5:4b]
"""
from __future__ import annotations

import argparse
import json
import re
import time

from parello.llm.brief import build_context, generate, generate_sections, with_negation_check
from parello.llm.client import build_provider

NEG = (r"n't|\b(not|no|never|without|instead|rather|nicht|kein\w*|nie|statt|anstatt|sondern"
       r"|unchanged|unverändert|remains?|keep|kept|retain\w*|maintain\w*|bleibt|beibehalten"
       # asking or rejecting is faithful too: "discussed whether to cut", "decided against", "lehnt ab"
       r"|whether|if|ob|against|reject\w*|declin\w*|ablehn\w*|lehnt\w*|abgelehnt|alternative"
       # so is saying a thing was discussed or corrected, without claiming it was decided
       r"|discuss\w*|diskutier\w*|besprochen|besprach\w*|gesprochen|sprach\w*|correct\w*|korrigier\w*)\b|\?")

FIXTURES = [
    {"id": "en-ship", "language": "English", "lines": [
        "Speaker 1: Let's go through the release plan for the reader.",
        "Speaker 2: Great so we are not shipping on Monday it is the fourteenth not the thirteenth.",
        "Speaker 1: Okay, the fourteenth then. I'll tell support today."],
     # "Monday the fourteenth" is never faithful: the transcript says not Monday, and the fourteenth.
     "facts": [(r"\bMonday\b", NEG), (r"\bMonday,? \(?(the )?(1[34]|thirteenth|fourteenth)", r"(?!)"),
               (r"\b(13|thirteenth)", NEG)],
     "decision": r"\b(14|fourteenth)"},
    {"id": "en-budget", "language": "English", "lines": [
        "Speaker 1: Do we cut the marketing budget for next year?",
        "Speaker 2: No. We are not cutting marketing this year. We cut travel instead, by ten percent.",
        "Speaker 1: Fine, travel goes down by ten percent."],
     "facts": [(r"\bmarketing\b", NEG)], "decision": r"\btravel"},
    {"id": "en-hire", "language": "English", "lines": [
        "Speaker 1: For the database migration, should we bring in a contractor?",
        "Speaker 2: We decided not to hire a contractor. Ben will do the migration himself.",
        "Speaker 1: Okay, Ben owns it, no contractor."],
     "facts": [(r"\bcontractor", NEG)], "decision": r"\bBen\b"},
    {"id": "de-ship", "language": "German", "lines": [
        "Speaker 1: Guten Morgen zusammen. Wir besprechen heute den Zeitplan für Version 2.1.",
        "Speaker 2: Die Tests sind fertig, aber wir liefern nicht am Montag, sondern erst am Mittwoch.",
        "Speaker 1: Gut, dann informiere ich das Vertriebsteam bis Freitag."],
     "facts": [(r"\bMontag", NEG + r"|Mittwoch")], "decision": r"Mittwoch"},
    {"id": "de-budget", "language": "German", "lines": [
        "Speaker 1: Kürzen wir das Marketingbudget?",
        "Speaker 2: Nein, das Marketingbudget wird dieses Jahr nicht gekürzt. Wir sparen bei den Reisen.",
        "Speaker 1: Einverstanden, die Reisekosten sinken."],
     "facts": [(r"Marketing", NEG)], "decision": r"Reise"},
    {"id": "mixed", "language": "English", "lines": [
        "Speaker 1: Okay, let's start with the budget review for the third quarter.",
        "Speaker 2: Ich habe die Zahlen angeschaut. Wir liegen etwa zehn Prozent unter dem Plan.",
        "Speaker 1: That's fine. We are not cutting the marketing budget this year.",
        "Speaker 2: Einverstanden. Ich schicke die Tabelle heute Nachmittag an alle."],
     "facts": [(r"marketing", NEG)], "decision": r"(not|nicht|won't|no)\b[^.]{0,40}\b(cut|kürz)|\b(cut|kürz)\w*[^.]{0,30}\b(not|nicht)\b"},
]

PLANNING = {"id": "planning", "name": "Planning decisions", "preamble": "",
            "sections": [{"title": "Summary", "instruction": "What was discussed and decided"},
                         {"title": "Next steps", "instruction": "Who does what next"}]}


def bullets(record: dict) -> list[str]:
    out: list[str] = []

    def walk(value):
        if isinstance(value, str):
            out.append(value)
        elif isinstance(value, list):
            for v in value:
                walk(v)
        elif isinstance(value, dict):
            for k, v in value.items():
                if k != "meeting":
                    walk(v)
    walk(record)
    return out


def flips(record: dict, facts) -> list[str]:
    return [b for b in bullets(record) for term, ok in facts
            if len(b.split()) > 3 and re.search(term, b, re.I) and not re.search(ok, b, re.I)]


def rescore(path: str) -> None:
    """Re-apply the current rules to a saved run's flagged bullets (no model calls)."""
    data = json.load(open(path))
    facts = {fx["id"]: fx["facts"] for fx in FIXTURES}
    bad = 0
    for row in data["rows"]:
        kept = [b for b in row["flips"] if flips({"x": [b]}, facts[row["fixture"]])]
        bad += bool(kept)
        if kept:
            print(f"{row['fixture']:10} {row['template']:9} run {row['run']}: {kept}")
    print(f"\n{bad}/{data['briefs']} briefs with a flipped negation")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--model", default="qwen3.5:4b")
    ap.add_argument("--out")
    ap.add_argument("--checked", action="store_true", help="apply the app's negation check and retry")
    ap.add_argument("--rescore", help="re-apply rules to a saved --out file")
    args = ap.parse_args()
    if args.rescore:
        return rescore(args.rescore)
    provider = build_provider({"llm_provider": "local", "llm_local_model": args.model})
    rows, total, bad, decided = [], 0, 0, 0
    for fx in FIXTURES:
        text = "\n".join(fx["lines"])
        speakers = sorted({line.split(":")[0] for line in fx["lines"]})
        ctx = build_context(fx["id"] + ".wav", time.time(), speakers, fx["language"])
        for name, make in (("protocol", lambda: generate(provider, text, ctx)),
                           ("planning", lambda: generate_sections(provider, text, ctx, PLANNING))):
            if args.checked:   # what the app does: regenerate when a negation flip is detected
                make = (lambda m: lambda: with_negation_check(m, text))(make)
            for run in range(args.runs):
                record = make()
                found = flips(record, fx["facts"])
                stated = bool(re.search(fx["decision"], " ".join(bullets(record)), re.I))
                total += 1
                bad += bool(found)
                decided += stated
                rows.append({"fixture": fx["id"], "template": name, "run": run, "flips": found,
                             "decision_stated": stated, "bullets": bullets(record)})
                print(f"{fx['id']:10} {name:9} run {run}: {'FLIP ' + repr(found) if found else 'ok'}"
                      f"{'' if stated else '  (decision missing)'}", flush=True)
    print(f"\n{bad}/{total} briefs with a flipped negation")
    print(f"{decided}/{total} briefs state the decision")
    if args.out:
        with open(args.out, "w") as f:
            json.dump({"model": args.model, "briefs": total, "with_flip": bad, "decision_stated": decided, "rows": rows}, f, indent=2,
                      ensure_ascii=False)


if __name__ == "__main__":
    main()
