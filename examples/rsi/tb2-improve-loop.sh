#!/usr/bin/env bash
# TASK-SELECTION LOOP — scan recorded rewards and invoke a bounded task sweep.
#
# Wait for harbor processes to exit, then read results across the jobs directory.
# Tasks whose maximum recorded reward is below 1.0 are selected, up to maxTasks.
# This uses historical results, not a fresh evaluation of the current checkout.
# The sweep calls the role-mandate script, which writes JSON and attempts commits.
#
# Usage: bash examples/rsi/tb2-improve-loop.sh [maxGenerations] [maxTasks]
# maxTasks defaults to 4. Use a disposable checkout and run one loop at a time.

set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
GEN="${1:-2}"
MAXT="${2:-4}"

echo "[loop] $(date) waiting for the TB lane to free..."
while pgrep -f "harbor run" >/dev/null 2>&1; do sleep 60; done
echo "[loop] lane free. selecting tasks whose best recorded reward is below 1.0 across all jobs..."

FAILS=$(python3 -c "
import json,glob,os
from collections import defaultdict
best=defaultdict(lambda:-1.0)
for r in glob.glob('jobs/*/*__*/result.json'):
    t=os.path.basename(os.path.dirname(r)).rsplit('__',1)[0]
    try:
        v=json.load(open(r)).get('verifier_result',{}).get('rewards',{}).get('reward')
        if isinstance(v,(int,float)): best[t]=max(best[t],v)
    except Exception: pass
fails=sorted(t for t,b in best.items() if b<1.0)
print(' '.join(fails[:${MAXT}]))
")
echo "[loop] handing these failures to the RSI (max ${MAXT}): ${FAILS:-<none>}"
[ -z "${FAILS// }" ] && { echo '[loop] no selected tasks below the recorded reward threshold. done.'; exit 0; }

bash examples/rsi/tb2-failure-sweep.sh "$FAILS" "$GEN"
echo "[loop] $(date) sweep complete. Re-run this loop to attack the next batch of failures."
