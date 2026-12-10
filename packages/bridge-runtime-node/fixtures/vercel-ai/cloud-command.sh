#!/bin/bash
# One command-list row for existing run-core1d8189bf only; never run on the Mac.
set -euo pipefail
[ "$(uname -s)" = Linux ] || { printf 'P58_FATAL cloud_linux_required\n'; exit 3; }
fixture=packages/bridge-runtime-node/fixtures/vercel-ai
[ -f "$fixture/TEST-MANIFEST-r1.json" ] && [ -f packages/bridge-runtime-node/src/runtime.mjs ]
ref=$(git rev-parse HEAD)
tag="p58-vercel-${ref:0:12}"
printf 'P58_ARM_REF %s\n' "$ref"
printf 'P58_MANIFEST_HOST '; sha256sum "$fixture/TEST-MANIFEST-r1.json"
docker pull node:22.18.0-bookworm-slim
docker image inspect node:22.18.0-bookworm-slim --format 'P58_BASE_IMAGE {{.Id}} {{json .RepoDigests}}'
base=$(docker image inspect node:22.18.0-bookworm-slim --format '{{index .RepoDigests 0}}')
# Send only this fixture tree and actual runtime sources, not the whole repository.
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
mkdir -p "$context/packages/bridge-runtime-node/fixtures"
cp -R packages/bridge-runtime-node/src "$context/packages/bridge-runtime-node/src"
cp -R "$fixture" "$context/$fixture"
docker build --build-arg "NODE_IMAGE=$base" --file "$context/$fixture/Dockerfile" --tag "$tag" "$context"
docker image inspect "$tag" --format 'P58_TEST_IMAGE {{.Id}}'
# No writable host bind, no host /tmp pull: all results and inventory go to kit stdout.
docker run --rm --network none --user 1000:1000 --read-only \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 "$tag"
