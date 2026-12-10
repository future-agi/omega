#!/usr/bin/env bash
# VM-only CORE_CMDS entry; SDK execution requires a pre-provisioned interpreter.
set -euo pipefail
repo=${1:?tested repository}
: "${CREWAI_PROOF_REPO:?original job cwd required}"
: "${CREWAI_PROOF_PY:?provisioned venv interpreter required}"
: "${CREWAI_PROOF_OUT:?original job cwd output required}"
: "${CORE_BASE:?exact tests-only RED required}"
cd "$repo" || exit 2
commit=$(git rev-parse HEAD)
# RED is the frozen tests-only baseline; refresh HEAD only with registry changes.
registry_red=4d77cf5e76db0c15df5eb99730625665acd0f3db4af5ac8a5cf064d9e3efdbcf
registry_head=32c22ab3c58594329ff8aec734d54da77e3a763d758ad2fe80d6ceb6b6a2e3e7
bootstrap_red=d0f38d624cdfa76f64f981832d6bc2435be6ddfec163f31e92c550aede8d6bc2
bootstrap_head=f30ba2aa8441509ba8b8c1a35f39b89fd55456898a2da38295d2db6563e6d43e
if [ "$commit" = "$CORE_BASE" ]; then
  arm=RED
  registry_sha256=$registry_red
  bootstrap_sha256=$bootstrap_red
else
  arm=HEAD
  registry_sha256=$registry_head
  bootstrap_sha256=$bootstrap_head
fi
here="$CREWAI_PROOF_REPO/sdks/python/omega_bridge/fixtures/crewai"
output="$CREWAI_PROOF_OUT/$commit/$arm"
mkdir -p "$CREWAI_PROOF_OUT/$commit"
mkdir "$output"
mkdir "$output/raw"
finish() {
  rc=$?
  printf '{"returncode":%s,"tested_commit":"%s","arm":"%s","environment":"direct VM venv","image_size":"N/A"}\n' "$rc" "$commit" "$arm" > "$output/wrapper.json"
}
trap finish EXIT
(cd "$here" && sha256sum -c official-files.sha256) > "$output/raw/official-input-check.log" 2>&1
pnpm -r --sort --workspace-concurrency=1 --filter '@omega/studio-adapter-bridge...' build > "$output/raw/build.log" 2>&1
bridge="$PWD/packages/studio-adapter-bridge/dist/omega_bridge"
printf '%s  %s\n' "$bootstrap_sha256" "$bridge/bootstrap.py" "$registry_sha256" "$bridge/registry.py" | sha256sum -c - > "$output/raw/built-runtime-check.log"
mkdir -p "$bridge/fixtures/crewai"
cp "$here/test_crewai_adapter.py" "$bridge/fixtures/crewai/test_crewai_adapter.py"
if [ "$arm" = HEAD ]; then
  cmp sdks/python/omega_bridge/adapters/crewai.py "$bridge/adapters/crewai.py"
else
  test ! -e "$bridge/adapters/crewai.py"
fi
(cd "$bridge" && sha256sum __init__.py bootstrap.py registry.py adapters/*.py fixtures/crewai/test_crewai_adapter.py) > "$output/tested-bridge.sha256"
mkdir -p "$CREWAI_PROOF_REPO/.omega/crewai-venv-proof"
work=$(mktemp -d "$CREWAI_PROOF_REPO/.omega/crewai-venv-proof/$arm.XXXXXX")
mkdir "$work/home" "$work/tmp"
: > "$output/network-denials.jsonl"
env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME="$work/home" TMPDIR="$work/tmp" CREWAI_NETWORK_AUDIT="$output/network-denials.jsonl" CREWAI_DISABLE_VERSION_CHECK=1 \
  "$CREWAI_PROOF_PY" -I -B "$here/proof.py" parent --bridge "$bridge" --fixture "$here/quickstart" \
  --out "$output" --work "$work/runtime" --commit "$commit" --arm "$arm" > "$output/raw/proof.log" 2>&1
