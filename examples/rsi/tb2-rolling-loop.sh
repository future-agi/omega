#!/usr/bin/env bash
# ROLLING TASK BATCH — run the batch script and refill from recorded task failures.
# Each cycle calls the role-mandate batch script, then scans historical rewards.
# Tasks below reward 1.0 are retained or added up to batchSize, subject to exclusions.
# Historical rewards do not establish the current checkout's task performance.
# Usage: bash examples/rsi/tb2-rolling-loop.sh [maxGenPerCycle] [batchSize] [cycles]

set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
GEN="${1:-2}"; SIZE="${2:-5}"; CYCLES="${3:-3}"
# Start from three configured task IDs, then refill from recorded rewards each cycle.
BATCH="raman-fitting polyglot-c-py filter-js-from-html"

for ((c=1; c<=CYCLES; c++)); do
  # wait for the TB lane to be free
  while pgrep -f "harbor run" >/dev/null 2>&1; do sleep 60; done
  FREE=$(df -g / | tail -1 | awk '{print $4}')
  # No Docker cleanup here: pruning stopped containers is host-wide and would delete every stopped container
  # on the host, not just this loop's. Free space yourself and re-run.
  if [ "${FREE:-0}" -lt 22 ]; then echo "[rolling] low disk ${FREE}GiB — stop"; break; fi
  echo "=== [rolling] cycle $c/$CYCLES (free=${FREE}GiB) batch: $BATCH ==="
  node examples/rsi/society-improve-batch.mjs "$BATCH" "$GEN"

  # Build the next batch from maximum recorded rewards across the historical jobs:
  # keep prior batch tasks below the recorded threshold, then add eligible task IDs up to SIZE.
  BATCH=$(python3 - "$SIZE" "$BATCH" << 'PY'
import json,glob,os,sys
size=int(sys.argv[1]); prev=sys.argv[2].split() if len(sys.argv)>2 else []
best={}
for r in glob.glob('jobs/*/*__*/result.json'):
    t=os.path.basename(os.path.dirname(r)).rsplit('__',1)[0]
    try:
        v=json.load(open(r)).get('verifier_result',{}).get('rewards',{}).get('reward')
        if isinstance(v,(int,float)): best[t]=max(best.get(t,-1.0),v)
    except: pass
failing=[t for t,b in best.items() if b<1.0]
# Exclude these configured task IDs from fresh additions; no resource-cost measurement is made here.
HEAVY={'compile-compcert','make-doom-for-mips','install-windows-3.11','sam-cell-seg','train-fasttext','tune-mjcf','video-processing','path-tracing','mteb-leaderboard','qemu-alpine-ssh','dna-assembly','protein-assembly'}
keep=[t for t in prev if t in failing]                       # still-failing from this batch
fresh=[t for t in sorted(failing) if t not in prev and t not in HEAVY]
nxt=(keep+fresh)[:size]
print(' '.join(nxt))
PY
)
  [ -z "${BATCH// }" ] && { echo "[rolling] no selected tasks below the recorded reward threshold. done."; break; }
done
echo "[rolling] DONE. configured cycle limit: $CYCLES"
