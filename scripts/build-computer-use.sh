#!/bin/sh
# Build the computer-use provider and the workspace packages it depends on.
# pnpm's own output goes to a private temporary log: a heartbeat shows the build is working,
# the log is removed on success and kept (with its path printed) on failure.
set -u
echo "Building the computer-use provider and what it depends on (about a minute on first build)"
# pnpm 10 skips esbuild's postinstall unless it is approved, and says so in a box that looks like a problem.
# Explain it once when a package's bin/esbuild is still the install stub (it starts with "#!") or is missing.
note=
for dir in node_modules/.pnpm/esbuild@*/node_modules/esbuild; do
  [ -d "$dir" ] || continue
  if [ ! -f "$dir/bin/esbuild" ] || [ "$(head -c 2 "$dir/bin/esbuild")" = "#!" ]; then note=1; fi
done
if [ -n "$note" ]; then
  echo "Note: pnpm's 'Ignored build scripts: esbuild' message is safe to ignore; esbuild ships a prebuilt binary."
fi
umask 077
log="$(mktemp "${TMPDIR:-/tmp}/omega-build-computer-use.XXXXXX")" || {
  echo "build-computer-use.sh: could not create a temporary log file" >&2
  exit 1
}
pnpm --filter "@omega/computer-use-provider..." build > "$log" 2>&1 &
build=$!
trap 'kill "$build" 2>/dev/null; rm -f "$log"; exit 130' INT TERM HUP
interval="${OMEGA_BUILD_HEARTBEAT_SECONDS:-10}"
case "$interval" in
  ''|*[!0-9]*|0) interval=10 ;;
esac
ticks=0
while kill -0 "$build" 2>/dev/null; do
  sleep 0.2
  ticks=$((ticks + 1))
  # Five ticks make a second.
  if [ $((ticks % (interval * 5))) -eq 0 ] && kill -0 "$build" 2>/dev/null; then
    echo "Still building the computer-use provider ($((ticks / 5)) s)" >&2
  fi
done
if wait "$build"; then
  rm -f "$log"
  echo "Built. Next: sh docker/computer-use/build.sh"
else
  tail -n 40 "$log"
  echo "Build failed; the full log is $log"
  exit 1
fi
