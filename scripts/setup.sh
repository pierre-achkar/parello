#!/usr/bin/env bash
# One-command setup for a fresh clone. Safe to re-run: finished steps are skipped.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
venv="$HOME/Library/Application Support/Parello/venv"
assume_yes=0
get_models=1

usage() {
    cat <<'USAGE'
Usage: scripts/setup.sh [--yes] [--no-models] [--venv PATH]

Checks your Mac, builds Parello and offers to prepare the speech models.
It never installs system software; it tells you the command to run instead.

  --yes         answer "yes" to the model download questions (no prompts)
  --no-models   skip the model step entirely
  --venv PATH   Python environment to use (default: ~/Library/Application Support/Parello/venv,
                where the app looks for it)
USAGE
}

while (( $# )); do
    case "$1" in
        --yes|-y) assume_yes=1 ;;
        --no-models) get_models=0 ;;
        --venv) venv="${2:?--venv needs a path}"; shift ;;
        --help|-h) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done

step() { printf '\n==> %s\n' "$*"; }
problems=()
problem() { problems+=("$1"); }

# ---------- 1. Preflight: collect every problem before stopping ----------
step "Checking this Mac"
[[ "$(uname -s)" == "Darwin" ]] || problem "Parello needs macOS (this is $(uname -s))."
if [[ "$(uname -s)" == "Darwin" ]]; then
    major="$(sw_vers -productVersion | cut -d. -f1)"
    (( major >= 14 )) || problem "macOS 14 or newer is required (this is $(sw_vers -productVersion))."
    [[ "$(uname -m)" == "arm64" ]] || problem "An Apple Silicon Mac is required (this is $(uname -m))."
fi

py=""
for candidate in python3.13 python3.12 python3.11 python3.10 python3; do
    if command -v "$candidate" >/dev/null 2>&1 \
        && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
        py="$(command -v "$candidate")"; break
    fi
done
[[ -n "$py" ]] || problem "Python 3.10 or newer is missing. Fix: brew install python@3.12"

if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    (( $(node -p 'process.versions.node.split(".")[0]') >= 20 )) \
        || problem "Node.js 20 or newer is required (found $(node -v)). Fix: brew install node"
else
    problem "Node.js 20 or newer (with npm) is missing. Fix: brew install node"
fi
command -v ffmpeg >/dev/null 2>&1 || problem "ffmpeg is missing. Fix: brew install ffmpeg"
command -v swift >/dev/null 2>&1 || problem "Swift is missing. Fix: xcode-select --install"

if (( ${#problems[@]} )); then
    printf 'Setup cannot continue yet:\n'
    printf '  - %s\n' "${problems[@]}"
    printf 'Install what is missing, then run scripts/setup.sh again.\n'
    exit 1
fi
echo "macOS $(sw_vers -productVersion), $(uname -m), $("$py" -V), node $(node -v), ffmpeg, swift: all good."

# ---------- 2. Python environment ----------
step "Python environment: $venv"
if [[ ! -x "$venv/bin/python" ]]; then
    mkdir -p "$(dirname "$venv")"
    "$py" -m venv "$venv"
fi
quiet() { local out; out="$("$@" 2>&1)" || { printf '%s\n' "$out" >&2; return 1; }; }
quiet "$venv/bin/python" -m pip install -q --upgrade pip
(cd "$repo" && quiet "$venv/bin/python" -m pip install -q -e '.[parakeet,ui]')

# ---------- 3. Frontend and app ----------
step "Web workspace"
if [[ ! -f "$repo/frontend/node_modules/.package-lock.json" \
      || "$repo/frontend/package-lock.json" -nt "$repo/frontend/node_modules/.package-lock.json" ]]; then
    npm --prefix "$repo/frontend" ci --silent
fi
npm --prefix "$repo/frontend" run build --silent

step "Mac app (dist/Parello.app)"
"$repo/scripts/build_macos_app.sh" >/dev/null
"$repo/scripts/build_macos_app.sh" --check

# ---------- 4. Models (only with your yes) ----------
helper=("$venv/bin/python" "$repo/scripts/setup_models.py")
status="not checked (--no-models)"
if (( get_models )); then
    step "Speech models"
    asr="" speakers="" token=""
    while read -r key value; do
        case "$key" in asr) asr="$value" ;; speakers) speakers="$value" ;; token) token="$value" ;; esac
    done < <("${helper[@]}" status)

    can_ask=1
    [[ -t 0 ]] || can_ask=0
    ask() {  # ask "question" -> 0 for yes; default yes; --yes answers yes; no terminal answers no
        (( assume_yes )) && return 0
        (( can_ask )) || return 1
        local reply; read -r -p "$1 [Y/n] " reply
        [[ -z "$reply" || "$reply" =~ ^[Yy] ]]
    }

    if [[ "$asr" == ready ]]; then
        echo "Meeting and dictation speech model (Parakeet TDT v3): ready."
    elif ask "Meeting and dictation speech model, Parakeet TDT v3, about 2.5 GB. Download now?"; then
        "${helper[@]}" prepare-asr && asr=ready || echo "Not finished. Re-run scripts/setup.sh to retry."
    else
        echo "Skipped. Prepare it later in the app (Settings > Models) or re-run this script."
    fi

    if [[ "$speakers" == ready ]]; then
        echo "Speaker model (pyannote community-1): ready."
    else
        if [[ "$token" != set ]]; then
            cat <<'TEXT'
Speaker labels need a free Hugging Face account:
  1. Accept the terms at https://huggingface.co/pyannote/speaker-diarization-community-1
  2. Create a read token at https://huggingface.co/settings/tokens
TEXT
            if (( can_ask )) && ! (( assume_yes )); then
                "${helper[@]}" token && token="$("${helper[@]}" status | awk '$1=="token"{print $2}')"
            else
                echo "Re-run this script in a terminal to paste a token, or put HF_TOKEN=... in ~/.parello/.env."
            fi
        fi
        if [[ "$token" == set ]] && ask "Speaker model, about 31 MB. Download now?"; then
            "${helper[@]}" prepare-speakers && speakers=ready || echo "Not finished. Check the terms link above, then re-run."
        fi
    fi
    status="speech model: ${asr:-missing}, speaker labels: ${speakers:-missing}"
fi

# ---------- 5. Summary ----------
step "Done"
echo "Ready: Python environment, web workspace, dist/Parello.app. Models: $status."
echo
echo "Next:"
echo "  open dist/Parello.app"
echo "  \"$venv/bin/python\" scripts/demo.py"
