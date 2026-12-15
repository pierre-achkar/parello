# Contributing to Parello

Thanks for helping. Parello is a local-first Mac app for dictation and meeting
transcripts on Apple Silicon. Contributions are licensed under the
[Apache License 2.0](LICENSE), the same license as the project.

## Set up

See [README.md](README.md) for requirements and
[docs/macos-setup.md](docs/macos-setup.md) for the desktop app,
permissions and model setup.

## Before you open a pull request

Run the checks for what you changed, from the repository root:

```bash
python -m pytest -q                          # backend and API
npm --prefix frontend run test               # frontend unit tests
npm --prefix frontend run typecheck
npm --prefix frontend run build
npm --prefix frontend run test:e2e           # workspace integration tests
swift test --package-path desktop/ParelloApp  # native app
scripts/build_macos_app.sh && scripts/build_macos_app.sh --check
```

Also try the change in the real app. A passing mocked test does not prove that
microphone capture or a real model works. Say in the pull request what you
tested and on which Mac.

## Rules that protect people's data

- Never commit audio, transcripts, dictation history, logs or screenshots that
  contain personal data. Use synthetic or consented material only.
- Never commit API keys or tokens. `.env` is ignored for this reason.
- Do not add silent downloads, uploads or cloud fallbacks. Dictation and
  transcription and meeting briefs stay on the Mac.
- Do not include model weights. Models are downloaded by the user under their
  own terms (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Reporting bugs

Open an issue with your Mac model and macOS version, the Parello version, the
model you used, what you expected and what happened. Leave out recordings and
transcripts; describe them instead, or attach a synthetic example that shows
the problem.
