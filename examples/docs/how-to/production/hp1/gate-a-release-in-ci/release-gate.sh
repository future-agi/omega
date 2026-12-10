#!/usr/bin/env bash
# The release gate a CI job runs from the project directory. It stops at the first step that fails,
# and promotes the agent only when every gate passed. HEALTH_URL is the health endpoint of the
# deployment the release goes to.
set -euo pipefail
mkdir -p .omega/gate

# Step 2: run the eval suite. A failed case exits 1: name it, and stop the job.
if ! omega eval --spec omega.agent.json --suite omega.eval.json --json > .omega/gate/eval.json; then
  node -e 'const { cases } = require("./.omega/gate/eval.json");
    for (const c of cases) if (!c.passed) console.log(`eval failed: ${c.id}`);'
  exit 1
fi
echo "eval passed"

# Step 3: collect the rest of the evidence the release policy requires.
omega contract --spec omega.agent.json --policy release \
  --version-out .omega/contract.json > /dev/null
omega framework bundle --spec omega.agent.json --out-dir .omega/framework/app > /dev/null
omega framework check .omega/framework/app/omega.framework.json --json \
  > .omega/gate/framework-check.json
omega deployment check --endpoint "$HEALTH_URL" --out .omega/gate/deployment.json > /dev/null

# Step 4: record the release. A blocked record exits 1; a review_required one exits 0, so read the status.
omega release create --spec omega.agent.json --policy release --contract-policy release \
  --capture-prompt --eval-result .omega/gate/eval.json \
  --framework-check-result .omega/gate/framework-check.json \
  --deployment-target .omega/gate/deployment.json --json > .omega/gate/release.json
release=$(node -p 'require("./.omega/gate/release.json").release.id')
status=$(node -p 'require("./.omega/gate/release.json").release.status')
echo "release $release is $status"
test "$status" = ready

# Step 5: promote the ready release to production.
omega release promote "$release" --environment production --promoted-by ci > /dev/null
echo "promoted $release to production"
