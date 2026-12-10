#!/bin/sh
# One command for the live demo: build, run it live on a real model while recording, capture the
# replies to fixtures/live-run.json, render a GIF and an MP4, and check the replay test.
#
#   sh examples/demos/rsi-a/record.sh <out-dir> [--provider=anthropic|chat-completions] [--model=<id>]
#
# The model route comes from the environment of the shell that runs this script. This script never
# reads, prints or writes those values; it only passes the shell's environment on to the demo:
#   anthropic         ANTHROPIC_BASE_URL, and ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN
#   chat-completions  OMEGA_MODEL_BASE_URL, OMEGA_MODEL, and OMEGA_MODEL_API_KEY unless a relay adds
#                     the credential
# The cast records only the demo command and its output; asciinema's header keeps SHELL and TERM.
#
# Needs node 22, pnpm, asciinema (pip install asciinema), agg (github.com/asciinema/agg), ffmpeg, curl
# and unzip or python3 on PATH. The font does not come from the system: DejaVu Sans Mono 2.37 is
# downloaded once, checked against its SHA-256, into .omega/demo-tools/ (ignored by git), and passed to
# agg with --font-dir. AGG_FONT_DIR points agg at another font directory instead.
set -eu
out=${1:?usage: record.sh <out-dir> [--provider=...] [--model=...]}
shift
for flag in "$@"; do
  case "$flag" in --provider=*|--model=*) ;; *) echo "record.sh: unknown flag $flag" >&2; exit 2 ;; esac
done
for bin in node pnpm asciinema agg ffmpeg curl; do
  command -v "$bin" >/dev/null 2>&1 || { echo "record.sh: $bin is not on PATH" >&2; exit 2; }
done
root=$(cd "$(dirname "$0")/../../.." && pwd)
demo=examples/demos/rsi-a
cd "$root"
mkdir -p "$out"
out=$(cd "$out" && pwd)

echo "== 1/5 tools and build"
if [ -z "${AGG_FONT_DIR:-}" ]; then
  tools="$root/.omega/demo-tools"
  AGG_FONT_DIR="$tools/dejavu-fonts-ttf-2.37/ttf"
  if [ ! -f "$AGG_FONT_DIR/DejaVuSansMono.ttf" ]; then
    mkdir -p "$tools"
    zip="$tools/dejavu-fonts-ttf-2.37.zip"
    curl -fsSL -o "$zip" https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.zip
    want=7576310b219e04159d35ff61dd4a4ec4cdba4f35c00e002a136f00e96a908b0a
    got=$( (sha256sum "$zip" 2>/dev/null || shasum -a 256 "$zip") | cut -d' ' -f1)
    [ "$got" = "$want" ] || { echo "record.sh: DejaVu font zip sha256 $got, expected $want" >&2; rm -f "$zip"; exit 1; }
    if command -v unzip >/dev/null 2>&1; then unzip -q -o "$zip" -d "$tools"
    else python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$zip" "$tools"; fi
  fi
fi
test -f "$AGG_FONT_DIR/DejaVuSansMono.ttf" || { echo "record.sh: no DejaVuSansMono.ttf in $AGG_FONT_DIR" >&2; exit 1; }
# The demo runs the built omega CLI (packages/cli/dist/index.js) and imports @omega/core, so it builds
# "@omega/cli..." (the CLI and every workspace package it depends on, @omega/core among them) and nothing
# else. That set includes @omega/studio-ui: @omega/cli depends on @omega/studio, whose
# src/routes/ui-assets.ts imports @omega/studio-ui, so @omega/studio does not compile without it.
# Install and build output go to <out-dir>/build.log; a failure prints its last 40 lines and stops here.
log="$out/build.log"
pnpm install --frozen-lockfile > "$log" 2>&1 || { tail -n 40 "$log" >&2; echo "BUILD-FAILED pnpm-install (full log: $log)" >&2; exit 1; }
build_start=$(date +%s)
if ! pnpm --filter "@omega/cli..." build >> "$log" 2>&1; then
  failed=$(sed -n 's/.*ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL[^@]*\(@[^@ ]*\)@.*/\1/p' "$log" | tail -n 1)
  tail -n 40 "$log" >&2
  echo "BUILD-FAILED ${failed:-@omega/cli} (full log: $log)" >&2
  exit 1
fi
echo "built @omega/cli and its workspace dependencies in $(( $(date +%s) - build_start )) s (log: $log)"
node --import tsx "$demo/demo.ts" --live --check-route "$@"

echo "== 2/5 live run, recorded"
# The demo writes fixtures/live-run.json only when every step passes. asciinema 2 exits 0 whatever the
# recorded command returns, so success is read from a fresh fixture file instead.
# Pacing: --pace holds each printed line for 4 s, and the cast caps any pause at 5 s, so each of the
# ~16 lines stays readable for 4-5 s and the video runs about 65-85 s at normal speed (no speed-up).
stamp="$out/.record-start"
: > "$stamp"
command="node --import tsx $demo/demo.ts --live --pace=4000 $*"
TERM=${TERM:-xterm-256color} asciinema rec --overwrite --quiet --idle-time-limit 5 --cols 150 --rows 24 \
  --title "Omega self-improvement demo (a): improve from a failed trace" \
  --command "sh -c 'echo \"\$ $command\"; exec $command'" \
  "$out/demo.cast"
if [ ! -s "$demo/fixtures/live-run.json" ] || [ ! "$demo/fixtures/live-run.json" -nt "$stamp" ]; then
  echo "record.sh: the live run did not pass every step, so no fixture was written; see $out/demo.cast" >&2
  exit 1
fi
rm -f "$stamp"
cp "$out/demo.cast" "$demo/demo.cast"

echo "== 3/5 render"
agg --font-dir "$AGG_FONT_DIR" --font-family "DejaVu Sans Mono" --font-size 20 --theme monokai --speed 1 --idle-time-limit 5 --last-frame-duration 5 \
  "$out/demo.cast" "$out/rsi-demo-a.gif"
ffmpeg -y -loglevel error -i "$out/rsi-demo-a.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$out/rsi-demo-a.mp4"
seconds=$(ffmpeg -i "$out/rsi-demo-a.mp4" 2>&1 | sed -n 's/.*Duration: \([0-9:.]*\).*/\1/p')
echo "video: $out/rsi-demo-a.mp4 ($seconds)"

echo "== 4/5 replay test"
# The fixture was just written, so the replay test must not skip: a missing fixture fails it.
OMEGA_DEMO_RSI_A_REQUIRE_FIXTURE=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test --test-reporter=dot "$demo/demo.test.ts"

echo "== 5/5 done"
echo "commit: git add $demo/fixtures/live-run.json $demo/demo.cast"
echo "video:  $out/rsi-demo-a.gif $out/rsi-demo-a.mp4"
