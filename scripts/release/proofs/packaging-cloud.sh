#!/usr/bin/env bash
set -euo pipefail
cd "${1:?repository path}"
mkdir -p .omega/packaging-logs
pnpm -r --sort build >.omega/packaging-logs/build.log 2>&1
node packages/cli/scripts/bundle.mjs >.omega/packaging-logs/bundle.log 2>&1
set +e
node --test scripts/release/proofs/packaging-artifacts.test.mjs >.omega/packaging-logs/artifacts.tap 2>&1
result=$?
printf 'artifacts_exit=%s\n' "$result"
exit "$result"
