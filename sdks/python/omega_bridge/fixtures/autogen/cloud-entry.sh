#!/bin/bash
# One CORE_CMDS line in the EXISTING run-core.sh. Never execute on the Mac.
# No cloud dispatch, git writes, dependency fetches at test time, or replacement rig.
set -euo pipefail
ROOT=$(pwd -P)
FIXTURE="$ROOT/sdks/python/omega_bridge/fixtures/autogen"
SHA=$(git rev-parse HEAD)
OUT="$ROOT/p53-autogen-out"
[ -f "$FIXTURE/TEST-MANIFEST-r1.json" ] || { echo 'P53_STOP fixture missing'; exit 3; }
[ -n "${CORE_BASE:-}" ] || { echo 'P53_STOP tests-only CORE_BASE must be supplied'; exit 3; }
[ ! -e "$OUT" ] || { echo 'P53_STOP evidence directory already exists'; exit 3; }
MODE=final
[ "$SHA" != "$CORE_BASE" ] || MODE=base
UID_RUN=$(id -u)
GID_RUN=$(id -g)
if [ "$UID_RUN" = 0 ]; then UID_RUN=65532; GID_RUN=65532; fi
mkdir -m 700 "$OUT"
if [ "$(id -u)" = 0 ]; then chown "$UID_RUN:$GID_RUN" "$OUT"; fi
IMAGE="p53-autogen:$SHA"
echo "P53_ARM mode=$MODE commit=$SHA"
docker build --file "$FIXTURE/Dockerfile" --tag "$IMAGE" "$ROOT/sdks/python"
docker image inspect --format 'P53_IMAGE {{.Id}}' "$IMAGE"
# The fixture is read-only; evidence/HOME live in container-owned tmpfs and stdout.
# No host-output bind, credentials, Docker socket, host network or added capabilities.
set +e
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$UID_RUN:$GID_RUN" \
  --pids-limit 128 --memory 1g --cpus 2 \
  --tmpfs "/tmp:rw,nosuid,nodev,noexec,mode=700,uid=$UID_RUN,gid=$GID_RUN,size=64m" \
  --mount "type=bind,src=$FIXTURE,dst=/fixture,readonly" \
  --env P53_OUTPUT=/tmp/p53-evidence --env "P53_EXPECTATION=$MODE" \
  --env HOME=/tmp/p53-evidence --env TMPDIR=/tmp --workdir /tmp \
  "$IMAGE" 2>&1 | tee "$OUT/container.log"
RC=${PIPESTATUS[0]}
set -e
echo "P53_EXIT mode=$MODE test_rc=$RC"
exit "$RC"
