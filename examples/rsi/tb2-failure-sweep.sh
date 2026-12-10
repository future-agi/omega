#!/usr/bin/env bash
# TASK SWEEP — invoke the role-mandate candidate script for each supplied task.
#
# Each child evaluates existing mandates, then may request candidate JSON and run
# the task again. The child writes the selected mandates to society-roles.json.
# This wrapper checks free disk space and appends task metadata to a scorecard.
# It does not establish that changes transfer across tasks.
#
# Usage: bash examples/rsi/tb2-failure-sweep.sh "task1 task2 ..." [maxGenerations]
# Run one sweep at a time in a disposable checkout; each child launches benchmarks.

set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
TASKS="${1:?usage: tb2-failure-sweep.sh \"task1 task2 ...\" [maxGen]}"
GEN="${2:-2}"
SCORE="/tmp/tb2-sweep-scorecard.tsv"
echo -e "task\tfinalFitness\tstopped\tmandate_bytes\tts" >> "$SCORE"

for t in $TASKS; do
  # Stop when the parsed free-space integer is below 22 GiB; this is not a host-safety guarantee.
  FREE=$(df -g / | tail -1 | awk '{print $4}')
  if [ "${FREE:-0}" -lt 22 ]; then
    # No Docker cleanup here: pruning stopped containers is host-wide and would delete every stopped
    # container on the host, not just this sweep's. Free space yourself and re-run.
    echo "[sweep] LOW DISK ${FREE}GiB — stopping sweep to protect the box"; break
  fi
  echo "=== [sweep] RSI on $t  (free=${FREE}GiB)  $(date) ==="
  node examples/rsi/society-improve.mjs "$t" "$GEN" 2>&1 | tee -a "/tmp/rsi-${t}.log" | tail -40
  MB=$(wc -c < examples/terminal-bench/society-roles.json 2>/dev/null || echo 0)
  echo -e "${t}\t?\t?\t${MB}\t$(date +%H:%M)" >> "$SCORE"
  echo "=== [sweep] $t child pipeline ended; mandate byte-count command output: ${MB} (fallback 0 if counting fails) ==="
done
echo "[sweep] DONE. scorecard: $SCORE"
