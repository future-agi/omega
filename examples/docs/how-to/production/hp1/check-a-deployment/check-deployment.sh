#!/usr/bin/env bash
# Check a deployed agent before its release is promoted. Run it from the project directory, after
# the deploy step. HEALTH_URL is the agent's health endpoint; ROLLBACK_TO is the release to go
# back to. The job stops here when the check fails.
set -euo pipefail

# Step 1: what a healthy answer looks like.
health=(--endpoint "$HEALTH_URL" --expected-status 200 --expected-body-contains '"status":"ok"')

# Step 2: what the deployment must have before it takes traffic.
readiness=(
  --adapter kubernetes
  --required-capability health_check,rollback
  --observed-capability health_check,rollback
  --credential-ref OPENAI_API_KEY ${OPENAI_API_KEY:+--resolved-credential-ref OPENAI_API_KEY}
  --rollback-ref "$ROLLBACK_TO"
)

# Step 3: run the check and keep its evidence for the release record.
mkdir -p .omega/gate
omega deployment check --id support-api --kind kubernetes --environment production \
  "${health[@]}" "${readiness[@]}" --out .omega/gate/deployment.json
