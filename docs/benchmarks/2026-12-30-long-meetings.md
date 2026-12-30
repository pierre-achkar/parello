# Briefs of real, long meetings

Date: 2026-12-30 · Apple M4 Pro, 24 GB · Ollama 0.40.21 as bundled in the Mac app, run alone on its own model folder · temperature 0.2, as shipped

**Question:** do the briefs hold up for real meetings of half an hour to two hours? All earlier numbers come from short, made-up ones ([2026-12-26](2026-12-26-local-models.md), [2026-12-07](2026-12-07-brief-negation.md)).

## Method

- **Meetings:** three from the [AMI corpus](https://groups.inf.ed.ac.uk/ami/corpus/) (English, CC BY 4.0): IS1009b (34 min), EN2002c (50 min) and the four parts of ES2004 joined to one of 133 min. For the check of lost negations also the first 5, 10 and 20 minutes of each.
- **Transcripts:** made by Parello itself, with speaker labels. They took 108 s, 157 s and 426 s.
- **Briefs:** the Meeting protocol, and a copy of it as an own template with 8 sections. On the full meetings qwen3.5:4b wrote 16 briefs, gemma4:e4b 8, and qwen3.5:2b 12, plus 33 more attempts for point 2; on the pieces qwen3.5:2b wrote 36. Every line flagged by the negation check was read by hand.

## Results

**1. The check for a lost “not” only works for short talks.** It flags a line that names something the meeting negated. The longer the talk, the more such words there are, and they turn up in every brief.

| Length | Negated terms in the transcript | Model | Briefs with an alarm | Lines flagged | Alarms that were right |
| --- | --- | --- | --- | --- | --- |
| 5 min | 5–27 | qwen3.5:2b | 1 of 12 | 3 of 306 | 3, all about the same sentence |
| 10 min | 33–57 | qwen3.5:2b | 6 of 12 | 19 of 375 | 0 |
| 20 min | 68–118 | qwen3.5:2b | 11 of 12 | 27 of 453 | 0 |
| 34–133 min | 139–613 | qwen3.5:2b | 12 of 12 | 68 of 663 | 0 |
| 34–133 min | 139–613 | qwen3.5:4b | 16 of 16 | 79 of 818 | 0 |
| 34–133 min | 139–613 | gemma4:e4b | 8 of 8 | 46 of 431 | 0 |

Each alarm has the brief written again, up to twice, and the version with the fewest alarms wins. So almost every brief was written three times, and the shortest was kept.

**2. Qwen 3.5 2B gets stuck on some long meetings.** In 7 of 20 protocols of the 50-minute meeting it wrote the same one to three topics round and round (units of 338 to 1,884 characters), or blank space, which the engine holds back, so that nothing arrived any more. The old check only knew units of up to 120 characters. Such a brief ran until the 15-minute limit and then failed. With temperature 0.7 it was 2 of 14, too close to change the setting for. It did not happen with the other two meetings, the shorter pieces, or the other models.

**3. Qwen 3.5 2B leaves names of fields in its lists**, such as “topics” or “outcome” as a line of its own: in the summary of 30 of 75 protocols and in the topics of 9. In 7 of 182 answers, a list said the same line twice.

**4. Time.** The first brief of a meeting takes longest, because the model loads and reads the transcript. These are the times for one pass with the Meeting protocol; three passes took two to three times as long.

| Meeting | qwen3.5:2b | qwen3.5:4b | gemma4:e4b |
| --- | --- | --- | --- |
| IS1009b, 34 min | 21 s | 31 s | 31 s |
| EN2002c, 50 min | 23 s | 45 s | 39 s |
| ES2004, 133 min | 44 s | 84 s | 70 s |

## Decision

- **Negation check:** only for transcripts with up to 20 negated terms, which is a few minutes of talk. Longer ones are written once.
- **Stuck briefs:** a unit of any length counts as a loop when it stands there three times (short ones: 20 times or 2,400 characters). 30 seconds without a new piece count as stuck too. Both are tried again, three attempts in all. The loops above were noticed within 16 to 45 s. In 391 finished answers, the longest with 9,640 characters, there was no false alarm.
- **Leftover names of fields and repeated lines** are left out.

## Limits

- Three meetings, all in English, on one Mac. Whether the briefs are complete and right was not scored here.
- With 7 of 20 stuck, about 4 % of such briefs would still fail three times. Parello then says so and offers to try again.
- Only an exact repetition is noticed. A model that goes on inventing new points still ends at 15 minutes ([2026-12-26](2026-12-26-local-models.md)).
