# Local AI model for polishing and briefs

Date: 2026-12-09 · Apple M4 Pro, 24 GB · Ollama 0.40.21 · temperature as shipped

**Question:** which Ollama model should Parello recommend for dictation polishing and meeting briefs? The candidates were Qwen, Gemma and Mistral models that fit a 16–24 GB Mac. Each was pulled, measured, then deleted before the next.

## Method

- **Polishing:** `scripts/eval_polish.py --model <id>`.
  - 25 dictated lines: 12 English, 8 German, 5 mixed English/German. They contain fillers, self-corrections, names and numbers.
  - Each line goes through the shipped cleanup and meaning guard. The script records whether the guard applied the result or rejected it, the time per line, whether the language was kept, and how many fillers were removed.
  - Every guard rejection was read by hand.
- **Briefs:** `scripts/eval_brief_faithfulness.py --model <id>`.
  - It uses the 6 fixture meetings from [2026-12-07-brief-negation.md](2026-12-07-brief-negation.md), with 2 templates and 2 runs each, so 24 briefs per model. The shipped negation check is on.
  - Scored by hand for genuine negation flips and invented background.
  - New in this run: a per-fixture "decision" pattern checks that the brief states what was actually decided (for example "shipping on the fourteenth", "Ben is hired").
- **Memory** is what Ollama reports for the loaded model (`/api/ps`). **Disk** is the pulled size.

## Results

| Model | Disk | Memory | Polish applied EN / DE / mixed | Fillers removed | Median per line | Genuine flips | Invented background | Decision stated | 24 briefs took |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **gemma4:e4b** (Apache-2.0) | 9.5 GB | 9.5–10.1 GB | **12/12, 7/8, 5/5** | **23/23** | **268 ms** | 0 | 0 | 24/24 | **60–70 s** |
| gemma4:12b | 7.7 GB | 10.4 GB | 11/12, 7/8, 5/5 | 23/23 | 497 ms | 0 | 0 | 22/24 | 121 s |
| qwen3.5:9b | 7.6 GB | 9.2–9.9 GB | 12/12, 7/8, 3/5 | 20/23 | ~530 ms | 0 | 1 | 24/24 | 198–215 s |
| **qwen3.5:4b** (previous default) | 3.4 GB | 3.2 GB | 11–12/12, 6–7/8, 0–1/5 | 17/23 | 666 ms | 1 | 2 | 24/24 | 182–186 s |
| qwen3.5:2b | 3.1 GB | 4.2 GB | 11/12, 7/8, 0/5 | 19/23 | 329 ms | 0 | 2 | 24/24 | 80–91 s |
| ministral-3:8b | 6.0 GB | — | 8/12, 6/8, 2/5 | 12/23 | 583 ms | 0 | 0 | 23/24 | 165 s |
| ministral-3:14b | 9.1 GB | 8.7 GB | 5/12, 6/8, 4/5 (1 timeout) | 11/23 | 892 ms | 0 | 0 | 24/24 | 435 s |
| ministral-3:3b | — | — | 6/12, 4/8, 0/5 | 8/23 | — | — | — | not run | — |

Notes:
- **The Qwen 4B flip** was "Release date is set to Monday the thirteenth", where the meeting had ruled the thirteenth out. The negation check caught it.
- **Mixed lines rejected by the small Qwen models** were real translations of the German half into English. The meaning guard was right to reject them.
- **Gemma 4 E4B** polished all 25 lines identically on a second run. Some of its brief bullets are vague topic lines ("Discussed the release date") next to the correct decision bullet.
- **Mistral (ministral-3)** removed few fillers, and its rewrites were often rejected by the guard. One 14B brief reported a question as a proposal.
- **Meaning-guard false positives** were seen with every model:
  - "it is" → "it's" counts as rewording;
  - German noun inflection ("Fähre" → "Fähren") counts as a dropped name.
  - They are not fixed here.

## Decision

- **Tiered by memory** (`catalog.recommend("polishing", …)`):
  - **24 GB or more:** Gemma 4 E4B. It was the best or tied for best on every measure, and about 3× faster than Qwen 4B on briefs. It needs about 10 GB of memory while loaded.
  - **16 GB up to 24 GB:** Qwen 3.5 4B stays the default. Gemma's 10 GB footprint is too much next to the speech model and other apps.
  - **Below 16 GB:** polishing stays off by default.
- **Existing installs keep their model.** A saved `dictation-prefs.json` keeps its `local_model`, and files saved before that key existed fall back to Qwen 3.5 4B. Only fresh installs start on the tiered default. On a 24 GB Mac, Models shows Gemma as Recommended and keeps the user's Qwen selected.
- Parello never downloads Ollama models. If the chosen model is missing, Models shows the `ollama pull` command.
