#!/usr/bin/env bash
set -u
cd "${1:?repository path}"
mkdir -p .omega/packaging-logs
: >.omega/packaging-logs/status.txt
export NODE_OPTIONS="--require=$PWD/scripts/release/proofs/loopback-only.cjs"
run_gate() {
  local name=$1; shift
  "$@" >".omega/packaging-logs/$name.log" 2>&1
  local code=$?
  printf '%s=%s\n' "$name" "$code" | tee -a .omega/packaging-logs/status.txt
}
run_gate build pnpm -r --sort build
run_gate bundle node packages/cli/scripts/bundle.mjs
run_gate unit node --test scripts/release/third-party-notices.test.mjs scripts/release/package-content.test.mjs scripts/release/stage-npm.test.mjs scripts/release/load-sites.test.mjs scripts/dist-publish.test.mjs
run_gate linked-bins node --test scripts/release/proofs/adapter-linked-bins.test.mjs
run_gate artifacts node --test scripts/release/proofs/packaging-artifacts.test.mjs
run_gate install node scripts/release/proofs/packaging-install.mjs
run_gate audit-command pnpm --filter @omega/cli exec vitest run src/memory-audit-global-command.test.ts --exclude '**/*.live.test.ts'
run_gate docs-check pnpm docs:check
run_gate citations node scripts/check-public-docs.mjs --only citation,citation-lock
run_gate generated pnpm docs:generated-check
run_gate diff-check git diff --check
printf 'conflict-markers\n' >>.omega/packaging-logs/status.txt
if git grep -n -E '^(<<<<<<< |=======|>>>>>>> )' -- '*.ts' '*.mjs' '*.md' >.omega/packaging-logs/conflicts.log; then printf 'conflicts=1\n' >>.omega/packaging-logs/status.txt; else printf 'conflicts=0\n' >>.omega/packaging-logs/status.txt; fi
git status --porcelain >.omega/packaging-logs/git-status.txt
if grep -Eq '^(build|bundle|unit|linked-bins|artifacts|install|audit-command|generated|diff-check|conflicts)=[1-9]' .omega/packaging-logs/status.txt; then exit 1; fi
