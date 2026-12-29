#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
package_root="$repo_root/desktop/ParelloApp"
destination="$repo_root/dist/Parello.app"
mode="build"
standalone=0
make_zip=0
notarize=0
# Where notarytool finds the Apple credentials: a keychain profile, created once (see --help).
notary_profile="${PARELLO_NOTARY_PROFILE:-parello-notary}"
# The bundled runtime: this interpreter plus exactly the packages in the lockfile.
python_version="3.12.7"
lockfile="$repo_root/requirements-macos-arm64.lock"
# The bundled FFmpeg: official source, checked against this SHA-256.
ffmpeg_version="8.0.1"
ffmpeg_sha256="05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41"
# The bundled Ollama: the official macOS build, unmodified and still signed by Ollama.
ollama_version="0.40.21"
ollama_sha256="f6eb3742fafa6ed9bfe337ddcb8047a4fc369bb75f4eb4097761624e19c012ac"
# LGPL (no --enable-gpl, no --enable-nonfree), no outside libraries, decode to PCM only.
ffmpeg_configure=(--disable-autodetect --enable-zlib --disable-doc --disable-debug
    --disable-ffplay --disable-network --disable-avdevice --disable-hwaccels
    --disable-indevs --disable-outdevs
    --disable-encoders --enable-encoder=pcm_s16le --disable-muxers --enable-muxer=pcm_s16le
    --extra-cflags=-mmacosx-version-min=14.0 --extra-ldflags=-mmacosx-version-min=14.0)

while [[ "${1:-}" == --* || "${1:-}" == "-h" ]]; do
    case "$1" in
        --check) mode="check" ;;
        --standalone) standalone=1 ;;
        --zip) standalone=1; make_zip=1 ;;
        --notarize) standalone=1; make_zip=1; notarize=1 ;;
        --help|-h)
            cat <<'USAGE'
Usage: scripts/build_macos_app.sh [--check] [--standalone] [--zip] [--notarize] [app-path]

Builds a local Apple Silicon developer app at dist/Parello.app. It uses the
Python environment already on this Mac.
--standalone also puts a Python runtime, FFmpeg and Ollama inside the app (about
             2 GB, needs uv), so the app runs on a Mac with nothing else installed.
--zip        builds the standalone app and writes Parello-<version>.zip and its
             SHA-256 checksum next to it: the files to offer for download.
--notarize   builds the zip signed with a Developer ID certificate, has Apple
             notarize it, staples the ticket to the app and writes the zip again.
             It then writes Parello-<version>.dmg (the app next to an Applications
             shortcut), signed, notarized and stapled: the download for people.
             This is the build to publish. It needs a "Developer ID Application"
             certificate in the keychain and Apple credentials stored once with:
               xcrun notarytool store-credentials parello-notary \
                   --apple-id <Apple Account email> --team-id <Team ID> \
                   --password <app-specific password>
             PARELLO_NOTARY_PROFILE names a different keychain profile.
--check      validates an existing bundle without building or changing it.
USAGE
            exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done
if (( $# > 1 )); then
    echo "Usage: scripts/build_macos_app.sh [--check] [--standalone] [--zip] [--notarize] [app-path]" >&2
    exit 2
fi
if (( $# == 1 )); then
    destination="$1"
    if [[ "$destination" != /* ]]; then
        destination="$PWD/$destination"
    fi
fi

require_command() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "Missing prerequisite: $1. $2" >&2
        exit 1
    fi
}

require_python() {
    require_command python3 "Install Python 3.10 or newer."
    if ! python3 -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
        echo "Python 3.10 or newer is required to validate the app bundle." >&2
        exit 1
    fi
}

require_macos_arm64() {
    if [[ "$(uname -s)" != "Darwin" ]]; then
        echo "This app bundle requires macOS; the native app must be built on a Mac." >&2
        exit 1
    fi
    if [[ "$(uname -m)" != "arm64" ]]; then
        echo "This developer release supports Apple Silicon only; run the build on an arm64 Mac." >&2
        exit 1
    fi
}

validate_bundle() {
    require_macos_arm64
    require_python
    require_command lipo "Install Xcode or the Command Line Tools."
    require_command codesign "Install Xcode or the Command Line Tools."
    python3 "$repo_root/scripts/macos_app_bundle.py" "$destination"

    local executable="$destination/Contents/MacOS/ParelloDesktop"
    local architectures
    architectures="$(lipo -archs "$executable")"
    case " $architectures " in
        *" arm64 "*) ;;
        *) echo "The app executable is not built for Apple Silicon (arm64)." >&2; exit 1 ;;
    esac
    codesign --verify --deep --strict "$destination"
    echo "Apple Silicon executable and signature are valid."

    local runtime="$destination/Contents/Resources/python" tool
    if [[ -d "$runtime" ]]; then
        # A wheel built for a newer macOS loads here but fails on the macOS 14 floor.
        local too_new
        too_new="$(mach_o_files "$runtime" "$destination/Contents/Resources/ffmpeg" | while IFS= read -r -d '' file; do
            vtool -arch arm64 -show-build "$file" 2>/dev/null \
                | awk -v f="$file" '/minos/ { split($2, v, "."); if (v[1] > 14) print $2, f; exit }'
        done)"
        if [[ -n "$too_new" ]]; then
            echo "Bundled libraries need a macOS newer than 14:" >&2
            echo "$too_new" >&2
            exit 1
        fi
        # No inherited environment: the runtime must work without anything from this Mac.
        (cd / && env -i HOME="$HOME" PATH=/usr/bin:/bin PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1 \
            PYTHONPATH="$destination/Contents/Resources/backend" "$runtime/bin/python3" -c \
            'import parello.cli.desktop, sys, fastapi, uvicorn, multipart, websockets, numpy, torch, mlx.core, parakeet_mlx, pyannote.audio, numba
assert sys.prefix.endswith("Contents/Resources/python"), sys.prefix
# The hardened runtime kills Python here when its JIT entitlements are missing.
assert numba.njit(lambda x: x + 1)(1) == 2')
        echo "Bundled Python runtime targets macOS 14 and imports the backend on its own."
        local unhardened=""
        for tool in "$executable" "$runtime/bin/python3.12" "$destination/Contents/Resources/ffmpeg/ffmpeg"; do
            [[ "$(codesign -dv "$tool" 2>&1)" == *"(runtime)"* ]] || unhardened+=" ${tool#"$destination/"}"
        done
        if [[ -n "$unhardened" ]]; then
            echo "Not signed with the hardened runtime:$unhardened" >&2
            exit 1
        fi
        if [[ "$(codesign -d --entitlements - "$destination" 2>/dev/null)" != *"com.apple.security.device.audio-input"* ]]; then
            echo "The app is missing the microphone entitlement." >&2
            exit 1
        fi
        echo "Hardened runtime and entitlements are in place."

        local outside
        for tool in ffmpeg ffprobe; do
            tool="$destination/Contents/Resources/ffmpeg/$tool"
            if [[ ! -x "$tool" ]]; then
                echo "A standalone app must contain ${tool#"$destination/"}." >&2
                exit 1
            fi
            outside="$(otool -L "$tool" | awk 'NR > 1 && $1 !~ "^(/usr/lib/|/System/)" { print $1 }')"
            if [[ -n "$outside" ]]; then
                echo "Bundled $(basename "$tool") links to libraries outside macOS: $outside" >&2
                exit 1
            fi
            if [[ "$(cd / && env -i "$tool" -version)" =~ --enable-(gpl|nonfree) ]]; then
                echo "Bundled $(basename "$tool") is not an LGPL build." >&2
                exit 1
            fi
        done
        echo "Bundled FFmpeg is a self-contained LGPL build."

        tool="$destination/Contents/Resources/ollama/ollama"
        if [[ ! -x "$tool" ]]; then
            echo "A standalone app must contain Contents/Resources/ollama/ollama." >&2
            exit 1
        fi
        codesign --verify --strict "$tool"
        if [[ "$(vtool -arch arm64 -show-build "$tool" | awk '/minos/ { split($2, v, "."); print v[1] }')" -gt 14 ]]; then
            echo "Bundled Ollama needs a macOS newer than 14." >&2
            exit 1
        fi
        if [[ "$(cd / && env -i HOME="$HOME" "$tool" --version 2>&1)" != *"$ollama_version"* ]]; then
            echo "Bundled Ollama is not version $ollama_version." >&2
            exit 1
        fi
        echo "Bundled Ollama $ollama_version is intact and runs."
    fi
}

# Prints every Mach-O file under the given directories, NUL-separated.
mach_o_files() {
    python3 - "$@" <<'PYMACHO'
import os, sys
magics = {b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"}
for top in sys.argv[1:]:
    for root, _, names in os.walk(top):
        for name in names:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            with open(path, "rb") as handle:
                if handle.read(4) in magics:
                    sys.stdout.write(path + "\0")
PYMACHO
}

# Builds the runtime once per lockfile and Python version, then reuses it from build/.
build_runtime() {
    local key cache python
    key="$( (echo "$python_version"; cat "$lockfile") | shasum -a 256 | cut -c1-16)"
    cache="$repo_root/build/runtime-$key"
    python="$cache/python"
    if [[ ! -f "$cache/.complete" ]]; then
        echo "Building the Python runtime (downloads about 400 MB the first time)..."
        rm -rf "$cache"
        mkdir -p "$cache"
        UV_PYTHON_INSTALL_DIR="$cache/download" uv python install "$python_version" --no-bin --quiet
        mv "$cache/download/cpython-$python_version-macos-aarch64-none" "$python"
        rm -rf "$cache/download"
        # --python-platform with the deployment target picks macOS 14 wheels, not this Mac's.
        MACOSX_DEPLOYMENT_TARGET=14.0 uv pip install --quiet --python "$python/bin/python3" \
            --python-platform aarch64-apple-darwin --break-system-packages \
            --require-hashes --no-deps -r "$lockfile"
        # Not needed to run the backend: headers, Tk, pip and console scripts with build-machine paths.
        rm -rf "$python/include" "$python/share" "$python/lib/pkgconfig" \
            "$python"/lib/{tcl,tk,itcl,thread}* \
            "$python"/lib/python3.12/{idlelib,tkinter,turtledemo,ensurepip} \
            "$python"/lib/python3.12/site-packages/{pip,pip-*.dist-info}
        find "$python/bin" -mindepth 1 ! -name python3 ! -name python3.12 -delete
        # The signed bundle is read-only, so bytecode must exist up front. Hash-based
        # files stay valid when a zip or copy changes timestamps. Some packages ship
        # deliberately broken test files, so compile errors are not fatal.
        "$python/bin/python3" -m compileall -q -j 0 --invalidation-mode unchecked-hash "$python/lib" >/dev/null || true
        touch "$cache/.complete"
    fi
    cp -Rc "$python" "$destination/Contents/Resources/python"
    # The libraries' own test suites and torch's C++ headers are never loaded: about 215 MB.
    # Done on the copy so an already cached runtime is trimmed too.
    local packages="$destination/Contents/Resources/python/lib/python3.12/site-packages"
    find "$packages" -type d -name tests -prune -exec rm -rf {} +
    rm -rf "$packages/torch/include"
}

# Builds ffmpeg and ffprobe once per version and configuration, then reuses them from build/.
build_ffmpeg() {
    local key cache source archive
    key="$(echo "$ffmpeg_version $ffmpeg_sha256 ${ffmpeg_configure[*]}" | shasum -a 256 | cut -c1-16)"
    cache="$repo_root/build/ffmpeg-$key"
    if [[ ! -f "$cache/.complete" ]]; then
        echo "Building FFmpeg $ffmpeg_version (a few minutes the first time)..."
        rm -rf "$cache"
        mkdir -p "$cache/ffmpeg"
        archive="$cache/ffmpeg-$ffmpeg_version.tar.xz"
        curl -fsSL -o "$archive" "https://ffmpeg.org/releases/ffmpeg-$ffmpeg_version.tar.xz"
        echo "$ffmpeg_sha256  $archive" | shasum -a 256 -c - >/dev/null
        tar -xf "$archive" -C "$cache"
        source="$cache/ffmpeg-$ffmpeg_version"
        (cd "$source" && ./configure "${ffmpeg_configure[@]}" >/dev/null \
            && make -j"$(sysctl -n hw.ncpu)" ffmpeg ffprobe >/dev/null 2>&1)
        cp "$source/ffmpeg" "$source/ffprobe" "$source/COPYING.LGPLv2.1" "$cache/ffmpeg/"
        # LGPL: say exactly what this is and how to rebuild or replace it.
        cat > "$cache/ffmpeg/README.txt" <<README
ffmpeg and ffprobe $ffmpeg_version, built from the unmodified source at
https://ffmpeg.org/releases/ffmpeg-$ffmpeg_version.tar.xz
(SHA-256 $ffmpeg_sha256), licensed under LGPL 2.1 or later (COPYING.LGPLv2.1).

Configured with: ./configure ${ffmpeg_configure[*]}

Parello runs these as separate programs. You may replace them with your own build.
README
        rm -rf "$source" "$archive"
        touch "$cache/.complete"
    fi
    cp -Rc "$cache/ffmpeg" "$destination/Contents/Resources/ffmpeg"
}

# Downloads the official Ollama once per version, then reuses it from build/.
build_ollama() {
    local cache="$repo_root/build/ollama-$ollama_version"
    if [[ ! -f "$cache/.complete" ]]; then
        echo "Downloading Ollama $ollama_version (about 180 MB)..."
        rm -rf "$cache"
        mkdir -p "$cache/ollama"
        curl -fsSL -o "$cache/ollama.tgz" \
            "https://github.com/ollama/ollama/releases/download/v$ollama_version/ollama-darwin.tgz"
        echo "$ollama_sha256  $cache/ollama.tgz" | shasum -a 256 -c - >/dev/null
        tar -xzf "$cache/ollama.tgz" -C "$cache/ollama"
        rm "$cache/ollama.tgz"
        touch "$cache/.complete"
    fi
    cp -Rc "$cache/ollama" "$destination/Contents/Resources/ollama"
    # Ollama ships a universal build and the app is Apple silicon only: dropping the Intel
    # files and slices saves about 110 MB. A signature belongs to its slice, so the arm64
    # files keep Ollama's own Developer ID signatures.
    local file archs
    while IFS= read -r -d '' file; do
        archs="$(lipo -archs "$file" 2>/dev/null || true)"
        if [[ "$archs" == "x86_64" ]]; then
            rm "$file"
        elif [[ "$archs" == *x86_64* ]]; then
            lipo -thin arm64 "$file" -output "$file"
        fi
    done < <(find "$destination/Contents/Resources/ollama" -type f -print0)
    # Version links that pointed at an Intel-only library.
    find "$destination/Contents/Resources/ollama" -type l ! -exec test -e {} \; -delete
}

if [[ "$mode" == "check" ]]; then
    validate_bundle
    exit 0
fi

require_macos_arm64
require_command swift "Install Xcode or the Command Line Tools."
require_command node "Install Node.js 20 or newer."
require_command npm "Install Node.js 20 or newer, then run npm ci in frontend/."
require_command codesign "Install Xcode or the Command Line Tools."
require_python
require_command lipo "Install Xcode or the Command Line Tools."
if (( standalone )); then
    require_command uv "Install it with: brew install uv"
fi
if (( notarize )); then
    require_command xcrun "Install Xcode or the Command Line Tools."
    if [[ -z "${PARELLO_SIGN_IDENTITY:-}" ]] && ! security find-identity -v -p codesigning 2>/dev/null \
        | grep -q '"Developer ID Application:'; then
        echo "No \"Developer ID Application\" certificate in the keychain. Create one in Xcode" >&2
        echo "(Settings > Accounts > Manage Certificates); it needs a paid Apple Developer membership." >&2
        exit 1
    fi
    if ! xcrun notarytool history --keychain-profile "$notary_profile" >/dev/null 2>&1; then
        echo "notarytool cannot sign in with the keychain profile \"$notary_profile\"." >&2
        echo "Store the credentials first; scripts/build_macos_app.sh --help shows the command." >&2
        exit 1
    fi
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
    echo "Node.js 20 or newer is required to build the frontend." >&2
    exit 1
fi

if [[ -e "$destination" && ! -f "$destination/Contents/Resources/.parello-generated-app" ]]; then
    echo "Refusing to overwrite an app that was not generated by this script: $destination" >&2
    exit 1
fi
if [[ ! -x "$repo_root/frontend/node_modules/.bin/vite" ]]; then
    echo "Frontend dependencies are missing. Run: npm --prefix frontend ci" >&2
    exit 1
fi

if (( notarize )); then
    # The update window shows it; checked here because the rest takes a while.
    version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$package_root/Resources/Info.plist")"
    update_notes="$(python3 "$repo_root/scripts/update_notes.py" "$version")"
fi

npm --prefix "$repo_root/frontend" run build
swift build --package-path "$package_root" --configuration release --product ParelloDesktop

# Start from an empty bundle so files from older builds never ship.
rm -rf "$destination"
mkdir -p "$destination/Contents/MacOS" "$destination/Contents/Resources"
touch "$destination/Contents/Resources/.parello-generated-app"
cp "$package_root/.build/release/ParelloDesktop" "$destination/Contents/MacOS/ParelloDesktop"
cp "$package_root/Resources/Info.plist" "$destination/Contents/Info.plist"
cp "$package_root/Resources/README.md" "$destination/Contents/Resources/README.md"
cp "$package_root/Resources/AppIcon.icns" "$destination/Contents/Resources/AppIcon.icns"
cp "$repo_root/THIRD_PARTY_NOTICES.md" "$destination/Contents/Resources/THIRD_PARTY_NOTICES.md"
chmod 755 "$destination/Contents/MacOS/ParelloDesktop"
# Sparkle (in-app updates). SwiftPM leaves the framework beside the binary; an app looks in Frameworks.
build_bin="$(swift build --package-path "$package_root" --configuration release --show-bin-path)"
mkdir -p "$destination/Contents/Frameworks"
cp -R "$build_bin/Sparkle.framework" "$destination/Contents/Frameworks/Sparkle.framework"
install_name_tool -add_rpath @executable_path/../Frameworks "$destination/Contents/MacOS/ParelloDesktop" 2>/dev/null
rm -rf "$destination/Contents/Resources/frontend"
cp -R "$repo_root/backend/parello/api/static" "$destination/Contents/Resources/frontend"
python3 - "$repo_root/backend/parello" "$destination/Contents/Resources/backend/parello" <<'PYBACKEND'
import shutil
import sys
from pathlib import Path
source, target = map(Path, sys.argv[1:])
if target.exists():
    shutil.rmtree(target)
shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "static"))
PYBACKEND
if (( standalone )); then
    build_runtime
    build_ffmpeg
    build_ollama
fi
# Ad-hoc signatures change on every build, so macOS forgets Input Monitoring and Accessibility
# each time. A stable identity (PARELLO_SIGN_IDENTITY, else an Apple Development certificate)
# keeps those grants across rebuilds.
sign_identity="${PARELLO_SIGN_IDENTITY:-}"
sign_flags=()
if (( notarize )); then
    # Apple only notarizes Developer ID signatures that carry a secure timestamp.
    sign_flags=(--timestamp)
    if [[ -z "$sign_identity" ]]; then
        sign_identity="$(security find-identity -v -p codesigning 2>/dev/null \
            | awk '/"Developer ID Application:/ {print $2; exit}')"
    fi
fi
if [[ -z "$sign_identity" ]]; then
    sign_identity="$(security find-identity -v -p codesigning 2>/dev/null \
        | awk '/"Apple Development:/ {print $2; exit}')"
fi
if [[ -z "$sign_identity" ]]; then
    echo "Warning: ad-hoc signing; macOS will ask for Input Monitoring and Accessibility again after this build." >&2
    sign_identity="-"
fi
if (( standalone )); then
    # Notarization needs the hardened runtime on every executable, so a standalone build
    # always uses it. --deep does not reach code under Resources: sign those files first.
    mach_o_files "$destination/Contents/Resources/python" "$destination/Contents/Resources/ffmpeg" \
        | xargs -0 -n 40 -P 4 codesign --force --options runtime ${sign_flags[@]+"${sign_flags[@]}"} --sign "$sign_identity" 2>/dev/null
    codesign --force --options runtime ${sign_flags[@]+"${sign_flags[@]}"} --entitlements "$package_root/Resources/python.entitlements" \
        --sign "$sign_identity" "$destination/Contents/Resources/python/bin/python3.12" 2>/dev/null
    # Sparkle's helpers are bundles inside the framework: sign from the inside out, as its docs say.
    sparkle="$destination/Contents/Frameworks/Sparkle.framework"
    for part in Versions/B/XPCServices/Installer.xpc Versions/B/XPCServices/Downloader.xpc \
                Versions/B/Autoupdate Versions/B/Updater.app ""; do
        codesign --force --options runtime --preserve-metadata=entitlements ${sign_flags[@]+"${sign_flags[@]}"} \
            --sign "$sign_identity" "$sparkle/$part"
    done
    codesign --force --options runtime ${sign_flags[@]+"${sign_flags[@]}"} --entitlements "$package_root/Resources/Parello.entitlements" \
        --sign "$sign_identity" "$destination"
else
    codesign --force --deep --sign "$sign_identity" "$destination"
fi
validate_bundle
echo "Built $destination"
write_zip() {
    rm -f "$archive" "$archive.sha256"
    ditto -c -k --keepParent "$(basename "$destination")" "$archive"
    shasum -a 256 "$archive" > "$archive.sha256"
}
notarize_file() {
    echo "Sending $1 to Apple for notarization (usually a few minutes)..."
    # notarytool exits 0 for a rejected upload too, so read the status it reports.
    local result submission
    result="$(xcrun notarytool submit "$1" --keychain-profile "$notary_profile" --wait --output-format json)"
    submission="$(python3 -c 'import json, sys; d = json.loads(sys.argv[1]); print(d.get("id", ""), d.get("status", ""))' "$result")"
    if [[ "${submission#* }" != "Accepted" ]]; then
        echo "Apple did not notarize $1 (status: ${submission#* }). Apple's log:" >&2
        xcrun notarytool log "${submission%% *}" --keychain-profile "$notary_profile" >&2 || true
        exit 1
    fi
}
if (( make_zip )); then
    version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$destination/Contents/Info.plist")"
    archive="Parello-$version.zip"
    cd "$(dirname "$destination")"
    write_zip
    if (( notarize )); then
        notarize_file "$archive"
        # The ticket goes into the app, so the zip is written again from the stapled app.
        xcrun stapler staple "$destination"
        write_zip
        # What a Mac does with the downloaded app on first launch.
        spctl --assess --type execute -vv "$destination"
        echo "Notarized, stapled and accepted by Gatekeeper."
        # The download for people: a disk image with the app next to an Applications shortcut.
        # The zip stays for in-app updates.
        dmg="Parello-$version.dmg"
        staging="$(mktemp -d)"
        ditto "$destination" "$staging/$(basename "$destination")"
        ln -s /Applications "$staging/Applications"
        rm -f "$dmg" "$dmg.sha256"
        hdiutil create -quiet -volname "Parello" -srcfolder "$staging" -format ULMO "$dmg"
        rm -rf "$staging"
        codesign --force --timestamp --sign "$sign_identity" "$dmg"
        notarize_file "$dmg"
        xcrun stapler staple "$dmg"
        spctl --assess --type open --context context:primary-signature -vv "$dmg"
        shasum -a 256 "$dmg" > "$dmg.sha256"
        # The update feed: upload appcast.xml and the zip to the GitHub release "v$version".
        # generate_appcast signs with the private key in the login keychain (account "parello").
        feed="$(mktemp -d)"
        cp "$archive" "$feed/"
        printf '%s\n' "$update_notes" > "$feed/Parello-$version.md"
        "$package_root/.build/artifacts/sparkle/Sparkle/bin/generate_appcast" --account parello --embed-release-notes \
            --download-url-prefix "https://github.com/pierre-achkar/parello/releases/download/v$version/" \
            -o appcast.xml "$feed"
        rm -rf "$feed"
        echo "Wrote $PWD/appcast.xml"
        echo "Wrote $PWD/$dmg ($(du -h "$dmg" | cut -f1 | tr -d ' ')) and $dmg.sha256"
    fi
    echo "Wrote $PWD/$archive ($(du -h "$archive" | cut -f1 | tr -d ' ')) and $archive.sha256"
fi
