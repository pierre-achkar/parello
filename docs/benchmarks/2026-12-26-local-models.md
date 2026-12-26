# Local AI models, measured again: a lighter model for small Macs

Date: 2026-12-26 · Apple M4 Pro, 24 GB · Ollama 0.40.21 as bundled in the Mac app, run alone on its own model folder · temperature as shipped · Parello at commit `1ebabcc`

**Question:** which model should Parello suggest on a Mac with less than 16 GB of memory, and do the two tiers from [2026-12-09](2026-12-09-local-models.md) still hold?

## Why measure again

The numbers for the Qwen models in the 9 December note no longer describe what a Mac downloads. Under the same names, Ollama now delivers different builds:

| Model | 9 December | 26 December |
| --- | --- | --- |
| qwen3.5:2b | 3.1 GB download, 4.2 GB in memory | 3.12 GB download (safetensors, `mxfp8`), 3.1–3.8 GB in memory |
| qwen3.5:4b | 3.4 GB download, 3.2 GB in memory | 3.97 GB download (safetensors, `nvfp4`), 4.0–5.8 GB in memory |
| gemma4:e4b | 9.5 GB download, 9.5–10.1 GB in memory | 9.46 GB download (safetensors), 9.4–10.6 GB in memory |

The 4B used to be the lightest of the three in memory. It now needs about 2 GB more than the 2B.

## Method

Same scripts and fixtures as on 9 December, with three differences.

- **Polishing:** `scripts/eval_polish.py --model <id>`, the same 25 dictated lines. Two runs for each Qwen model, one for Gemma.
- **Briefs:** the 6 fixture meetings and 2 templates of `scripts/eval_brief_faithfulness.py`, negation check on.
  - New: every model call was streamed and stopped after 40 s. A brief that never ends is then counted instead of blocking the run. The shipped client waits 900 s for an answer and sets no limit on its length.
  - 84 briefs for qwen3.5:2b, 85 for qwen3.5:4b, 48 for gemma4:e4b. Flags and the "decision stated" pattern were scored on 84, 60 and 48 of them. Every flagged line was read by hand.
- **Memory** is what the engine reports for the loaded model (`/api/ps`), sampled twice a second. Each job started from a fresh load: 25 cleanups, then 12 briefs (Gemma: 48).

## Results

| Model | Download | Memory: after loading → highest | Polish applied EN / DE / mixed | Fillers removed | Median per line | Briefs that never ended | Empty briefs | Briefs with a wrong statement | Decision stated | Mean per brief |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **qwen3.5:2b** | 3.12 GB | 3.1 → 3.8 GB | 11/12, 6/8, 0/5 | 18/23 | 281–300 ms | 0 of 84 | 6 of 84 | 2 of 84 | 77/84 | 2.5 s |
| **qwen3.5:4b** | 3.97 GB | 4.0 → 5.8 GB | 12/12, 8/8, 1–2/5 | 20–21/23 | 418–435 ms | **3 of 85** | 0 | 10 of 60 | 58/60 | 4.8 s |
| **gemma4:e4b** | 9.46 GB | 9.4 → 10.6 GB | 11/12, 8/8, 5/5 | 21/23 | 239 ms | 0 of 48 | 0 | 0 of 48 | 48/48 | 2.3 s |

Notes:
- **Briefs that never ended (Qwen 3.5 4B).** All three were the German release meeting with the Meeting protocol template, 3 of its 7 attempts. The model repeated one word ("statt statt statt …") inside a text field: 11,271 and 13,359 characters in the two runs that were stopped at 40 s. The third ran for 10 min 40 s before it was stopped by hand. The other two models finished this meeting every time.
- **Wrong statements, Qwen 3.5 4B.** All 10 are the English release meeting ("not shipping on Monday, it is the fourteenth, not the thirteenth"). Every scored brief of that meeting had at least one line that named the thirteenth as the date or called the fourteenth a Monday. Its briefs of the other five meetings were clean.
- **Wrong statements, Qwen 3.5 2B.** "Monday, the fourteenth" once, and once a German brief that had the participants agree to the budget cut they had rejected. The other flagged lines were headings that only name the topic.
- **Empty briefs (Qwen 3.5 2B).** With the custom two-section template the model sometimes answered in 0.2 s with empty sections. The app shows such a brief without content; writing it again usually works.
- **Gemma's one polish miss** was the first line after loading: the cleanup timed out at 6 s while the model was still starting, and other work was running on the Mac. The 24 lines after it were applied.
- **Mixed English/German lines** are still translated into one language by both Qwen models. The meaning guard rejects those, so the dictated text is inserted unchanged.

## Decision

- **Tiered by memory** (`catalog.recommend("polishing", …)`):
  - **Below 16 GB:** Qwen 3.5 2B, new in the list. It is the only one of the three whose memory use leaves room for the speech model and macOS on an 8 GB Mac. Parello does not call it "Recommended" there; it says: "The lightest model we tested. It may run slowly on this Mac's 8 GB of memory; close other apps while using it."
  - **16 GB up to 24 GB:** Qwen 3.5 4B stays. It cleans dictation clearly better than the 2B, most of all in German, and Gemma's 10 GB is too much next to the speech model and other apps.
  - **24 GB or more:** Gemma 4 E4B stays. It was best or tied for best on every measure, and none of its briefs failed.
- **Existing installs keep their model**, as before.
- **Not fixed here:** a brief that never ends. The change after this one stops such a brief as soon as the model only repeats itself. A limit on the brief's length was tried first and dropped: for a dense one-hour meeting (90 points) Qwen 3.5 4B wrote a correct Meeting protocol of 16,873 tokens, which a limit short enough to help would have cut off.
- **Still open after that change:** an answer that never ends without repeating itself. On the dense test meeting, which is artificial (90 numbered points), Qwen 3.5 4B went on inventing numbered points in 2 of 5 runs: 326 of them when Parello's 15-minute limit ended the brief. Its other three runs finished in 5.6 to 7.8 minutes. Qwen 3.5 2B and Gemma 4 E4B finished their one run each (304 s and 101 s). Not seen on a one-hour meeting of realistic density (14 topics), which all three models finished in about a minute.

## Limits

- One Mac with 24 GB. The tiers for 8 and 16 GB follow from the measured memory use; speed on such a Mac was not measured.
- The sets are small: 25 dictated lines and 6 short meetings.
- The numbers hold for this date. A model name can get a new build again, so measure before relying on them.
