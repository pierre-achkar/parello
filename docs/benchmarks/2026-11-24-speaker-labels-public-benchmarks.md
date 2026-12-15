# Speaker labels on public benchmarks (2026-11-24)

Apple M4 Pro, 24 GB, macOS 26, Python 3.12.7, pyannote.audio 4.0.4, pyannote.metrics 4.0.0,
`pyannote/speaker-diarization-community-1` on MPS with default settings and no speaker-count hint. Words from the
shipped Parakeet pause-aligned transcript, assigned to speakers by the shipped merge (exclusive track, default gaps,
smoothing on).

## Data

Downloaded to `~/.cache/parello/eval` only with `--download`; never committed.

- **AMI test set** (English, CC BY 4.0): all 16 test meetings, 9.1 hours of real meetings with cross-talk.
  Mix-Headset audio from the [Edinburgh mirror](https://groups.inf.ed.ac.uk/ami/corpus/); reference turns and scoring
  regions from [pyannote/AMI-diarization-setup](https://github.com/pyannote/AMI-diarization-setup) (`only_words`).
- **Constructed German/English conversations**: four conversations (two with 2 speakers, two with 3; 16 min in
  total) joined from the ServiceNow code-switching clips of the code-switching benchmark, which carry the speaker's name. Speaker truth is
  exact, but there is no cross-talk and the turns are read utterances, so this is an easier case than a meeting.

## Metrics

- **DER** (diarization error rate): share of speech time with the wrong speaker, split into missed speech, false
  alarm and confusion. No collar; overlapped speech is scored.
- **Speaker count**: detected against reference, per file.
- **Word speaker error**: share of transcript words shown under the wrong speaker after the best one-to-one mapping
  of labels to people. This is what a user sees. Words in reference overlap or silence are skipped and counted.

## Results

| Data | DER | Missed | False alarm | Confusion | Right speaker count | Word speaker error | Words skipped as overlap |
| --- | --- | --- | --- | --- | --- | --- | --- |
| AMI, 16 meetings | **17.1 %** | 9.5 % | 3.6 % | 4.0 % | 12 of 16 | **2.3 %** of 63,133 | 9,843 (13 %) |
| German/English, 4 conversations | 5.5 % | 4.8 % | 0.6 % | 0.2 % | 4 of 4 | 0.2 % of 2,339 | 0 |

Per meeting, AMI DER ranged from 10.0 % (IS1009c) to 23.2 % (EN2002d), and word speaker error from 1.0 % to 4.1 %.
In the four wrong counts, Parello found 5 people where there were 4; it never under-counted.

**Check against the model card:** pyannote publishes 17.0 % DER for community-1 on AMI headset audio with the same
rules (no collar, overlap scored). Our 17.1 % matches, so the harness and the shipped integration add no measurable
error.

## What this means

- **Most of the error is missed speech during cross-talk.** Parello labels from the exclusive (one speaker at a time)
  track, so overlapped words go to one speaker only. One in eight AMI words falls in overlap and is not scored here.
- **When one person is talking, labels are right about 98 % of the time.** The user-visible failure is an extra
  speaker: a quarter of the meetings showed a fifth person who was really one of the four.
- **This supports speaker correction tools** (merge two speakers, reassign a passage) as the next product step.
  A different diarization model would not fix the extra-speaker case without a known speaker count.
- German/English switching does not confuse the speaker model on these clean turns (0.2 %). Real German meetings with
  cross-talk remain untested.

## Limits

- AMI is English only. The German/English set has no overlap, no room noise and read speech.
- Timings were not controlled: the Mac was in use and later meetings ran up to 4× slower than earlier ones. Median
  diarization time was about 3.7 minutes per hour of audio.
- Word speaker error skips overlapped speech, so it is a lower bound on what a reader of a busy meeting sees.

## Reproduce

```bash
pip install -e ".[benchmark]"
python scripts/eval_speakers.py --download    # about 1.5 hours on an M4 Pro; needs HF_TOKEN in .env
```

The JSON report, including per-file values, goes to the git-ignored `outputs/` folder.
