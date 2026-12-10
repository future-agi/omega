#!/bin/sh
# Build the computer-use desktop image quietly. It says on stderr that the build has started, prints a one-line heartbeat on stderr every
# OMEGA_BUILD_HEARTBEAT_SECONDS (default 10) while docker builds, then prints on stdout what was built and what to run next.
#
#   sh docker/computer-use/build.sh [tag]     (default tag: omega-computer-use:local)
#
# A failed build exits non-zero with docker's own error.
set -eu

tag="${1:-omega-computer-use:local}"
# The exact reference docker builds: a name with no tag is name:latest.
case "${tag##*/}" in
  *:*|*@*) ref="$tag" ;;
  *) ref="$tag:latest" ;;
esac
echo "Building $tag (about a minute on first build)" >&2
docker build -q -t "$tag" "$(dirname "$0")" >/dev/null &
build=$!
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
    echo "Still building $tag ($((ticks / 5)) s)" >&2
  fi
done
wait "$build"
size="$(docker image ls --format '{{.Size}}' "$ref" | head -n 1 | sed 's/^\([0-9.]*\)\([A-Za-z]\)/\1 \2/')"
if [ -z "$size" ]; then
  echo "build.sh: docker built $tag but does not list it; check that the builder loads images into the local image store" >&2
  exit 1
fi
echo "Built $tag ($size)"
if [ "$tag" = "omega-computer-use:local" ]; then
  echo "Next: run the example, npx tsx examples/docs/integrations/tools/computer-use/machine-desktop.ts"
else
  echo "Next: run the example with this image: in examples/docs/integrations/tools/computer-use/machine-desktop.ts, call createMachineDesktop({ image: \"$tag\" }); its default image is omega-computer-use:local"
fi
