# Python SDK runtime-child fixture

This is a cloud-only proof fixture for an exported native SDK client. The real
`claude-agent-sdk==0.2.182`, bundled CLI, compiled bridge launcher and Python child
execute. Only the model HTTP response is synthetic. It is not a deployed Studio
proof, a generic dependency-installer proof, or a live-provider evaluation.

## Rebuild the dependency image

Run this recipe on an approved Linux x86-64 cloud worker with Docker, curl,
`sha256sum`, Node and the repository's pnpm available. Do not run it on the local
workstation. Network access is needed during dependency installation only.
Execute the following blocks in the same Bash session from the exact final
checkout being tested. Repository dependencies must already be installed from
the frozen lockfile by the normal runner.

`Dockerfile.sdk` reproduces the original installation procedure. The Node base
below is the digest recorded for `node:22.18.0-bookworm-slim` in the original
proof. The SDK wheel is also hash-pinned. Debian packages and transitive Python
dependencies are not snapshot-locked: this is a reproducible installation recipe,
not a claim of bit-identical image recreation. Record the newly built image ID,
base digest and resolved dependency list for each proof. The old VM-local image
ID is neither required nor an acceptance condition.

```bash
set -euo pipefail
REPO=$(pwd -P)
F=sdks/python/omega_bridge/fixtures/claude-agent-sdk-python
test -f "$REPO/$F/Dockerfile.sdk"
mkdir -p "$REPO/.omega"
O=$(mktemp -d "$REPO/.omega/p4-final-proof.XXXXXX")
C=$(mktemp -d /tmp/p4-sdk-build.XXXXXX)
WHEEL=claude_agent_sdk-0.2.182-py3-none-manylinux_2_17_x86_64.whl
WHEEL_SHA=f15e140913c67f45a5eb09e5793f785a2d05613fc911c14bc3f8d818bedf9d09
BASE=node@sha256:752ea8a2f758c34002a0461bd9f1cee4f9a3c36d48494586f60ffce1fc708e0e
TAG="p4-sdk-proof-$(basename "$O" | tr '[:upper:]' '[:lower:]'):local"
if docker image inspect "$TAG" >/dev/null 2>&1; then
  echo PREEXISTING_P4_IMAGE_REFUSED
  exit 8
fi
cp "$REPO/$F/Dockerfile.sdk" "$C/Dockerfile"
curl --max-time 180 -fsSL -o "$C/$WHEEL" \
  "https://files.pythonhosted.org/packages/c7/02/fea494afaf5a8870217afe29b0e2cabe768375d8770f30742ba92b639dde/$WHEEL"
printf '%s  %s\n' "$WHEEL_SHA" "$C/$WHEEL" | sha256sum -c -
timeout 120 docker pull --platform linux/amd64 "$BASE"
printf '%s\n' "$BASE" > "$O/node-base.txt"
timeout 600 docker build --platform linux/amd64 \
  --build-arg NODE_BASE="$BASE" \
  --label org.omega.proof.sdk=claude-agent-sdk-0.2.182 \
  --label org.omega.proof.wheel="$WHEEL_SHA" \
  --tag "$TAG" "$C"
IMAGE=$(docker image inspect "$TAG" --format '{{.Id}}')
printf '%s\n' "$IMAGE" > "$O/image-id.txt"
printf '%s\n' "$TAG" > "$O/image-tag.txt"
docker image inspect "$IMAGE" --format \
  '{{.Id}} {{index .Config.Labels "org.omega.proof.sdk"}} {{index .Config.Labels "org.omega.proof.wheel"}}' \
  > "$O/image-identity.txt"
grep -Eq "^sha256:[a-f0-9]{64} claude-agent-sdk-0.2.182 $WHEEL_SHA$" \
  "$O/image-identity.txt"
docker run --rm --network none --user 1000:1000 --read-only \
  --cap-drop ALL --security-opt no-new-privileges "$IMAGE" \
  python -I -B -c 'import importlib.metadata; assert importlib.metadata.version("claude-agent-sdk") == "0.2.182"; print("SDK_VERSION=0.2.182")' \
  > "$O/sdk-version.txt"
docker run --rm --network none --user 1000:1000 --read-only \
  --cap-drop ALL --security-opt no-new-privileges "$IMAGE" \
  python -I -B -m pip freeze --all > "$O/installed-dependencies.txt"
```

The fresh build directory contains only this Dockerfile and the verified wheel;
no project source, provider credentials or saved profile is baked into the image.
Keep it separate from executable proof source. The package install may resolve
new transitive versions; compare the retained dependency list when diagnosing a
new result rather than silently treating it as the old environment.

## Final-only runtime command

Privileges: no privileged mode, host namespace or added capabilities. Runtime
uses network `none`, UID/GID `1000:1000`, a read-only root, all capabilities dropped
and no-new-privileges. Writable data and temporary directories are private tmpfs;
project and repository mounts are read-only. The fresh output directory is inside
the private `mktemp` parent above; only its mounted leaf is writable by the
container UID.

Build the selected final checkout, then invoke `model_diagnostic.py` directly.
This is the accepted closed-enum diagnostic wrapper, unchanged from the earlier
runtime proof (SHA256
`a1883442cf2b79858c3ccf33d51f50a43ff59bb846fc8f9eacfc673b813f39d5`).
It calls the current driver's `main()` and records only role/block enums and
counts. It does not install or replace a runtime, bypass hash checks, or require
a RED run or an admission sentinel.

```bash
H=$(git rev-parse HEAD)
printf '%s\n' "$H" > "$O/source-commit.txt"
pnpm --filter '@omega/studio-adapter-bridge...' -r --sort build \
  > "$O/bridge-build.log" 2>&1
test -s "$REPO/packages/studio-adapter-bridge/dist/runtimes.js"
cmp "$REPO/sdks/python/omega_bridge/adapters/claude_agent_sdk.py" \
  "$REPO/packages/studio-adapter-bridge/dist/omega_bridge/adapters/claude_agent_sdk.py"
mkdir "$O/results"
chmod 0777 "$O/results"
N="p4-final-$(basename "$O" | tr '[:upper:]' '[:lower:]')"
existing=$(timeout 20 docker container ls --all --filter "name=^/${N}$" --format '{{.ID}}')
if [ -n "$existing" ]; then
  echo PREEXISTING_P4_CONTAINER_REFUSED
  exit 8
fi
CID=
finish() {
  prior=$?
  trap - EXIT
  clean=0
  if [ -n "$CID" ]; then
    timeout 20 docker rm -f "$CID" > "$O/cleanup.log" 2>&1 || clean=1
  fi
  if ! remaining=$(timeout 20 docker container ls --all --filter "name=^/${N}$" --format '{{.ID}}'); then
    clean=1
  elif [ -n "$remaining" ]; then
    clean=1
  fi
  printf 'CLEANUP_RC=%s\n' "$clean" > "$O/cleanup-result.txt"
  if [ "$prior" = 0 ] && [ "$clean" != 0 ]; then exit 1; fi
  exit "$prior"
}
trap finish EXIT
CID=$(docker create --name "$N" --network none --user 1000:1000 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,uid=1000,gid=1000,mode=0700,size=256m \
  --tmpfs /data:rw,uid=1000,gid=1000,mode=0700,size=512m \
  -e HOME=/data/home \
  -v "$REPO:/repo:ro" -v "$REPO/$F/project:/project:ro" \
  -v "$O/results:/out:rw" -w /project "$IMAGE" \
  python -I -B "/repo/$F/model_diagnostic.py" \
  --driver "/repo/$F/runtime_child_check.py" \
  --launcher /repo/packages/studio-adapter-bridge/dist/runtimes.js \
  --project /project --data-dir /data --out /out/runtime.json)
docker inspect "$CID" --format \
  '{{.Id}} {{.HostConfig.NetworkMode}} {{json .HostConfig.CapDrop}} {{json .HostConfig.SecurityOpt}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' \
  > "$O/container-isolation.txt"
docker start "$CID" > "$O/container-start.txt"
wait_rc=0
timeout 900 docker wait "$CID" > "$O/container-exit.txt" || wait_rc=$?
docker logs "$CID" > "$O/container.log" 2>&1
test "$wait_rc" = 0
test "$(cat "$O/container-exit.txt")" = 0
test -s "$O/results/runtime.json"
test -s "$O/results/model-diagnostic.json"
timeout 20 docker rm -f "$CID" > "$O/cleanup.log" 2>&1
CID=
remaining=$(timeout 20 docker container ls --all --filter "name=^/${N}$" --format '{{.ID}}')
test -z "$remaining"
printf 'CLEANUP_RC=0\n' > "$O/cleanup-result.txt"
trap - EXIT
printf 'P4_FINAL_OUTPUT=%s\n' "$O"
```

The driver starts the model service itself on loopback inside the container.
Do not run a second model server. System-role support applies to the actual CLI's
outbound Messages HTTP body, **not** to accepting system-role input in
`client.query()`. The model fixture excludes system messages from user-turn
counts and marker selection; unknown roles and invalid system placement remain
refused. No real provider key is needed: the driver supplies synthetic test-only
credentials in its isolated child environment.

The driver's exact project, adapter, model and compiled Python asset hashes stay
fail-closed. A mismatch is a failed input binding, not permission to copy an older
runtime or disable the check. The current final-train hash rebind is source-only;
this recipe does not assert that a new train has already passed.

Review the new `runtime.json`, closed `model-diagnostic.json`, actual container
exit and cleanup record together. Runtime acceptance requires all nine named
checks (`INPUTS`, `CHILD_C1`, `CHILD_C2`, `CHILD_C3`, `CHILD_C7`,
`THREAD_ISOLATION`, `MODEL_LOCAL_REQUESTS`, `PROJECT_UNCHANGED`, `CLEANUP`), with
no missing checks. Preserve failed attempts and screen output before reading
logs under the normal evidence-handling rules. An outer runner's exit zero is
not a substitute for these results. Keep the rebuilt image until the owning
proof lane has pulled and checked its outputs, then release only its own
resources.
