# German/English switching on public benchmarks (2026-11-24)

Apple M4 Pro, 24 GB, macOS 26, Python 3.12.7, MLX 0.32.2, mlx-whisper 0.4.3,
parakeet-mlx 0.5.2. Models `mlx-community/parakeet-tdt-0.6b-v3` and `mlx-community/whisper-large-v3-turbo`,
cached and warm, offline. Harness revision 76fa449 plus this change.

## Why

The switch to Parakeet rested on synthetic `say` voices. This run repeats the comparison on human speech with
human reference transcripts.

## Data

Both sets are downloaded to `~/.cache/parello/eval` only with `--download` and are never committed.

- **Perle** ([Perle-ai/ASR_Code_Switch](https://huggingface.co/datasets/Perle-ai/ASR_Code_Switch), `german_english`,
  MIT): 300 human-annotated utterances, 47 min. Picked for hard switching; English and German both lead sentences.
- **ServiceNow** ([ServiceNow-AI/asr_codeswitched](https://huggingface.co/datasets/ServiceNow-AI/asr_codeswitched),
  `en_de`, no license stated, local evaluation only): 173 IT/HR support utterances, 23 min, German-led, with
  per-word language tags. 32 references contain ticket numbers, phone numbers or host names.

**Long** mode joins the clips with 1 s of silence into one 10-minute stream, the meeting-like case where Whisper
locked onto one language in the earlier synthetic-voice run.

## Results

Word error rate (WER) after lower-casing and removing punctuation. EN recall is the share of English-tagged reference
words found in the output. Time is the whole set on one Mac.

| Strategy | Perle clips | Perle long | ServiceNow clips | ServiceNow long | EN recall (clips) | Time, Perle clips |
| --- | --- | --- | --- | --- | --- | --- |
| **Parakeet, pause-aligned (shipped)** | **4.7 %** | **7.6 %** | 9.8 % | 10.0 % | 89.1 % | **45 s** |
| Whisper, automatic language | 6.8 % | 12.2 % | 8.3 % | 8.9 % | 91.3 % | 446 s |
| Whisper, forced German | 12.7 % | 12.2 % | **7.8 %** | 8.9 % | 89.9 % | 312 s |

ServiceNow without the 32 references that contain numbers: Parakeet 8.0 %, Whisper automatic 7.7 %, Whisper forced
German 6.5 %.

## What the errors are

- **Whisper translates or drops the other language.** On English-led Perle clips, Whisper forced to German translated
  whole sentences ("I can't believe the prices…" became "Ich kann nicht glauben, die Preis…"), at over 100 % WER.
  Automatic Whisper did the same to German-led clips ("Die größte Herausforderung…" became "The biggest
  challenge…") and dropped a whole English opening sentence in another. In long mode automatic Whisper behaved
  exactly like forced German. These errors change meaning.
- **Parakeet spells numbers as words.** Most of its ServiceNow gap is "Ticket fünf eins neun vier…" against
  "Ticket 5194566", and host names read out as "Host Dash 54". The words are right; the formatting is not.
- **Parakeet occasionally switches language inside a clause.** One clip became "My team had grade Michael
  Reynolds verloren" and lost its final German clause.

## Decision

- **Keep Parakeet pause-aligned as the default.** It is best where both languages lead (Perle), close to Whisper where
  German leads once numbers are excluded (8.0 % against 7.7 %), and about 10× faster.
- **Do not force German.** It only helps when every sentence starts in German and fails badly otherwise.
- **Follow-up:** number formatting for Parakeet's German output (digits, IDs, host names). It is the largest
  remaining Parakeet gap on support-style speech.
- **Done:** runs of three or more spelled digits are now written as digits in final transcripts.
  ServiceNow clips: 9.8 % → 9.2 % WER (four clips changed, all better); Perle unchanged at 4.7 %. Host names and
  cardinals such as "a hundred and eighty" are still written out.

## Limits

These are short read or scripted utterances, one speaker each, clean audio. They test recognition under switching,
not meetings: no cross-talk, room noise, long silences or speaker changes. Real spontaneous switching (DECM) and a
consented meeting set remain open. WER counts number formatting as errors for every engine.

## Reproduce

```bash
pip install -e ".[benchmark]"
python scripts/eval_codeswitch.py --download        # about 25 minutes on an M4 Pro
```

The JSON report, including every hypothesis, goes to the git-ignored `outputs/` folder.
