#!/usr/bin/env bash
# One command: build, run the demo live against a real model, record its replies to
# fixtures/live-run.json, check the replay, and render the video.
#
#   examples/demos/rsi-d/record.sh <out-dir> [--provider=anthropic|openai-compatible]
#
# The model route comes from the environment. The demo reads these values; this script and the
# recording never print a key or a URL. Set ONE route (the first is used when both are set):
#   OpenAI-compatible chat:  OMEGA_MODEL_BASE_URL  OMEGA_MODEL  [OMEGA_MODEL_API_KEY if the endpoint needs one]
#                            (OMEGA_MODEL is the model id, e.g. deepseek/deepseek-v4.1-flash-1017)
#   Anthropic:               ANTHROPIC_BASE_URL  ANTHROPIC_API_KEY                 (model claude-sonnet-5-5)
#
# Tools on PATH, or named by ASCIINEMA, AGG, FFMPEG: node 22, pnpm, asciinema, agg, ffmpeg, plus git,
# curl and python3. The video font does not come from the system: the script downloads DejaVu Sans
# Mono 2.37 (sha256-checked) into RSI_D_TOOLS_DIR (default ~/.cache/omega-rsi-d) and gives it to agg.
#
# Writes to <out-dir>: rsi-d-live.cast, rsi-d-live.gif, rsi-d-live.mp4, live-run.txt.
# Writes to the repository: examples/demos/rsi-d/fixtures/live-run.json and
# examples/demos/rsi-d/rsi-d-live.cast (commit both).
set -euo pipefail

OUT=${1:?usage: record.sh <out-dir> [--provider=anthropic|openai-compatible]}
PROVIDER_ARG=${2:-}
case "$PROVIDER_ARG" in ""|--provider=anthropic|--provider=openai-compatible) ;; *) echo "unknown argument: $PROVIDER_ARG" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
ASCIINEMA=${ASCIINEMA:-asciinema}
AGG=${AGG:-agg}
FFMPEG=${FFMPEG:-ffmpeg}
PACE_MS=${PACE_MS:-1500}

step() { printf '\n== %s\n' "$*"; }

step "check tools"
missing=()
for tool in node pnpm "$ASCIINEMA" "$AGG" "$FFMPEG" git curl python3; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
if [ ${#missing[@]} -gt 0 ]; then echo "missing tools: ${missing[*]}" >&2; exit 2; fi
node -e 'const [major] = process.versions.node.split(".").map(Number); if (major < 22) { console.error("node 22 or later is needed, found " + process.version); process.exit(2); }'

step "font for the video: DejaVu Sans Mono 2.37"
TOOLS_DIR=${RSI_D_TOOLS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/omega-rsi-d}
FONT_DIR="$TOOLS_DIR/dejavu-fonts-ttf-2.37"
FONT_URL=https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2
FONT_SHA256=fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7
if [ ! -s "$FONT_DIR/DejaVuSansMono.ttf" ]; then
  mkdir -p "$TOOLS_DIR"
  FONT_TAR="$TOOLS_DIR/dejavu-fonts-ttf-2.37.tar.bz2"
  curl -fsSL -o "$FONT_TAR" "$FONT_URL"
  got=$( (command -v sha256sum >/dev/null && sha256sum "$FONT_TAR" || shasum -a 256 "$FONT_TAR") | cut -d' ' -f1)
  if [ "$got" != "$FONT_SHA256" ]; then rm -f "$FONT_TAR"; echo "font archive sha256 mismatch: $got" >&2; exit 1; fi
  # Python's tarfile reads .bz2 without a bzip2 binary; only the four Mono faces are extracted.
  python3 -I - "$FONT_TAR" "$FONT_DIR" <<'PY'
import os, sys, tarfile
archive, dest = sys.argv[1], sys.argv[2]
os.makedirs(dest, exist_ok=True)
with tarfile.open(archive, "r:bz2") as tar:
    for member in tar.getmembers():
        name = os.path.basename(member.name)
        if member.isfile() and member.name.startswith("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono") and name.endswith(".ttf"):
            with tar.extractfile(member) as src, open(os.path.join(dest, name), "wb") as out:
                out.write(src.read())
PY
  rm -f "$FONT_TAR"
fi
test -s "$FONT_DIR/DejaVuSansMono.ttf" || { echo "no DejaVuSansMono.ttf in $FONT_DIR" >&2; exit 1; }

step "install and build @omega/core"
pnpm -C "$REPO" install --frozen-lockfile
pnpm -C "$REPO" --filter "@omega/core..." build

step "check the model route (names only)"
cd "$REPO"
node --import tsx examples/demos/rsi-d/demo.ts --check-route $PROVIDER_ARG

step "live run, recorded by asciinema"
case "$PACE_MS" in ''|*[!0-9]*) echo "PACE_MS must be a whole number of milliseconds" >&2; exit 2 ;; esac
WORK=$(mktemp -d "${TMPDIR:-/tmp}/rsi-d-record.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
INNER="$WORK/inner.sh"
STATUS="$WORK/status"
# A fixture from an earlier run must not pass for this one.
rm -f "$HERE/fixtures/live-run.json"
{
  echo '#!/usr/bin/env bash'
  printf 'cd %q || exit 1\n' "$REPO"
  printf 'echo %q\n' "\$ node --import tsx examples/demos/rsi-d/demo.ts --live${PROVIDER_ARG:+ $PROVIDER_ARG}"
  printf 'node --import tsx examples/demos/rsi-d/demo.ts --live %s --pace=%q\n' "$PROVIDER_ARG" "$PACE_MS"
  printf 'echo $? > %q\n' "$STATUS"
  echo 'sleep 3'
} > "$INNER"
chmod +x "$INNER"
# asciinema 2 exits 0 whatever the recorded command returns, so the status goes through a file.
TERM=xterm-256color "$ASCIINEMA" rec --overwrite --quiet --cols 136 --rows 32 -c "$(printf %q "$INNER")" "$OUT/rsi-d-live.cast"
LIVE_STATUS=$(cat "$STATUS" 2>/dev/null || echo missing)
if [ "$LIVE_STATUS" != 0 ]; then echo "the live run failed (exit status: $LIVE_STATUS); see $OUT/rsi-d-live.cast" >&2; exit 1; fi
test -s "$HERE/fixtures/live-run.json" || { echo "the live run wrote no fixtures/live-run.json" >&2; exit 1; }
node -e '
  const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  require("node:fs").writeFileSync(process.argv[2], r.transcript.join("\n") + "\n");
  console.log(`recorded ${r.exchanges.length} model exchanges (${r.provider}, ${r.model})`);
' "$HERE/fixtures/live-run.json" "$OUT/live-run.txt"
cp "$OUT/rsi-d-live.cast" "$HERE/rsi-d-live.cast"

step "replay test (replays the recording just made)"
(cd "$REPO" && node --import tsx --test examples/demos/rsi-d/demo.test.ts)

step "render the video"
"$AGG" --font-dir "$FONT_DIR" --font-family "DejaVu Sans Mono" --font-size 20 --theme monokai --idle-time-limit 2 --last-frame-duration 4 \
  "$OUT/rsi-d-live.cast" "$OUT/rsi-d-live.gif"
"$FFMPEG" -y -loglevel error -i "$OUT/rsi-d-live.gif" -movflags faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$OUT/rsi-d-live.mp4"
"$FFMPEG" -i "$OUT/rsi-d-live.mp4" 2>&1 | grep -m1 Duration || true

step "done"
echo "video:    $OUT/rsi-d-live.mp4 (and .gif)"
echo "commit:   examples/demos/rsi-d/fixtures/live-run.json examples/demos/rsi-d/rsi-d-live.cast"
