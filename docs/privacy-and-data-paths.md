# Privacy and data paths

Parello transcribes, labels speakers and dictates on the Mac. This page lists where data is stored and every path
that can use the network. `scripts/verify_no_network.py` checks the core claim on each run.

## What stays on the Mac

| Data | Where |
| --- | --- |
| Recordings and imported audio | Only the app's data folder, `~/Library/Application Support/Parello/` |
| Transcripts, speaker labels, briefs, exports | `~/Documents/Parello` (or the output folder you chose) and the app's data folder |
| Live recording chunks for crash recovery, until the final transcript is ready | `.live-sessions` inside the app's data folder |
| Settings, dictionary, snippets, dictation history | The app's data folder |
| Speech and speaker models | Hugging Face cache, `~/.cache/huggingface/hub` |

The app talks to its own backend on `127.0.0.1` with a per-launch token. Its interface loads no external
scripts, fonts or images.

## The only paths that use the network

| Path | When | What is sent |
| --- | --- | --- |
| Model preparation | Only when you start it, in setup or in Settings › Models | The speech model from huggingface.co and the speaker model (a pinned copy, 33 MB) from github.com. No account or token is sent. `scripts/setup.sh` downloads the speaker model from huggingface.co with your token instead |
| Local AI model download | The size is looked up while a setup screen is open, where Parello offers to download the model (Settings › Models and the Brief tab, only while the model is missing), and when you check a model in Settings › Models. Parello asks once per model each time it runs. The download starts only when you ask for it | Size lookup and model download requests to registry.ollama.ai, made by Parello and by Ollama |
| Meeting brief or dictation clean-up with Ollama | When you use Local AI | Nothing leaves the Mac; Ollama runs on `127.0.0.1:11434`. The Mac app starts its own copy of Ollama when none is running, with Ollama's cloud features switched off (`OLLAMA_NO_CLOUD=1`) so it opens no connection while idle |
| Update check | Only when you press **Check for updates** in Settings › Version, or once a day if you switched that on there | A request for the list of versions on github.com, and the download if you install one. Nothing about you or your recordings |

There is no cloud fallback for transcription, speaker labelling or dictation, and no usage analytics.

## Verified

`python scripts/verify_no_network.py` makes a two-voice English/German recording, then runs the real transcription
(the shipped default: Parakeet on pause-aligned pieces) and speaker labelling with all outbound traffic blocked by
macOS (`sandbox-exec`). Python records every connection attempt, including ones a library would retry or hide. The
script first proves that the block works, so a broken sandbox cannot produce a pass.

The first run (2026-11-24) failed and found two leaks, both in the speaker-labelling library:

- pyannote.audio sent usage metrics to `otel.pyannote.ai`. Parello now turns this off.
- Loading the speaker model by its Hub name re-checked every model file with huggingface.co on each run, sending
  the token and adding about two minutes of retries when offline. Parello now loads the cached copy from disk.

After the fix the check passes with zero attempts, and speaker labelling on the test clip fell from about 2 minutes
to 16 seconds offline.

## Not covered by the check

The Swift app layer, live recording, dictation and briefs are not run by the script; they use the same local
backend and engines. The check covers one recording on one Mac, not every setting.

Recording audio is kept by default, as one file per recording. **Settings › Privacy › Recording audio** can delete it after 30 days or once the final transcript is ready; transcripts always stay.
With either choice the audio is kept as long as speaker labels failed or are still waiting for that recording, because they cannot be added without it.

The crash-recovery chunks in `.live-sessions` are a second copy of a recording. They are deleted once the final transcript is ready, or when you remove the recording together with its files; interrupted recordings are never touched. Parello 0.1.2 and older kept these chunks, and one more file for each side of a call, even after the recording was removed. Newer versions delete those leftovers when they start.
