# Brief negation flips

Date: 2026-12-07 · Apple M4 Pro, 24 GB · Ollama `qwen3.5:4b`, temperature 0.2 · `scripts/eval_brief_faithfulness.py`

**Fixtures:** 6 short meetings: en-ship (the line that first showed the problem), en-budget, en-hire, de-ship, de-budget, and mixed EN/DE. Each runs through 2 templates: the built-in Meeting protocol (rich path) and a two-section custom template (Summary and Next steps).

**Scoring:**
- The script flags a bullet that mentions a negated thing without a nearby negation or replacement word. It is deliberately strict.
- I then read every flagged bullet and labelled it as one of three kinds:
  - a genuine **flip** (meaning inverted);
  - **invented background** (e.g. "the original date was Monday");
  - **faithful** (e.g. "discussed whether to hire a contractor").

| Setup | Briefs | Flagged by script | Genuine flips | Other errors (hand-labelled) |
| --- | --- | --- | --- | --- |
| Before (old prompts) | 36 | 11 | 1: "shipping is scheduled for Monday the fourteenth" | 1 question reported as a proposal (en); 4 invented "initial assumption"/"original date" |
| New prompt rules only | 60 | 15 | 1: "The release is confirmed for Monday the thirteenth" | 3 invented background |
| Prompt rules + negation check with up to 2 retries (shipped) | 60 | 9 | **0** | 1 invented background, left in the brief with a warning |

Faithful bullets that still count as "flagged by script":
- **German budget protocol, 5/5 runs:** "Speaker 1 schlägt vor, das Marketingbudget zu kürzen". The source line is "Kürzen wir das Marketingbudget?", which reads idiomatically as a suggestion in German.
- **Contractor:** "discussed hiring a contractor". It leaves out the outcome but doesn't invert it.

**Cost:**
- With the check on, the 60 briefs took 6 min 51 s in total, about 6.9 s per brief including retries.
- A brief is regenerated only when the check flags a bullet.

## What shipped

- **Prompt rules (protocol and section templates):** keep every negation and write it explicitly; a question isn't a proposal or decision; don't invent background.
- **`negation_flips` and `with_negation_check` in `llm/brief.py`:**
  - For each negation in the transcript, take up to two following content words.
  - A bullet containing all of them with no negation or replacement word within two words is flagged.
  - Flagged briefs are regenerated up to twice, and the version with the fewest flags is kept.
  - Flags that remain are stored as `negation_warnings` and listed in the Brief tab.
- **Limits:**
  - It's a word-window heuristic for English and German, with no parsing.
  - It can't catch a flip that rewords the negated thing (a synonym).
  - It doesn't judge questions or proposals.
