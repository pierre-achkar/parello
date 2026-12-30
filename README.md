<p align="center">
  <img src="frontend/public/favicon.svg" alt="Parello app icon" width="104" />
</p>

<h1 align="center">Parello</h1>

<p align="center"><strong>Speaker-labelled meeting transcripts on your Mac.</strong></p>

<p align="center">
  No account, no cloud transcription. Record or import a meeting, read who said what, and dictate into any app.
</p>

<p align="center">
  <a href="#what-you-can-do">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#try-it">Try it</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#project-status">Project status</a>
</p>

Parello is a Mac app. Recordings, speech recognition, speaker labels and the
optional meeting briefs all run on your Mac.

<p align="center">
  <img src="docs/screenshots/transcript.png" alt="A meeting transcript in Parello with two colour-coded speakers, a playback bar and a search button" width="760" />
</p>

**[Download Parello 0.1.2](https://github.com/pierre-achkar/parello/releases/latest)** for Apple Silicon
Macs on macOS 14 or newer. Open the disk image and drag Parello into Applications. On first run you
download the speech model once, about 2.5 GB; AI briefs are optional.

## What you can do

### 🎙️ Capture meetings

Record microphone and system audio. Audio is saved locally
while live transcription catches up, and a saved recording can be refined into
a final transcript after you stop.

### 🎧 Transcribe and review

Import recordings, follow the transcript with synchronized playback, search,
and rename speaker labels. Results are saved in a folder you can open in
Finder. Speaker labels are estimates and can be corrected during review.

### ✍️ Dictate across apps

Hold one key to dictate into any app. Parello keeps a local history and can
rewrite selected text for you to review.

### 📝 Create meeting briefs

Generate an optional brief from a transcript with a local AI model. It runs on
your Mac. You download it in the app; nothing else needs to be installed.

## How it works

1. **Record or import.** Capture a meeting in Parello or choose an audio file.
2. **Transcribe locally.** Prepared speech models run on your Mac. Live text can
   lag behind saved audio while local inference is busy.
3. **Review the result.** Read along with playback and correct speaker names.
4. **Add a brief if you want one.** A local AI model writes it; this step is
   optional.

## Privacy

- Speech recognition runs with models installed on your Mac; Parello has no
  silent cloud speech fallback.
- Model preparation is explicit. Parello does not download speech models in
  the background.
- Recordings, transcripts, and app history are stored locally.
- Meeting briefs are opt-in and written by a local AI model. The transcript
  does not leave your Mac.
- There are no accounts and no usage analytics. See
  [privacy and data paths](docs/privacy-and-data-paths.md).

## Try it

The quickest way is the [download](https://github.com/pierre-achkar/parello/releases/latest).
To build from source on an Apple Silicon Mac running macOS 14 or newer:

```bash
git clone https://github.com/pierre-achkar/parello.git && cd parello
scripts/setup.sh                  # checks your Mac, builds everything, asks before any download
open dist/Parello.app             # the Mac app
"$HOME/Library/Application Support/Parello/venv/bin/python" scripts/demo.py
```

One Parakeet TDT v3 download covers dictation, live meeting
drafts, and offline final transcription. Speaker labels and Local AI are
separate optional features.

`setup.sh` never installs system software; if something is missing it prints
the exact `brew install ...` line. It asks `Download now? [Y/n]` before each
model (speech model about 2.5 GB, speaker model about 31 MB) and can save an
optional Hugging Face token for speaker labels. Safe to re-run. Add `--help`
for options.

`demo.py` downloads six short public clips (about 1 MB), joins them into a
40-second German/English conversation and prints the speaker-labelled
transcript with timings. Without a token it prints the transcript only.

### Reproduce the measurements

The scripts need the benchmark extra once:
`"$HOME/Library/Application Support/Parello/venv/bin/python" -m pip install -e '.[benchmark]'`.
Each downloads its public data only when you pass `--download`.

- `scripts/eval_codeswitch.py` measures German/English code-switching accuracy
  on public data. Results: [code-switching benchmark](docs/benchmarks/2026-11-24-codeswitch-public-benchmarks.md).
- `scripts/eval_speakers.py` measures speaker labelling on public meetings and
  constructed conversations. Results: [speaker-label benchmark](docs/benchmarks/2026-11-24-speaker-labels-public-benchmarks.md).
- `scripts/verify_no_network.py` checks that transcription makes no network
  connections once models are prepared. See [privacy and data paths](docs/privacy-and-data-paths.md).

## Get started

`scripts/setup.sh` is the quickest way to build and run Parello from source.
The [macOS setup guide](docs/macos-setup.md) describes the same steps by hand,
together with permissions, data locations and known limits.

Speaker labels use the
[`pyannote/speaker-diarization-community-1`](https://huggingface.co/pyannote/speaker-diarization-community-1)
model. The app downloads a pinned copy, with no account needed.
`scripts/setup.sh` and `scripts/demo.py` download it from Hugging Face with
your token instead.

### Development checks

```bash
python -m pytest -q
npm --prefix frontend run test
npm --prefix frontend run typecheck
npm --prefix frontend run build
npm --prefix frontend run test:e2e
swift test --package-path desktop/ParelloApp
scripts/build_macos_app.sh && scripts/build_macos_app.sh --check
```

Automated checks do not replace real microphone, system-audio, model-quality,
long-session, or cross-app insertion checks on a supported Mac.

## Project status

Parello is under active development at version 0.1.2. The download on the
[releases page](https://github.com/pierre-achkar/parello/releases/latest) is signed and notarized by Apple.
`scripts/build_macos_app.sh --standalone` builds an app that
contains its own Python, FFmpeg and Ollama and needs nothing else installed, and
`--notarize` signs it and has Apple notarize it. Known limits are in the
[release notes](docs/release-notes.md).

Parello is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 The
Parello authors. Third-party code and model terms are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Project links

- [macOS setup and limitations](docs/macos-setup.md)
- [Release notes](docs/release-notes.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [Contributing](CONTRIBUTING.md)
- [Brand assets and usage](docs/branding/approved/usage.md)
- [Report an issue](https://github.com/pierre-achkar/parello/issues)
