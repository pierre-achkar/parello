# Speech engine qualification for Parello defaults

Historical comparison. Its decision to retain the alternate engine predates
the single-model MVP and beta scope. The alternate engine is no longer in this repository, so the comparison cannot
be reproduced from the current code.

## Decision

Keep the current defaults and retain `transcribe.cpp` as a selectable
engine for dictation and final transcription. The tested GGUF model
cannot stream, and its dictation output regressed on numbers in human
speech. The comparison does not justify a settings migration or removal
of either existing engine.

## Dictation on human speech

Both engines ran Parello's dictation recognition code, with one loaded
model per process. WER is lower-is-better. Times are per utterance.

| Corpus | Metric | Parakeet MLX | Parakeet GGUF |
| --- | --- | ---: | ---: |
| Perle (300 clips) | WER | 4.84% | 5.04% |
| Perle | Recognition p50 / p95 | 0.190 / 2.726 s | 0.106 / 0.189 s |
| ServiceNow (173 clips) | WER | 7.97% | 9.50% |
| ServiceNow | Recognition p50 / p95 | 0.178 / 1.648 s | 0.093 / 0.173 s |
| ServiceNow | English word recall | 90.7% | 88.9% |
| ServiceNow | Exact formatted numbers | 27 / 32 clips | 16 / 32 clips |

GGUF was faster on both sets but made twice as many numeric-token edits
on ServiceNow (24 vs. 12 across 43 reference tokens). Both got Perle's
one numeric clip right. The older [synthetic comparison](2026-11-27-transcribe-cpp-engine.md)
tested English and German utterances separately; the human sets here
test switching and are read or scripted speech rather than natural dictation.
The per-engine timings come from one pass over each corpus.

## Final transcription on public code-switch data

When run through the pause-aligned final paths, GGUF completed both
corpora faster. ServiceNow WER matched to the reported precision; Perle
showed a small regression. Each long sample is about ten minutes.

| Corpus | Mode | Parakeet MLX WER / wall time | Parakeet GGUF WER / wall time |
| --- | --- | ---: | ---: |
| Perle | clips | 4.7% / 42.91 s | 5.0% / 29.52 s |
| Perle | long | 7.6% / 8.25 s | 7.8% / 5.71 s |
| ServiceNow | clips | 9.2% / 27.67 s | 9.2% / 16.77 s |
| ServiceNow | long | 10.0% / 10.39 s | 10.0% / 6.35 s |

## One-hour final transcript with late switching

The normal import CLI transcribed 50 minutes of English AMI meeting audio
followed by about ten minutes of German/English ServiceNow clips.

| Metric | Parakeet MLX | Parakeet GGUF |
| --- | ---: | ---: |
| Wall time | 71.15 s | 50.17 s |
| Peak process RSS | 2.90 GB | 2.00 GB |
| English meeting portion WER | 36.42% | 35.72% |
| German/English tail WER | 10.40% | 9.69% |
| English word recall in the tail | 85.8% | 87.4% |
| Last segment end | 3,599.82 s | 3,599.90 s |

GGUF finished 29% sooner and used 31% less peak RSS in this run. The
[previous all-English hour](2026-11-27-transcribe-cpp-engine.md#one-hour-meeting-final-transcript-path)
also favored GGUF (39.3 s vs. 208.4 s; 35.1% vs. 35.8% WER), but the
absolute times are from different runs and should be compared only within
each run. Overlapping speech makes absolute AMI WER high for both engines.
These tests qualify the transcription pass only; they do not measure
capture, diarization, or the time until a full meeting job is ready.

## Live drafts

For a baseline, replaying the first five ServiceNow clips in real time
through Parello's current live worker processed all 59 chunks across
58.33 s of audio. The first nonempty draft appeared at 1.68 s from audio
start (after model readiness); p95 processing lag after chunk arrival
was 0.38 s, peak backlog was two chunks, and Stop took 0.18 s after the
queue drained. This is a short worker replay without microphone capture
or UI rendering, so it does not qualify hour-long live performance.

The cached Parakeet v3 Q8_0 GGUF model reports `supports_streaming=False`.
On the pinned runtime, `model.session().stream(timestamps="word")` fails with
`NotImplementedByModel` at stream creation. Passing either
`ParakeetStreamOptions` or `ParakeetBufferedStreamOptions` instead fails with
`UnsupportedRequest` before any audio is fed. The shipped live worker uses
the MLX Parakeet model's streaming API and supplies timed text for seeking
in the draft. A batch transcription speedup does not measure live draft
latency, stability, or sustained processing.

The catalog's English-only streaming models do not meet the German and
code-switching requirement. The one catalog model that advertises both
streaming and English/German support, Voxtral Mini 4B Realtime, has [no
segment or word timestamp capability in the pinned runtime][voxtral-capabilities].
It would need a separate timing strategy and an end-to-end comparison in
Parello before replacing the timed live draft. This run did not download or
benchmark it.

## How to reproduce

Use the cached public corpora and the benchmark dependencies described in
the [code-switch benchmark](2026-11-24-codeswitch-public-benchmarks.md) and
the [initial engine comparison](2026-11-27-transcribe-cpp-engine.md).
Keep audio, references and transcripts in a disposable directory outside Git.

### Live capability check

Using the cached GGUF file, run this with `PYTHONPATH=backend`:

```python
import transcribe_cpp as tc
from parello.core import catalog, models

path = models.resolve_inference_model("gguf", catalog.GGUF_ID)
with tc.Model(str(path)) as model, model.session() as session:
    print(model.capabilities.supports_streaming)
    for family in (None, tc.ParakeetStreamOptions(), tc.ParakeetBufferedStreamOptions()):
        try:
            with session.stream(timestamps="word", family=family):
                print("Stream opened")
        except tc.TranscribeError as error:
            print(type(error).__name__, error)
```

For the MLX baseline, concatenate the first five ServiceNow clips using
`eval_codeswitch.join_clips` and feed one-second frames at source pace
with `benchmark_meetings.replay_live_chunks` and
`LiveSession(LiveOptions(benchmark_timing=True))`. First draft is the
first nonempty partial's worker emission time relative to replay start.

### Dictation and code-switching

Use `load_perle` and `load_servicenow` in `scripts/eval_codeswitch.py` for
the 300 Perle and 173 ServiceNow clips. Decode each clip to mono 16 kHz
with `parello.core.audio.decode`. In separate processes, load each model
once using `models.resolve_inference_model` and either
`dictation.stt._load_parakeet_model` or `core.gguf_engine.load`. Warm each
with the first Perle clip, then run `stt._transcribe_parakeet` or
`gguf_engine.transcribe_text` for each clip, including that first clip again.
Time recognition only, after audio decode, and report median and 95th
percentile per corpus. These are dictation recognition timings, not
shortcut-to-insertion timings. No cleanup or snippet expansion is applied.

Compute corpus WER as the total word errors divided by total reference words
using `score_text` from `scripts/benchmark_meetings.py`. English recall
uses `eval_codeswitch.english_recall`, which matches tagged reference
words as a bag. Count an exact numeric clip when all reference and
output numeric tokens match in sequence
using `\d+(?:[.,:/-]\d+)*` on the unnormalized text. Exclude clips with no
matching reference tokens from this count. This checks formatting and
recognition together; a spelled-out but correctly recognized number
does not count as a formatting match.

The existing final-transcript comparison is reproducible separately:

```bash
PYTHONPATH=backend python scripts/eval_codeswitch.py \
  --strategies parakeet-pauses gguf-pauses --output "$scratch/codeswitch.json"
```

### One-hour final transcription

For an hour with bilingual speech late in the recording, concatenate AMI
EN2002a and EN2002b (the cached mono mixes) and take the first 3,005.17225
seconds. Append one second of silence, then the first 61 ServiceNow clips
in parquet order with one second of silence between clips, as assembled
by `eval_codeswitch.join_clips(clips, 600)`. The result is 3,600 seconds
at 16 kHz. The 16-bit PCM WAV's SHA-256 was
`74aa317bb9ab183cebe3fb6fb3b037f58c1bfad6efb0d47e04404993a1b53e12`.
Use the timed AMI manual annotations (`ami_public_manual_1.6.2`,
`w` elements excluding `punc`, ordered by start time) and the ServiceNow
references. Score the two portions separately, assigning hypothesis segments
to each portion by segment start. The mixed tail is a constructed test
of late switching, with no meeting crosstalk in that portion.

Run the normal import CLI once per engine in separate processes. The wall
time and peak RSS include process startup, decode and export, and exclude
speaker diarization. The hardware and inputs are shared across engines.

```bash
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
for engine in parakeet gguf; do
  PYTHONPATH=backend /usr/bin/time -l python -m parello.cli.transcribe \
    -f "$scratch/ami-servicenow.wav" --backend "$engine" \
    --formats json --flat -o "$scratch/$engine" --logs-dir "$scratch/logs"
done
```

## Environment

- MacBook Pro M4 Pro, 24 GiB, macOS 26.6.2 (25G83).
- Python 3.12.7.
- `parakeet-mlx` 0.5.2, MLX 0.32.2,
  `mlx-community/parakeet-tdt-0.6b-v3` at `ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15`.
- `transcribe-cpp` and `transcribe-cpp-native` 0.5.0 (native
  `91170d3fec4814f219876047a3dbcb0a849f60a9`),
  `handy-computer/parakeet-tdt-0.6b-v3-gguf`, Q8_0 at
  `85ac09ea12fc4b1112fa76810059364bc6adc9de`.
- Parello source `d262459`. Previously downloaded models and public audio;
  Hugging Face and Transformers offline modes enabled. No model downloads.

[voxtral-capabilities]: https://github.com/handy-computer/transcribe.cpp/blob/91170d3/src/arch/voxtral_realtime/capabilities.cpp
