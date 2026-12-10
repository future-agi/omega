#!/bin/sh
# One command: build, run the part-f demo live, record its replies, and render the video.
#   sh examples/demos/rsi-f/record.sh <out-dir>
# It installs the workspace, builds @omega/core and what it needs, records the --live run as
# examples/demos/rsi-f/demo.cast (which also writes fixtures/live-run.json), replays that fixture
# through demo.test.ts, and renders <out-dir>/rsi-demo-f.gif and <out-dir>/rsi-demo-f.mp4.
#
# Set the provider variables in your shell first, for example by sourcing a file that is not part of
# the recording (see README.md for the names). The cast holds the terminal output only, plus SHELL and
# TERM; the demo prints no variable's value. Needs node 22, pnpm, asciinema, agg and ffmpeg on PATH.
# AGG_FONT_DIR names a folder with a monospace font when the system has none.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
out=${1:?usage: record.sh <out-dir>}
for tool in node pnpm asciinema agg ffmpeg; do
  command -v "$tool" >/dev/null 2>&1 || { echo "record.sh: $tool is not on PATH" >&2; exit 2; }
done
mkdir -p "$out"
cd "$repo"
echo "record.sh: building @omega/core"
pnpm install --frozen-lockfile >/dev/null
pnpm --filter '@omega/core...' -r --sort build >/dev/null
cmd="node --import tsx examples/demos/rsi-f/demo.ts --live"
echo "record.sh: recording the live run"
# A stale fixture must not stand in for this run: the demo writes a new one only when every step passes.
rm -f "$here/fixtures/live-run.json"
asciinema rec -q --overwrite --cols 150 --rows 24 --title "Omega learning loop (RSI demo, part f)" \
  -c "printf '%s\n\n' '\$ $cmd'; $cmd; status=\$?; sleep 3; exit \$status" "$here/demo.cast"
# asciinema does not pass the demo's exit status on; the test below fails when no fixture was written.
echo "record.sh: replaying the recorded run"
node --import tsx --test examples/demos/rsi-f/demo.test.ts >/dev/null
agg ${AGG_FONT_DIR:+--font-dir "$AGG_FONT_DIR"} --font-family "JetBrains Mono,DejaVu Sans Mono" --font-size 22 \
  --idle-time-limit 6 --last-frame-duration 6 "$here/demo.cast" "$out/rsi-demo-f.gif"
ffmpeg -loglevel error -y -i "$out/rsi-demo-f.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$out/rsi-demo-f.mp4"
echo "cast: $here/demo.cast"
echo "fixture: $here/fixtures/live-run.json"
echo "video: $out/rsi-demo-f.gif, $out/rsi-demo-f.mp4"
