# Third-party notices

## Handy

Parello adapts selected model-preparation status and artifact-verification
patterns from Handy. No Handy executable, brand asset, model, or Rust/Tauri
runtime is distributed by Parello.

- Upstream: [cjpais/Handy](https://github.com/cjpais/Handy)
- Pinned revision: [`7bfb2e2c934b798bcf6e3627653aed2439996f89`](https://github.com/cjpais/Handy/tree/7bfb2e2c934b798bcf6e3627653aed2439996f89)
- License source: [LICENSE at the pinned revision](https://github.com/cjpais/Handy/blob/7bfb2e2c934b798bcf6e3627653aed2439996f89/LICENSE)

| Upstream source at the pinned revision | Parello destination | Adaptation |
| --- | --- | --- |
| `src/lib/models/downloadState.ts` | `frontend/src/models/preparationState.ts`; `frontend/src/models/preparationState.test.ts` | Adapted state priority, progress projection and unknown-rate/size handling to Parello's API phases and request IDs. Tauri store bindings and Handy's model metadata shape were removed. |
| `src/components/model-selector/DownloadProgressDisplay.tsx` | `frontend/src/components/MeetingModelPreparation.tsx`; `frontend/src/components/LocalModelSettings.tsx`; `frontend/src/components/MeetingModelPreparation.test.tsx`; `frontend/src/components/LocalModelSettings.test.tsx` | Adapted progress and status presentation to Parello's React components, accessibility labels, separate meeting roles and existing Settings flows. Handy component structure and shared UI dependencies were not copied. |
| `src-tauri/src/managers/model/download.rs` (`verify_sha256`, `compute_sha256`) | `backend/parello/core/model_preparation.py` (`verify_artifacts` and digest helpers); `tests/test_model_preparation.py` | Ported streaming file-integrity checking. Parello verifies immutable Hugging Face artifact metadata (size, SHA-256 and Git blob SHA-1), stores its own model-bound manifest and preserves shared cache bytes if a check fails. |
| `src-tauri/src/managers/model/download/tests.rs` (SHA-256 success, mismatch and missing-file cases) | `tests/test_model_preparation.py` | Adapted digest acceptance, corruption and missing-artifact regression cases to Python fixtures and Parello's shared Hugging Face cache. Parello deliberately keeps shared cache bytes on mismatch instead of deleting them. |

Parello continues to use `huggingface_hub` for model metadata, cache resolution
and transfers. Handy's direct HTTP resumable downloader and its Rust-specific
Range/206/200/416 transport tests were not ported; the local fixture tests
exercise the Hugging Face client integration actually used by Parello. The
meeting-role lifecycle, persisted request IDs, cancellation ownership, API
authorization, Settings components and local-only inference admission are
Parello-specific implementations and tests.

### MIT License

Copyright (c) 2025 CJ Pais

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## React and React DOM

The app bundles its built interface, which includes React and
React DOM 18.3.1 (with their MIT-licensed dependencies `scheduler`,
`loose-envify` and `js-tokens`).

- Upstream: [facebook/react](https://github.com/facebook/react)
- License: MIT, Copyright (c) Facebook, Inc. and its affiliates. The full
  text ships in `frontend/node_modules/react/LICENSE` when the frontend is
  installed and is reproduced below.

### MIT License

Copyright (c) Facebook, Inc. and its affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Geist

The app bundles the Geist variable font for headings, unmodified, under the SIL
Open Font License 1.1.

- Upstream: [vercel/geist-font](https://github.com/vercel/geist-font)
- License: SIL OFL 1.1, Copyright (c) 2023 Vercel, in collaboration with
  basement.studio. The copyright notice and full text ship with the font in
  `Contents/Resources/frontend/fonts/Geist-OFL.txt`
  (`frontend/public/fonts/Geist-OFL.txt` in the source).

## Models

The app does not contain model weights. It downloads each model only when you
ask, and each model keeps its own terms. All of them allow commercial use.

| Model | Used for | Where it comes from | Terms |
| --- | --- | --- | --- |
| [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), MLX conversion [`mlx-community/parakeet-tdt-0.6b-v3`](https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3) | Dictation, live and final transcripts | Hugging Face | CC-BY-4.0. Attribution: NVIDIA |
| [pyannote speaker-diarization community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) at revision `3533c8c` | Speaker labels | The Mac app downloads Parello's [speaker pack](https://github.com/pierre-achkar/parello-models/releases/tag/community-1-3533c8c): the unmodified upstream files, redistributed with attribution in its `NOTICE.md`. Source installs can load it from Hugging Face with your own token instead | CC-BY-4.0. Attribution: pyannote (Hervé Bredin, Alexis Plaquet), the WeSpeaker contributors, and Brno University of Technology / BUT Speech@FIT for the VBx PLDA files |
| [pyannote speaker-diarization 3.1](https://huggingface.co/pyannote/speaker-diarization-3.1) | Speaker labels, fallback for source installs only | Hugging Face, gated, with your own token | MIT |
| [OpenAI Whisper large-v3-turbo](https://huggingface.co/openai/whisper-large-v3-turbo), MLX conversion [`mlx-community/whisper-large-v3-turbo`](https://huggingface.co/mlx-community/whisper-large-v3-turbo) | Alternative speech model, source installs with the optional `mlx` extra only. The downloadable app contains no Whisper code and does not offer this model | Hugging Face | Upstream MIT; the conversion's card declares no license |
| [Qwen 3.5 2B](https://huggingface.co/Qwen/Qwen3.5-2B) through [Ollama](https://ollama.com) (`qwen3.5:2b`) | Optional text polishing, Transforms and meeting briefs (suggested on Macs with less than 16 GB of memory) | Ollama's library, installed and managed by you | Apache-2.0 |
| [Qwen 3.5 4B](https://huggingface.co/Qwen/Qwen3.5-4B) through Ollama (`qwen3.5:4b`) | Optional text polishing, Transforms and meeting briefs (default from 16 GB of memory) | Ollama's library, installed and managed by you | Apache-2.0 |
| [Gemma 4 E4B](https://huggingface.co/google/gemma-4-E4B-it) through Ollama (`gemma4:e4b`) | Optional text polishing, Transforms and meeting briefs (default from 24 GB of memory) | Ollama's library, installed and managed by you | Apache-2.0 |

Any other model you add in Ollama comes under its own terms.

The Python and JavaScript libraries Parello depends on are installed from their
package registries under their own licenses (MIT, BSD, Apache-2.0, ISC and
similar permissive terms) and are not redistributed in the developer app bundle.

A standalone build (`scripts/build_macos_app.sh --standalone`) does redistribute
them: CPython 3.12 (PSF License 2.0, `Contents/Resources/python/lib/python3.12/LICENSE.txt`)
and the Python packages pinned in `requirements-macos-arm64.lock`. Each package
keeps its license files in its `.dist-info` folder under
`Contents/Resources/python/lib/python3.12/site-packages`. All are permissive
except `soxr`, which bundles libsoxr under LGPL-2.1-or-later as a separate
library file that can be replaced.

A standalone build also contains `ffmpeg` and `ffprobe` from
[FFmpeg](https://ffmpeg.org) 8.0.1 in `Contents/Resources/ffmpeg`, built from the
unmodified official source without GPL or nonfree parts and licensed under
LGPL 2.1 or later. Parello runs them as separate programs. The license text and
the exact source and build options are in that folder (`COPYING.LGPLv2.1`,
`README.txt`); you may replace the two programs with your own build.

A standalone build also contains the official macOS build of
[Ollama](https://github.com/ollama/ollama) 0.40.21 (MIT) in
`Contents/Resources/ollama`, with its Intel-only parts removed and otherwise
unmodified, with Ollama's own code signature.
The license files Ollama ships for itself and for the libraries it includes
(llama.cpp, MLX and others) are in that folder. Parello runs it as a separate
program.

A standalone build also contains [Sparkle](https://sparkle-project.org) 2 (MIT)
in `Contents/Frameworks`, which downloads and installs updates when you ask for
them.
