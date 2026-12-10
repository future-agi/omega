#!/usr/bin/env bash
# Run the existing citation healer against B2 plus the source change: shallow candidate blame
# cannot recover the old source lines, whereas this isolated B2 worktree gives it the exact diff.
set -euo pipefail
root=${1:?repository path}
base=dbde7c9832018569fd3b01f761b4cf63fbbda955
scratch=$(mktemp -d /tmp/omega-packaging-regen.XXXXXX)
git -C "$root" worktree add --detach "$scratch/tree" "$base"
cp "$root/packages/bench/src/memory-eval-cli.ts" "$scratch/tree/packages/bench/src/memory-eval-cli.ts"
node "$scratch/tree/scripts/docs/heal-citations.mjs" --root "$scratch/tree" --paths docs/public-docs/memory/evaluation.md --fix >"$root/.omega/packaging-logs/citation-regen.log"
git -C "$scratch/tree" diff -- docs/public-docs/memory/evaluation.md >"$root/.omega/packaging-logs/citations-regenerated.patch"
cp "$scratch/tree/docs/public-docs/memory/evaluation.md" "$root/docs/public-docs/memory/evaluation.md"
# A citation whose old locked text only moved is matched to its existing lock entry; do not bless new text.
node "$root/scripts/check-public-docs.mjs" --only citation,citation-lock --json >"$root/.omega/packaging-logs/head-citations.json" || test "$?" = 1
node "$root/scripts/release/proofs/packaging-pair-summary.mjs" "$root/.omega/packaging-logs" "$root/.omega/packaging-logs/paired-summary.json"
