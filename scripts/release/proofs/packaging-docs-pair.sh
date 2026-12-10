#!/usr/bin/env bash
set -u
root=${1:?repository path}
base=${2:?baseline commit}
logs="$root/.omega/packaging-logs"
export NODE_OPTIONS="--require=$root/scripts/release/proofs/loopback-only.cjs"
baseline=$(mktemp -d /tmp/omega-packaging-docs-base.XXXXXX)
git -C "$root" archive "$base" | tar -xf - -C "$baseline"
ln -s "$root/node_modules" "$baseline/node_modules"
for dir in "$root"/packages/*; do
  name=${dir##*/}
  if [ -d "$dir/node_modules" ]; then ln -s "$dir/node_modules" "$baseline/packages/$name/node_modules"; fi
done
for label in base head; do
  if [ "$label" = base ]; then cd "$baseline"; else cd "$root"; fi
  pnpm docs:check >"$logs/$label-docs-check.log" 2>&1
  printf '%s-docs-check=%s\n' "$label" "$?" >>"$logs/status.txt"
  node scripts/check-public-docs.mjs --only citation,citation-lock --json >"$logs/$label-citations.json" 2>"$logs/$label-citations.err"
  printf '%s-citations=%s\n' "$label" "$?" >>"$logs/status.txt"
  node scripts/check-public-docs.mjs --only page-meta,prose --json >"$logs/$label-budgets.json" 2>"$logs/$label-budgets.err"
  printf '%s-budgets=%s\n' "$label" "$?" >>"$logs/status.txt"
done
