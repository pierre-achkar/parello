# Building and running Parello on macOS

Parello is a Mac app for Apple Silicon. This page explains how to build it from
source, what it asks permission for, where it keeps data, and its known limits.

`scripts/setup.sh` does everything in the next section for you and asks before
each download. Use the manual steps if you want to see or change each one.

## Requirements and build

- macOS 14 or newer on Apple Silicon.
- Xcode or Apple's Command Line Tools, including Swift and `codesign`.
- Python 3.10 or newer, Node.js 20 or newer with npm, and FFmpeg
  (`brew install ffmpeg`).

From the repository root, create the Python environment at the path the app
looks in when opened from Finder, then build:

```bash
PYTHON_ENV="$HOME/Library/Application Support/Parello/venv"
mkdir -p "$(dirname "$PYTHON_ENV")"
python3 -m venv "$PYTHON_ENV"
"$PYTHON_ENV/bin/python3" -m pip install --upgrade pip
"$PYTHON_ENV/bin/python3" -m pip install -e '.[parakeet,ui]'
npm --prefix frontend ci
scripts/build_macos_app.sh
scripts/build_macos_app.sh --check
open dist/Parello.app
```

The app looks for Python in this order: `PARELLO_PYTHON`, an active virtual or
Conda environment, the Application Support environment above, the selected
pyenv version, and standard Python locations. It accepts a candidate only when
it can import `parello.cli.desktop`. The Application Support environment is the
reliable choice because Finder does not inherit a shell's environment.

The build script compiles the interface and the Swift executable, assembles
`dist/Parello.app` and signs it. `--check` verifies the bundle (executable,
bundle identifier `app.parello.desktop`, macOS 14 minimum, microphone usage
text, compiled assets, architecture and signature) without launching it.

The script has three more modes:

| Command | Result |
| --- | --- |
| `scripts/build_macos_app.sh --standalone` | An app that contains its own Python, FFmpeg and Ollama and needs nothing else installed. Needs `uv` (`brew install uv`). |
| `scripts/build_macos_app.sh --zip` | The standalone app as `dist/Parello-<version>.zip` with a SHA-256 checksum file. |
| `scripts/build_macos_app.sh --notarize` | The zip and `dist/Parello-<version>.dmg` (the app next to an Applications shortcut), signed with a Developer ID certificate and notarized by Apple, plus `dist/appcast.xml`, the update feed. To publish an update, raise the version in `desktop/ParelloApp/Resources/Info.plist` (both version keys), put a short text right below `## Parello <version>` in `docs/release-notes.md` (the update window shows it, up to the first line in bold), build, and upload the zip and `appcast.xml` to the GitHub release `v<version>`. The feed is signed with a key in the login keychain (Sparkle, account `parello`); without that key no update can be published, so keep a backup of it. Run `scripts/build_macos_app.sh --help` for the credentials it needs. |

Signing uses `PARELLO_SIGN_IDENTITY` if set, otherwise an Apple Development
certificate from your keychain, otherwise an ad-hoc signature. With an ad-hoc
signature macOS asks for Microphone, Accessibility and Input Monitoring access
again after every rebuild.

## First launch and local models

Parello starts its local backend and opens its window. If it cannot find the
Python environment, install the extras above at the documented path and
choose **Try again** in the app. In setup or Settings → Models, download
**Parakeet TDT v3** once (about 2.5 GB) for dictation, live drafts, and offline
final transcripts. The same setup can download optional speaker labels (33 MB).
You can go to Home while the downloads run. Model preparation
uses an internet connection and stores weights in the local cache. Speech
recognition uses those files offline.

**Transcribing a file requires no macOS recording permissions.** Open
**Dictation** to set up Microphone and Accessibility (to type into other
apps). It offers Input Monitoring only if the shortcut still needs access
after Accessibility is allowed. For meetings, choose
Microphone or System audio when you record. First run asks only about model
downloads. To test your shortcut privately, open **Dictation › Shortcut › Change**.
Dictation language
defaults to **Detect automatically** on a new profile; file and recording
languages are chosen separately.

Choose **Auto**, **Light**, or **Dark** under Settings → General → Appearance.
Auto follows the macOS appearance. The choice applies to the window and the
Flow Bar.

The speech model loads into memory the first time it is used, so the first
dictation can take longer than later dictations. Warm-model benchmark timings
do not include first-load time, macOS permission prompts, cleanup, or verified
text insertion. Transcription and live inference use already prepared local
model files; they do not download weights in the background.

Polishing, rewrites and meeting briefs are optional and use a local AI model
through Ollama on `127.0.0.1:11434`. The recommended model depends on the Mac's
memory: Gemma 4 E4B from 24 GB, Qwen 3.5 4B from 16 GB, and the lighter
Qwen 3.5 2B below that ([benchmark](benchmarks/2026-12-26-local-models.md)).
You can pick any other Ollama model in Settings → Models.

The standalone app contains Ollama and starts it only when no Ollama is already
running. A developer build uses the Ollama you installed (`brew install ollama`)
and does not start it for you. Either way, setup and Settings → Models can
download the model, or you can pull it yourself:

```bash
ollama pull gemma4:e4b   # 24 GB of memory or more
ollama pull qwen3.5:4b   # 16 GB
ollama pull qwen3.5:2b   # less than 16 GB
```

If Local AI is unavailable, the recognized text is kept unchanged. Dictation
audio, transcripts and briefs go only to the local Parello backend and the
local model. Nothing is sent to a cloud service.

Parakeet supports 25 European languages and recognises the whole dictation
when you stop. English and German, including switching between them, are
the beta qualification priorities.
Cleanup is off until you turn on **Apply to every dictation** in Rewrites.
Built-in Minimal cleanup runs after the text is inserted and only updates the
history copy (it needs history on); a rewrite you choose yourself still runs
before insertion. Mixed-language dictation and language-specific names still
need review.

## Flow Bar

Once the speech model is on your Mac, a small Flow Bar stays on screen, also
when the window is closed or minimized. Hover it for Dictate, Record a meeting
and Open Parello. Drag it to the bottom, top, left or right edge of any screen
(or choose Settings › General › Flow Bar position); the edge is remembered per
display. Meetings started from the bar run exactly like the in-app Record
button, and keep recording with the window closed. Right-click the bar for Open
Parello, Rewrite selection, Copy/Paste last dictation and Hide Flow Bar.

## Permissions and text insertion

Parello asks for microphone access when you explicitly enable the microphone
step. Cross-app text insertion requires macOS Accessibility permission. Use
the permission links in the app to open the relevant macOS Privacy & Security
panels.

The dictation key (default **fn**) is heard through a macOS event tap, which
needs **Input Monitoring** and may also need **Accessibility**. Without them,
Parello says so and you can still dictate with the Flow Bar microphone; grant
access in Settings › Permissions and press **Try again** (macOS may require relaunching
Parello). The tap only compares each key with your dictation key and Escape;
other keystrokes are never logged or stored. It is active so the binding's own
ordinary key (an F-key or the letter of a combination) does not also type;
modifier and fn events pass through unchanged.

Choose the key with **Dictation › Shortcut › Change**. Allowed: fn, left or right ⌘/⌥/⌃/⇧, F1–F19,
two or more modifiers (for example ⌃⌥), or modifiers plus one letter, number or
Space (for example ⌃⇧Space). A single letter or number is rejected. Hold the key
for a moment to talk and release to finish; double-press for hands-free and press
once more to finish; Esc cancels. For fn, set "Press the globe (fn) key to" to
Do Nothing in System Settings › Keyboard. For F-keys, you may need "Use F1, F2,
etc. keys as standard function keys".

Meeting system-audio capture starts after you select System audio and start a
recording. macOS asks separately for
Screen & System Audio Recording access; review it in System Settings → Privacy
& Security → Screen & System Audio Recording. See [Apple's guide to controlling screen and system-audio
access](https://support.apple.com/guide/mac-help/control-access-screen-system-audio-recording-mchld6aa7d23/mac).

The app inserts through the clipboard and Command-V after checking that the
same editable target remains focused. It skips protected fields such as
password inputs, uncertain targets, and targets that changed while the
transcript was being prepared. Some apps do not expose enough accessibility
information for Parello to verify insertion; Parello then says “Pasted (not
confirmed)”. Test in a disposable document before relying on a target app.
Parello restores the prior clipboard contents only if the clipboard
still contains the text Parello wrote; it will not overwrite a clipboard change
made by you or another app.

## Local data and retention

Raw microphone audio is not saved by the dictation workflow. When history is
enabled, recognized and final text, model names, timing, cleanup status, and
paste outcome are stored locally under
`~/Library/Application Support/Parello/`. Turning history off prevents future
dictations from being added; it does not delete existing history. Delete saved
items in the Dictation history view. Preferences, history, and job metadata are
local files in that same application-support directory.

Completed live and imported transcriptions are saved in named folders under
`~/Documents/Parello` by default. **Settings › General › Output folder** changes
where new jobs save; it does not move earlier results. **Open in Finder** shows
the current transcription’s folder, including any saved brief.

Model weights live in their model caches, not inside `Parello.app`. Removing the
app does not remove those caches or your history. To remove all Parello data,
quit Parello first, remove `dist/Parello.app`, then delete
`~/Library/Application Support/Parello/` and any model caches you explicitly
want to remove. Removing that folder deletes history and preferences. Completed
transcriptions in Documents or your chosen output folder must be removed separately
if you no longer want those files. Ollama
models are managed separately by Ollama.

## Recovery and limits

- **Backend unavailable:** confirm the Application Support Python environment
  contains this checkout (`pip install -e '.[parakeet,ui]'`), then use
  **Try again**. The app checks the Python executable before starting the backend.
- **Speech model unavailable:** check Settings, use the explicit download
  action, and retry after it finishes. A failed download leaves the model
  unavailable; dictation does not fall back to a cloud service.
- **Cleanup unavailable:** start Ollama, confirm the selected model is already
  pulled, or disable cleanup. The original recognized text remains available.
- **No microphone or paste:** check macOS Microphone and Accessibility
  permissions and reconnect the selected input device. Protected or
  inaccessible target fields are intentionally skipped.
- **Quit/restart:** choose Parello → Quit or press Command-Q. Parello stops the
  backend it started. Reopening the app reads the same preferences and history
  from Application Support.

Parello does not promise insertion in every application or language. Real
microphone capture, cross-app insertion and long meetings need checking on your
own Mac; a successful build does not stand in for those checks.

The app bundle includes the Python backend source and the built interface, so
rebuild the app after changing either. No speech models are bundled or
downloaded by the build.
