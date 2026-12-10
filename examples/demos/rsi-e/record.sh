#!/usr/bin/env bash
# One command for the live demo: build, run --live on a real model while recording it, keep the captured
# replies as the replay fixture, check the replay test, and render the video.
#
#   examples/demos/rsi-e/record.sh <out dir> [--provider=anthropic|openai-compatible]
#
# The model route comes from the environment, by name only (see live-env.sh, which this script sources):
#   OMEGA_MODEL_BASE_URL, OMEGA_MODEL, OMEGA_MODEL_API_KEY   (OpenAI-compatible Chat Completions), or
#   ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY                    (Anthropic Messages, claude-sonnet-5-5).
# Writes: examples/demos/rsi-e/fixtures/live-run.json, examples/demos/rsi-e/demo.cast (commit both),
#         <out dir>/rsi-demo-e.gif, <out dir>/rsi-demo-e.mp4, <out dir>/replay-test.log.
# Needs node 22, pnpm, python3 and curl, and asciinema, agg and ffmpeg on PATH (or ASCIINEMA, AGG, FFMPEG
# set to their paths). The font does not come from the system: DejaVu Sans Mono 2.37 is downloaded once,
# checked against its sha256, and kept in RSI_DEMO_E_TOOLS (default ~/.cache/omega-rsi-demo-e); or set
# AGG_FONT_DIR to a directory that already holds DejaVuSansMono*.ttf.
# The recording shows only the demo command and its output; asciinema keeps only SHELL and TERM from the
# environment in the cast header.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
out="${1:?usage: record.sh <out dir> [--provider=anthropic|openai-compatible]}"
provider_flag="${2:-}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
asciinema="${ASCIINEMA:-asciinema}"; agg="${AGG:-agg}"; ffmpeg="${FFMPEG:-ffmpeg}"
cast="${CAST:-$here/demo.cast}"
for tool in "$asciinema" "$agg" "$ffmpeg" node pnpm python3 curl; do
  command -v "$tool" >/dev/null || { echo "record.sh: $tool not found" >&2; exit 1; }
done

# 0. The font for agg, from a pinned, checksummed download (no system fonts needed).
font_dir="${AGG_FONT_DIR:-}"
if [ -z "$font_dir" ]; then
  tools="${RSI_DEMO_E_TOOLS:-${HOME}/.cache/omega-rsi-demo-e}"
  font_dir="$tools/fonts"
  if [ ! -f "$font_dir/DejaVuSansMono.ttf" ]; then
    mkdir -p "$tools/download" "$font_dir"
    archive="$tools/download/dejavu-fonts-ttf-2.37.tar.bz2"
    curl -fsSL -o "$archive" https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2
    echo "fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7  $archive" | sha256sum -c --quiet - \
      || { echo "record.sh: the DejaVu font archive does not match its sha256" >&2; rm -f "$archive"; exit 1; }
    # Read only the four DejaVuSansMono .ttf members, by name, into the font directory.
    python3 -I -c '
import sys, tarfile, os
archive, dest = sys.argv[1], sys.argv[2]
with tarfile.open(archive, "r:bz2") as tar:
    for member in tar.getmembers():
        name = os.path.basename(member.name)
        if member.isfile() and name.startswith("DejaVuSansMono") and name.endswith(".ttf"):
            with tar.extractfile(member) as src, open(os.path.join(dest, name), "wb") as out:
                out.write(src.read())
' "$archive" "$font_dir"
  fi
fi
[ -f "$font_dir/DejaVuSansMono.ttf" ] || { echo "record.sh: no DejaVuSansMono.ttf in $font_dir" >&2; exit 1; }

# 1. The route: checked by name, never printed.
# shellcheck source=/dev/null
. "$here/live-env.sh"

# 2. Build what the demo imports.
cd "$repo"
[ -d node_modules ] || pnpm install --frozen-lockfile
pnpm --filter '@omega/core...' -r --sort build >"$out/build.log" 2>&1 || { echo "record.sh: build failed, see $out/build.log" >&2; exit 1; }

# 3. The live run, recorded. It saves the replies to fixtures/live-run.json.
fixture="${RSI_DEMO_E_FIXTURE:-$here/fixtures/live-run.json}"
rm -f "$fixture"
command="node --import tsx examples/demos/rsi-e/demo.ts --live${provider_flag:+ $provider_flag}"
"$asciinema" rec --overwrite --cols 120 --rows 40 --idle-time-limit 3 \
  --title "Omega RSI demo e: the agent writes and tests its own tool" --command "$command" "$cast"
[ -f "$fixture" ] || { echo "record.sh: the live run saved no fixture" >&2; exit 1; }

# 4. The replay test on the replies just captured (no network).
if (cd packages/core && npx vitest run ../../examples/demos/rsi-e/demo.test.ts) >"$out/replay-test.log" 2>&1; then
  echo "replay test: passed (see $out/replay-test.log)"
else
  echo "replay test: FAILED (see $out/replay-test.log)" >&2
fi

# 5. The video.
"$agg" --font-dir "$font_dir" --font-family "DejaVu Sans Mono" --font-size 20 --theme monokai \
  --idle-time-limit 3 "$cast" "$out/rsi-demo-e.gif"
"$ffmpeg" -y -loglevel error -i "$out/rsi-demo-e.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$out/rsi-demo-e.mp4"
echo "cast:    $cast"
echo "fixture: $fixture"
echo "gif:     $out/rsi-demo-e.gif"
echo "mp4:     $out/rsi-demo-e.mp4"
