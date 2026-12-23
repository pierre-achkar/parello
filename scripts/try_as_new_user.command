#!/bin/bash
# Double-click to open dist/Parello.app the way a brand-new user sees it.
# Data and model downloads go to ~/Parello-new-user-test; real recordings and models are not used.
# App settings are backed up and put back on quit. macOS permissions are reset for real:
# they belong to the app, so the everyday Parello has to be allowed again if you deny them here.
set -euo pipefail
APP="$(cd "$(dirname "$0")/.." && pwd)/dist/Parello.app"
ID=app.parello.desktop
TEST_HOME="$HOME/Parello-new-user-test"
BACKUP="$HOME/.parello-settings-backup.plist"

restore() {
  [[ -f "$BACKUP" ]] || return 0
  defaults delete "$ID" >/dev/null 2>&1 || true
  defaults import "$ID" "$BACKUP" && rm "$BACKUP" && echo "Your own settings are back."
}

[[ -d "$APP" ]] || { echo "No build found at $APP"; exit 1; }
if pgrep -x ParelloDesktop >/dev/null; then echo "Quit Parello first (Cmd+Q), then open this again."; exit 1; fi
# Any running Ollama would be reused, together with the models it already has.
if curl -s -m 1 -o /dev/null http://127.0.0.1:11434/api/version; then
  echo "Ollama is still running. Quit it (or wait a few seconds), then open this again."; exit 1
fi

restore  # left over if an earlier run was cut off
answer=""
if [[ -d "$TEST_HOME" ]]; then
  read -r -p "A test is already there. Press Enter to start over (deletes $TEST_HOME), or type c to continue it: " answer
fi
defaults export "$ID" "$BACKUP"
trap restore EXIT
defaults delete "$ID" >/dev/null 2>&1 || true
if [[ "$answer" != c ]]; then
  rm -rf "$TEST_HOME"
  tccutil reset All "$ID"
fi
mkdir -p "$TEST_HOME/models/ollama"

echo "Opening Parello as a new user. Leave this window open; quit Parello when you are done."
open -n -W --env PARELLO_QA_HOME="$TEST_HOME" --env HF_HOME="$TEST_HOME/models/huggingface" \
  --env OLLAMA_MODELS="$TEST_HOME/models/ollama" "$APP"
echo "Test finished. You can delete $TEST_HOME to free the space."
