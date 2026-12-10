#!/usr/bin/env bash
# Compare a candidate workflow with the one in production, on the same eval suite. Run it from the
# project directory: bash ab-test.sh <candidate.workflow.json>. It exits 1 when the candidate is
# critically worse, so a CI job can block it.
set -euo pipefail
store=.omega/evals.json
mkdir -p .omega/ab

# Step 2: record one eval run of a workflow, and print the run's id. A workflow that fails the
# suite exits 1, and its run is still recorded, so the script carries on.
record() {
  omega workflow eval "$1" --suite reply.eval.json --record-run --eval-store "$store" --json \
    > ".omega/ab/$2.json" || true
  node -p "require('./.omega/ab/$2.json').runRecord.id"
}
baseline=$(record workflows/production.workflow.json baseline)
candidate=$(record "$1" candidate)

# Step 3: compare the candidate's run with the baseline's. Only a critical regression fails.
omega workflow eval-compare "$baseline" "$candidate" --eval-store "$store" --fail-on-critical
