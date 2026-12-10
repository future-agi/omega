#!/bin/sh
# One command for the journey video: build, run the five steps live on a real model while asciinema
# records them, capture the replies to fixtures/live-run.json, check the fixture's domains, run the replay
# test, and render a GIF (agg, pinned font) and an MP4 (ffmpeg).
#
#   sh examples/demos/rsi-journey/record.sh <out-dir> [--provider=anthropic|chat-completions] [--model=<id>]
#   sh examples/demos/rsi-journey/record.sh <out-dir> --stub     # keyless rehearsal on the local stub
#   OMEGA_CONSOLE_REPO=<console checkout> sh examples/demos/rsi-journey/record.sh <out-dir> --console [--stub]
#
# The model route comes from the environment of the shell that runs this script (variable NAMES only;
# this script never reads, prints or writes their values):
#   chat-completions  OMEGA_MODEL_BASE_URL, OMEGA_MODEL, and OMEGA_MODEL_API_KEY unless a relay adds it
#   anthropic         ANTHROPIC_BASE_URL, and ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN
# --stub runs the same pipeline against stub-model.ts (a scripted local server, not a model). Its fixture
# and cast go to <out-dir> only and are never copied into the repository.
#
# --console records the take in serve mode (serve-mode.ts): it writes the serve project (serve-project.ts) to
# <out-dir>/serve-project, starts `omega serve` on it (127.0.0.1, a free port, a token file it creates in
# <out-dir>/serve/, no model key), and runs the journey with OMEGA_JOURNEY_SERVE=1, OMEGA_RUNS_SERVER and
# OMEGA_RUNS_TOKEN_FILE, so every agent run of the measurements and of step 5's held-out replays is a run on that
# server (step 4's forging run stays in this process; steps 2 and 3 run omega CLI commands as before). After the CLI take, when OMEGA_CONSOLE_REPO
# names an Omega Console checkout, console-walk.ts installs Chromium (into PLAYWRIGHT_BROWSERS_PATH, or $HOME/.cache/ms-playwright
# when that is unset or not writable; one line says which), builds Console there, serves it with vite preview
# (OMEGA_CORE_SERVER_URL, OMEGA_CORE_SERVER_TOKEN_FILE, and OMEGA_CORE_SERVER_OPERATOR_KEY_FILE: a temporary random
# operator key), signs in with the Console auth fixture, and walks /console#/core-runs with Playwright, video
# on, opening one v0 run and one v1 run by the run ids the take wrote to <out-dir>/served-runs.json, into
# <out-dir>/console-walk.mp4. The Core token stays with vite preview's proxy; the page never gets it. Then it stops everything. Its fixture stays in <out-dir> (its lines name the
# server), so the replay test and the copy into the repository are skipped.
#
# Needs node 22, pnpm, asciinema, agg, ffmpeg, curl, and unzip or python3. ASCIINEMA, AGG and FFMPEG may
# name the binaries. The font is DejaVu Sans Mono 2.37, downloaded once into .omega/demo-tools/ (ignored
# by git) and checked against its SHA-256; AGG_FONT_DIR points agg at another font directory instead.
set -eu
out=${1:?usage: record.sh <out-dir> [--provider=...] [--model=...] [--stub]}
shift
stub=0
console=0
flags=""
for flag in "$@"; do
  case "$flag" in
    --stub) stub=1 ;;
    --console) console=1 ;;
    --provider=*|--model=*) flags="$flags $flag" ;;
    *) echo "record.sh: unknown flag $flag" >&2; exit 2 ;;
  esac
done
ASCIINEMA=${ASCIINEMA:-asciinema}
AGG=${AGG:-agg}
FFMPEG=${FFMPEG:-ffmpeg}
for bin in node pnpm "$ASCIINEMA" "$AGG" "$FFMPEG" curl; do
  command -v "$bin" >/dev/null 2>&1 || { echo "record.sh: $bin is not on PATH" >&2; exit 2; }
done
root=$(cd "$(dirname "$0")/../../.." && pwd)
demo=examples/demos/rsi-journey
cd "$root"
mkdir -p "$out"
out=$(cd "$out" && pwd)
# Lines name <out-dir> files relative to the repository (or ~/), never by an absolute path: an absolute path shows
# a machine's volume and home directory names. The commands below still get the absolute paths.
case "$out" in
  "$root") out_shown=. ;;
  "$root"/*) out_shown=${out#"$root"/} ;;
  "${HOME:-/nonexistent}"/*) out_shown="~/${out#"$HOME"/}" ;;
  *) out_shown="<out-dir>" ;;
esac

echo "== 1/6 tools and build"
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
pnpm install --frozen-lockfile > "$log" 2>&1 || { tail -n 40 "$log" >&2; echo "BUILD-FAILED pnpm-install (full log: $out_shown/build.log)" >&2; exit 1; }
build_start=$(date +%s)
if ! pnpm --filter "@omega/cli..." build >> "$log" 2>&1; then
  failed=$(sed -n 's/.*ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL[^@]*\(@[^@ ]*\)@.*/\1/p' "$log" | tail -n 1)
  tail -n 40 "$log" >&2
  echo "BUILD-FAILED ${failed:-@omega/cli} (full log: $out_shown/build.log)" >&2
  exit 1
fi
echo "built @omega/cli and its workspace dependencies in $(( $(date +%s) - build_start )) s (log: $out_shown/build.log)"

stub_pid=""
serve_pid=""
# (d) everything this script started stops when it exits.
cleanup() {
  for pid in $stub_pid $serve_pid; do kill "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM
if [ "$stub" = 1 ]; then
  fixture="$out/stub-fixture.json"
  node --import tsx "$demo/stub-model.ts" > "$out/stub.url" &
  stub_pid=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$out/stub.url" ] && break; sleep 1; done
  OMEGA_MODEL_BASE_URL=$(cat "$out/stub.url")
  OMEGA_MODEL="stub-model"
  export OMEGA_MODEL_BASE_URL OMEGA_MODEL
  flags=" --provider=chat-completions"
else
  # The live fixture is written to <out-dir> first and copied into the repository only after the domain
  # check and the replay test pass, so a failed check never leaves an unverified fixture in the worktree.
  fixture="$out/live-run.json"
fi
if [ "$console" = 1 ]; then
  # (a) a local omega serve for the take: loopback, a free port, a token file it creates; no model key.
  fixture="$out/console-fixture.json"
  rm -rf "$out/serve"
  node --import tsx "$demo/serve-project.ts" "$out/serve-project"
  node packages/cli/dist/index.js serve --project "$out/serve-project" --host 127.0.0.1 --port 0 \
    --store "$out/serve/studio.sqlite" --token-file "$out/serve/token" --create-token-file > "$out/serve.log" 2>&1 &
  serve_pid=$!
  serve_url=""
  for _ in $(seq 1 60); do
    serve_url=$(sed -n 's/^  URL     \(http:\/\/127\.0\.0\.1:[0-9]*\).*/\1/p' "$out/serve.log")
    [ -n "$serve_url" ] && break
    sleep 1
  done
  [ -n "$serve_url" ] || { cat "$out/serve.log" >&2; echo "record.sh: omega serve did not start (log: $out_shown/serve.log)" >&2; exit 1; }
  echo "omega serve at $serve_url (project $out_shown/serve-project, token file $out_shown/serve/token, log $out_shown/serve.log)"
  # (b) the journey in serve mode.
  OMEGA_JOURNEY_SERVE=1
  OMEGA_RUNS_SERVER=$serve_url
  OMEGA_RUNS_TOKEN_FILE="$out/serve/token"
  export OMEGA_JOURNEY_SERVE OMEGA_RUNS_SERVER OMEGA_RUNS_TOKEN_FILE
fi
# shellcheck disable=SC2086
node --import tsx "$demo/demo.ts" --live --check-route $flags

echo "== 2/6 live run, recorded"
# The demo writes the fixture only when every step passes. asciinema exits 0 whatever the recorded command
# returns, so success is read from a fresh fixture file. Pacing (PACE ms per line, captions 1.5x): each
# step's RESULT and next: lines are held together for 8 s (demo.ts RESULT_HOLD_MS); a wait of over 5 s prints
# a progress line on the terminal; the cast and the GIF cap any pause at 8 s (IDLE), so the 8 s holds stay
# whole and only longer silences are shortened. No speed-up. PACE 1000: about 160 paced line-seconds, 5 holds
# of 8 s and a few capped model waits come to about 4.5 minutes (the 110f7f92 take: 8:02 at --pace=3000).
PACE=${PACE:-1000}
IDLE=8
stamp="$out/.record-start"
: > "$stamp"
runs_flag=""
# A serve-mode take keeps the runs it created (run id, entry, title) for the Console walk; the screen does not show the flag.
if [ "$console" = 1 ]; then runs_flag=" --runs-file=$out/served-runs.json"; fi
command="node --import tsx $demo/demo.ts --live --pace=$PACE --fixture=$fixture$flags$runs_flag"
shown="node --import tsx $demo/demo.ts --live --pace=$PACE$flags"
TERM=${TERM:-xterm-256color} "$ASCIINEMA" rec --overwrite --quiet --idle-time-limit "$IDLE" --cols 140 --rows 30 \
  --title "Omega self-improvement: one agent, five steps" \
  --command "sh -c 'echo \"\$ $shown\"; exec $command'" \
  "$out/journey.cast"
if [ ! -s "$fixture" ] || [ ! "$fixture" -nt "$stamp" ]; then
  echo "record.sh: the live run did not pass every step, so no fixture was written; see $out_shown/journey.cast" >&2
  exit 1
fi
rm -f "$stamp"

echo "== 3/6 fixture domain check"
domains=$(node --import tsx "$demo/fixture-domains.ts" "$fixture" || true)
echo "$domains"
case "$domains" in
  FIXTURE-DOMAINS-OK*) ;;
  *) echo "record.sh: the fixture names a domain outside .example/.test/.invalid/localhost; not kept" >&2
     exit 1 ;;
esac

echo "== 4/6 replay test"
if [ "$console" = 1 ]; then
  echo "skipped: a serve-mode take prints its server's address, which a replay does not; the fixture stays in $out_shown/$(basename "$fixture")"
else
  # The fixture was just written, so the replay test must not skip it.
  OMEGA_DEMO_RSI_JOURNEY_FIXTURE="$fixture" OMEGA_DEMO_RSI_JOURNEY_REQUIRE_FIXTURE=1 \
    node --import tsx --import ./examples/docs/_shared/preload.ts --test --test-reporter=dot "$demo/demo.test.ts"
fi

echo "== 5/6 render"
"$AGG" --font-dir "$AGG_FONT_DIR" --font-family "DejaVu Sans Mono" --font-size 18 --theme monokai --speed 1 --idle-time-limit "$IDLE" --last-frame-duration 8 \
  "$out/journey.cast" "$out/rsi-journey.gif"
"$FFMPEG" -y -loglevel error -i "$out/rsi-journey.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$out/rsi-journey.mp4"
seconds=$("$FFMPEG" -i "$out/rsi-journey.mp4" 2>&1 | sed -n 's/.*Duration: \([0-9:.]*\).*/\1/p')
echo "video: $out_shown/rsi-journey.mp4 ($seconds)"

if [ "$console" = 1 ]; then
  # (c) the Console walk, when a Console checkout is named.
  if [ -n "${OMEGA_CONSOLE_REPO:-}" ]; then
    echo "== console walk: Omega Console from OMEGA_CONSOLE_REPO ($(basename "$OMEGA_CONSOLE_REPO")) on $serve_url"
    # The walk opens one v0 run and one v1 run by run id, from the runs the take recorded.
    v0_run=$(node --import tsx "$demo/console-walk.ts" --run-id v0 "$out/served-runs.json") || { echo "record.sh: no v0 run in $out_shown/served-runs.json" >&2; exit 1; }
    v1_run=$(node --import tsx "$demo/console-walk.ts" --run-id v1 "$out/served-runs.json") || { echo "record.sh: no v1 run in $out_shown/served-runs.json" >&2; exit 1; }
    echo "console walk: v0 run $v0_run, v1 run $v1_run"
    # Playwright installs and launches Chromium from PLAYWRIGHT_BROWSERS_PATH; when it is unset or not writable
    # (the rig image's /opt/ms-playwright), $HOME/.cache/ms-playwright (created). One line on stderr says which.
    PLAYWRIGHT_BROWSERS_PATH=$(node --import tsx "$demo/console-walk.ts" --browsers-path) || { echo "record.sh: no writable Playwright browsers directory" >&2; exit 1; }
    export PLAYWRIGHT_BROWSERS_PATH
    node --import tsx "$demo/console-walk.ts" "$out" "$serve_url" "$out/serve/token" "$v0_run" "$v1_run"
  else
    echo "console walk skipped: OMEGA_CONSOLE_REPO is not set (set it to a Console checkout to record $out_shown/console-walk.mp4)"
  fi
fi

echo "== 6/6 done"
if [ "$console" = 1 ]; then
  echo "console take: $out_shown/$(basename "$fixture") and $out_shown/journey.cast stay out of the repository; the runs are in $out_shown/serve/studio.sqlite"
elif [ "$stub" = 1 ]; then
  echo "stub rehearsal: $out_shown/stub-fixture.json and $out_shown/journey.cast stay out of the repository"
else
  mkdir -p "$demo/fixtures"
  cp "$fixture" "$demo/fixtures/live-run.json"
  cp "$out/journey.cast" "$demo/journey.cast"
  echo "commit: git add $demo/fixtures/live-run.json $demo/journey.cast"
fi
echo "video:  $out_shown/rsi-journey.gif $out_shown/rsi-journey.mp4"
