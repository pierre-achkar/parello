# transcribe.cpp engine vs parakeet-mlx

Historical comparison. Reproduce from the revision linked in the
[qualification follow-up](2026-11-28-speech-engine-qualification.md); the beta app
no longer contains the alternate engine.

**Result:** the same Parakeet TDT 0.6B v3 model run through
[transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (GGUF, Q8_0) is as accurate as our shipped
parakeet-mlx path. Final transcripts run 1.6–5.3× faster with less memory, and nothing connects to the network.
Dictation is also slightly faster (below).

Setup: MacBook Pro M4 Pro, 2026-11-27, warm model cache, offline.
- transcribe-cpp and transcribe-cpp-native 0.5.0.
- Model `handy-computer/parakeet-tdt-0.6b-v3-gguf`, revision `85ac09e`, file `parakeet-tdt-0.6b-v3-Q8_0.gguf` (740 MB).
- Both engines run through Parello's own code: `split_at_pauses`, then `spoken_digits`.
- Public data only. It is downloaded locally and never committed.

## German/English code-switching (`scripts/eval_codeswitch.py --strategies parakeet-pauses gguf-pauses`)

Data as in [2026-11-24](2026-11-24-codeswitch-public-benchmarks.md): Perle (300 clips) and ServiceNow (173 clips).
"Long" joins the clips into one 10-minute recording.

| Set | parakeet-mlx WER | transcribe.cpp WER | parakeet-mlx time | transcribe.cpp time |
|---|---|---|---|---|
| Perle clips | 4.7 % | 5.0 % | 44.8 s | 29.9 s |
| Perle long | 7.6 % | 7.8 % | 8.8 s | 5.5 s |
| ServiceNow clips | 9.2 % | 9.2 % | 31.1 s | 17.6 s |
| ServiceNow long | 10.0 % | 10.0 % | 13.2 s | 7.3 s |

English recall on ServiceNow is 89.3 % vs 88.9 % (clips) and 87.0 % vs 87.9 % (long). The 0.3-point Perle gap is
probably the Q8 quantization. A full-precision file would show it.

## One-hour meeting (final transcript path)

AMI EN2002a (35.7 min) plus the first 24.3 min of EN2002b, joined into 60 minutes and run through
`pipeline.run_transcription`. Each engine ran in its own process. The reference is AMI's manual word
annotations (`ami_public_manual_1.6.2`), all speakers' words in time order.

| | parakeet-mlx | transcribe.cpp |
|---|---|---|
| WER vs AMI manual words | 35.8 % | 35.1 % |
| Wall time for 60 min | 208.4 s | **39.3 s** |
| Peak memory | 2.33 GB | 2.01 GB |

Absolute WER is high for both because AMI has overlapping, spontaneous far-field speech. Ordering overlapped words
by time also penalises both engines equally. The comparison between the two engines is what matters.

## Dictation (`scripts/benchmark_dictation.py --repeats 5`)

Synthetic short utterances. Times are the median transcription time after the key is released, with the model
already loaded.

| Engine | English | German | First utterance after load |
|---|---|---|---|
| parakeet-mlx | 0.145 s | 0.146 s | 1.08 s |
| **transcribe.cpp** | **0.123 s** | **0.104 s** | 0.96 s |
| Whisper large-v3-turbo (mlx) | 1.02 s | 1.01 s | 2.42 s |

Each engine misses some critical terms in the English sentence ("Nadia, do not restart the local service. The
backup begins at 6.15."). All three heard the name as Media, Madea or Matea. transcribe.cpp also wrote "615" for
"6.15" and inserted one word ("restart at the local service"). That is a single synthetic sentence. The qualification follow-up has to
check number formatting on real dictation before transcribe.cpp becomes the default.

## Network

`scripts/verify_no_network.py` now also runs `transcribe --backend gguf` under a sandbox that denies outbound
network. Result: **PASS, no external network attempts** (sandbox self-check passed; the pipeline took 10.0 s).

## Notes

- **Long audio must be split at pauses.** Ten minutes passed in one call collapsed to 87 % WER in the spike.
  Parello always splits, through `gguf_engine.transcribe_at_pauses`.
- **The first load on a Mac compiles Metal shaders** (about 3.5 s, once). Later loads take about 0.2 s.
  Dictation loads the model when it is selected, never on key press.
- The transcribe.cpp Python bindings call themselves "in development". Both packages are pinned exactly.
- Live transcription during meetings uses parakeet-mlx streaming. See the
  [qualification follow-up](2026-11-28-speech-engine-qualification.md)
  for the live capability check and further benchmarking.
