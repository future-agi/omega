#!/usr/bin/env bash
# One command for the live recording of the RSI demo, part b:
#   build -> live run (real model) -> fixtures/live-run.json -> domain check -> replay test -> demo.cast -> GIF -> MP4.
#
#   examples/demos/rsi-b/record.sh <out-dir>
#
# The model comes from the environment. Set ONE of these groups before running (names only shown here):
#   chat-completions  OMEGA_MODEL_BASE_URL, OMEGA_MODEL  [OMEGA_MODEL_API_KEY, unless a relay adds auth]
#   anthropic         ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY  [OMEGA_DEMO_MODEL, default claude-sonnet-5-5]
# chat-completions is used when its two variables are set; OMEGA_DEMO_PROVIDER=anthropic|chat-completions
# picks one explicitly.
#
# Needs Node 22, pnpm (corepack) and python3 on PATH. Installs asciinema 2.4.0 (pip, in a venv) into
# <out-dir>/.tools; uses agg and ffmpeg from PATH, or on Linux x86_64 downloads them there; downloads the
# DejaVu Sans Mono 2.37 font there. agg, ffmpeg and the font are checked against pinned SHA-256 digests. Writes in <out-dir>: demo.cast, demo.gif, demo.mp4, transcript.txt.
# Updates in the checkout: examples/demos/rsi-b/fixtures/live-run.json and examples/demos/rsi-b/demo.cast.
# Never prints, records or writes a key: the recording holds only the demo's own output, and the
# script checks the cast, transcript and fixture for the key's value before it keeps them.
# Never trace: a traced test would print the key.
set +x
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <out-dir>" >&2
  exit 2
fi
OUT=$(mkdir -p "$1" && cd "$1" && pwd)
DEMO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(cd "$DEMO_DIR/../../.." && pwd)
TOOLS="$OUT/.tools"
cd "$REPO"

say() { printf 'record.sh: %s\n' "$*"; }
die() { printf 'record.sh: %s\n' "$*" >&2; exit 1; }

# 1. Route check, by variable name only. Keys are tested by length, never expanded.
: "${ANTHROPIC_API_KEY=}" "${OMEGA_MODEL_API_KEY=}"
provider="${OMEGA_DEMO_PROVIDER:-}"
if [[ -z "$provider" ]]; then
  if [[ -n "${OMEGA_MODEL_BASE_URL:-}" && -n "${OMEGA_MODEL:-}" ]]; then provider=chat-completions
  elif [[ -n "${ANTHROPIC_BASE_URL:-}" ]] && (( ${#ANTHROPIC_API_KEY} > 0 )); then provider=anthropic
  else die "NEEDS-MODEL-ROUTE: set OMEGA_MODEL_BASE_URL + OMEGA_MODEL (+ OMEGA_MODEL_API_KEY), or ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY."
  fi
fi
case "$provider" in
  anthropic) key_var=ANTHROPIC_API_KEY ;;
  chat-completions) key_var=OMEGA_MODEL_API_KEY ;;
  *) die "OMEGA_DEMO_PROVIDER must be anthropic or chat-completions" ;;
esac
if [[ "$provider" == anthropic ]]; then
  [[ -n "${ANTHROPIC_BASE_URL:-}" ]] && (( ${#ANTHROPIC_API_KEY} > 0 )) || die "NEEDS-MODEL-ROUTE: set ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY."
  say "provider: anthropic (omega reads the key from \$ANTHROPIC_API_KEY)"
else
  [[ -n "${OMEGA_MODEL_BASE_URL:-}" && -n "${OMEGA_MODEL:-}" ]] || die "NEEDS-MODEL-ROUTE: set OMEGA_MODEL_BASE_URL and OMEGA_MODEL."
  if (( ${#OMEGA_MODEL_API_KEY} > 0 )); then say "provider: chat-completions, model \$OMEGA_MODEL (omega reads the key from \$OMEGA_MODEL_API_KEY)"
  else say "provider: chat-completions, model \$OMEGA_MODEL, no key variable (the endpoint or relay adds auth)"; fi
fi

# 2. Toolchain and build.
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[[ "$node_major" == 22 ]] || die "needs Node 22 on PATH (found: $(node -v 2>/dev/null || echo none))"
command -v pnpm >/dev/null || die "needs pnpm on PATH (corepack enable)"
say "building the CLI"
pnpm install --frozen-lockfile >"$OUT/build.log" 2>&1 || die "pnpm install failed; see $OUT/build.log"
pnpm --filter "@omega/cli..." build >>"$OUT/build.log" 2>&1 || die "build failed; see $OUT/build.log"

# 3. Recording tools. asciinema is always the pinned 2.4.0 in a venv here (3.x writes another cast
#    format); agg and ffmpeg come from PATH or are downloaded on Linux x86_64.
mkdir -p "$TOOLS"
export PATH="$TOOLS/bin:$PATH"
linux_x64() { [[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]]; }
sha256_ok() { python3 -I -c 'import hashlib,sys; sys.exit(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest() != sys.argv[2])' "$1" "$2"; }
ASCIINEMA="$TOOLS/venv/bin/asciinema"
if [[ "$("$ASCIINEMA" --version 2>/dev/null)" != "asciinema 2.4.0" ]]; then
  say "installing asciinema 2.4.0 into $TOOLS/venv"
  { python3 -m venv "$TOOLS/venv" && "$TOOLS/venv/bin/pip" install -q asciinema==2.4.0; } \
    || die "asciinema install failed (needs python3 with venv and pip)"
fi
if ! command -v agg >/dev/null; then
  linux_x64 || die "install agg 1.9 (https://github.com/asciinema/agg/releases)"
  say "installing agg 1.9.0 into $TOOLS/bin"
  mkdir -p "$TOOLS/bin"
  curl -fsSL -o "$TOOLS/bin/agg" https://github.com/asciinema/agg/releases/download/v1.9.0/agg-x86_64-unknown-linux-gnu \
    || die "agg download failed"
  sha256_ok "$TOOLS/bin/agg" f111e315cd71056b116302342553dd765b7297579ed511f111d0cedb442aeda6 || die "agg digest mismatch"
  chmod +x "$TOOLS/bin/agg"
fi
if ! command -v ffmpeg >/dev/null; then
  linux_x64 || die "install ffmpeg"
  say "installing ffmpeg 7.0.2 (static) into $TOOLS/bin"
  mkdir -p "$TOOLS/bin"
  tarball="$TOOLS/ffmpeg.tar.xz"
  curl -fsSL -o "$tarball" https://johnvansickle.com/ffmpeg/releases/ffmpeg-7.0.2-amd64-static.tar.xz \
    || die "ffmpeg download failed; install ffmpeg"
  sha256_ok "$tarball" abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67 || die "ffmpeg digest mismatch"
  # Python's tarfile, so the host needs no xz.
  python3 -I -c 'import sys, tarfile; open(sys.argv[2], "wb").write(tarfile.open(sys.argv[1], "r:xz").extractfile("ffmpeg-7.0.2-amd64-static/ffmpeg").read())' \
    "$tarball" "$TOOLS/bin/ffmpeg" || die "ffmpeg unpack failed"
  chmod +x "$TOOLS/bin/ffmpeg"
fi

# The video font: DejaVu Sans Mono 2.37, downloaded and checked, so agg never depends on system fonts.
if [[ ! -f "$TOOLS/fonts/DejaVuSansMono.ttf" ]]; then
  say "fetching DejaVu Sans Mono 2.37 into $TOOLS/fonts"
  mkdir -p "$TOOLS/fonts"
  curl -fsSL -o "$TOOLS/dejavu-fonts-ttf-2.37.tar.bz2" \
    https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.tar.bz2
  sha256_ok "$TOOLS/dejavu-fonts-ttf-2.37.tar.bz2" fa9ca4d13871dd122f61258a80d01751d603b4d3ee14095d65453b4e846e17d7 \
    || die "font digest mismatch"
  # Python's tarfile, so the host needs no bzip2.
  python3 -I -c 'import sys, tarfile; t = tarfile.open(sys.argv[1], "r:bz2"); [open(sys.argv[2] + "/" + n.split("/")[-1], "wb").write(t.extractfile(n).read()) for n in ("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono.ttf", "dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono-Bold.ttf")]' \
    "$TOOLS/dejavu-fonts-ttf-2.37.tar.bz2" "$TOOLS/fonts" || die "font unpack failed"
fi
for tool in "$ASCIINEMA" agg ffmpeg; do command -v "$tool" >/dev/null || die "$tool is missing"; done
[[ -f "$TOOLS/fonts/DejaVuSansMono.ttf" ]] || die "the DejaVu Sans Mono font is missing"

# 4. The live run, recorded. Only the demo command's output is recorded: the screen shows the
#    command line and the demo's lines, never the environment. Pauses are capped at 2 s.
say "live run (about 150 model calls; the demo stops at 300)"
# The fixture keeps only what replay needs (see demo.ts stripReply); the live run itself gets every byte.
cast="$OUT/demo.cast"
rm -f "$cast"
# Marks the start of this run, so the domain check below never reads an older run's fixture.
touch "$OUT/.live-run-start"
COLUMNS=120 LINES=16 "$ASCIINEMA" rec --quiet --overwrite --idle-time-limit 2 --cols 120 --rows 16 \
  --title "omega optimize: keep the best instructions only when they clear a bar" \
  --command "bash -c 'printf \"\$ node --import tsx examples/demos/rsi-b/demo.ts --live\\n\"; exec node --import tsx examples/demos/rsi-b/demo.ts --live --provider $provider'" \
  "$cast"

# The transcript: the cast's output with the progress counter erased.
node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").slice(1);
  let text = "";
  for (const line of lines) { const ev = JSON.parse(line); if (ev[1] === "o") text += ev[2]; }
  text = text.replace(/\r\x1b\[K/g, "\n").replace(/\r/g, "").split("\n").filter((l) => l.trim() && !l.startsWith("  ... ")).join("\n");
  require("fs").writeFileSync(process.argv[2], text + "\n");
' "$cast" "$OUT/transcript.txt"
cat "$OUT/transcript.txt"

# 5. Leak check: the key's value must not appear in anything kept. Node reads it from the
#    environment by name, so the value is never printed or put in a command line.
if ! node -e '
  const fs = require("fs");
  const key = process.env[process.argv[1]] ?? "";
  const leaked = process.argv.slice(2).filter((f) => key.length > 0 && fs.existsSync(f) && fs.readFileSync(f, "utf8").includes(key));
  if (leaked.length) { console.error("key value found in: " + leaked.map((f) => require("path").basename(f)).join(", ")); process.exit(1); }
' "$key_var" "$cast" "$OUT/transcript.txt" "$DEMO_DIR/fixtures/live-run.json"; then
  rm -f "$cast" "$OUT/transcript.txt" "$DEMO_DIR/fixtures/live-run.json"
  die "deleted the outputs that held the key"
fi

# 6. Domain check: every hostname and email domain in the model's replies must be a reserved name
#    (it ends in .example, .test or .invalid, or it is localhost), so the committed example never puts an
#    invented contact point on a real company's domain. Each other domain is printed as
#    FIXTURE-DOMAIN-REFUSED <domain>, the fixture leaves the checkout, and nothing is kept. The fixture
#    passes only on the checker's FIXTURE-DOMAINS-OK line, so a check that did not run refuses it too.
fixture="$DEMO_DIR/fixtures/live-run.json"
[[ -f "$fixture" && "$fixture" -nt "$OUT/.live-run-start" ]] || die "this live run wrote no fixture; see $OUT/transcript.txt"
domain_status=0
domain_out=$(node --import tsx "$DEMO_DIR/fixture-domains.ts" "$fixture") || domain_status=$?
[[ -z "$domain_out" ]] || printf '%s\n' "$domain_out"
if (( domain_status != 0 )) || ! grep -q '^FIXTURE-DOMAINS-OK ' <<<"$domain_out"; then
  mv -f "$fixture" "$OUT/live-run.refused.json"
  (( domain_status == 1 )) && die "the model's replies name a domain that is not reserved; moved the fixture to $OUT/live-run.refused.json, nothing kept in the checkout"
  die "the domain check did not finish (exit $domain_status); moved the fixture to $OUT/live-run.refused.json, nothing kept in the checkout"
fi

grep -q "Steps passed: 7/7" "$OUT/transcript.txt" || die "the live run did not pass every step; see $OUT/transcript.txt (fixture kept for inspection)"
cp "$cast" "$DEMO_DIR/demo.cast"

# 7. Replay test on the new recording.
say "replay test"
node --import tsx --test "$DEMO_DIR/demo.test.ts" >"$OUT/replay-test.log" 2>&1 || die "replay test failed; see $OUT/replay-test.log"
grep -E '^# (tests|pass|fail) ' "$OUT/replay-test.log"

# 8. Video: GIF, then MP4, 60-90 s long. agg caps every pause at 1 s (--idle-time-limit 1): while omega
#    runs, the demo writes its call counter only every 20 calls, so a long step shrinks to a few seconds
#    however slow the model is. Then one speed is chosen from the capped length (agg caps pauses, then
#    applies the speed): a cast still longer than 90 s with the 8 s last frame is sped up to about 80 s;
#    a shorter one than 60 s is slowed to about 65 s, so each step line stays on screen long enough to
#    read, but never below speed 0.2 (a pause is at most 5 s); anything in between plays at speed 1.
LAST_FRAME=8
capped=$(node -e '
  const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").slice(1);
  let at = 0, capped = 0;
  for (const line of lines) { const t = JSON.parse(line)[0]; capped += Math.min(t - at, 1); at = t; }
  console.log(capped.toFixed(1));' "$cast")
speed=$(node -e '
  const capped = Number(process.argv[1]), last = Number(process.argv[2]);
  const speed = capped + last > 90 ? capped / (80 - last) : capped + last < 60 ? Math.max(0.2, capped / (65 - last)) : 1;
  console.log(speed.toFixed(2));' "$capped" "$LAST_FRAME")
say "cast lasts ${capped}s with pauses capped at 1 s; rendering at speed ${speed}"
agg --font-dir "$TOOLS/fonts" --font-family "DejaVu Sans Mono" --font-size 22 --idle-time-limit 1 --speed "$speed" \
  --last-frame-duration "$LAST_FRAME" --theme monokai "$cast" "$OUT/demo.gif"
ffmpeg -loglevel error -y -i "$OUT/demo.gif" -movflags +faststart -pix_fmt yuv420p \
  -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" "$OUT/demo.mp4"
video_seconds=$( (ffmpeg -i "$OUT/demo.mp4" 2>&1 || true) | sed -n 's/.*Duration: \([0-9:.]*\).*/\1/p' | awk -F: '{ print $1*3600 + $2*60 + $3 }')
say "video: $OUT/demo.mp4 (${video_seconds}s), $OUT/demo.gif"
if awk -v s="$video_seconds" 'BEGIN { exit !(s < 60 || s > 90) }'; then
  say "WARNING: the video lasts ${video_seconds}s, outside 60-90 s"
fi

say "done. To commit the recording:"
say "  git add examples/demos/rsi-b/fixtures/live-run.json examples/demos/rsi-b/demo.cast"
