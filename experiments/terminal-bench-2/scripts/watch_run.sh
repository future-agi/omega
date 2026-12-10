#!/usr/bin/env bash
# Babysitter for a tb2 run. Polls a job dir every 60s and EXITS (re-invoking the agent) on a real event:
#   a task completes (new reward.txt), a REAL provider/crash error appears, harbor dies, or a heartbeat timeout.
# REAL errors only — never matches digits inside UUIDs/timestamps (the false-429 trap).
# Usage: bash watch_run.sh <job_dir> [main_log]
set -uo pipefail
JOB="${1:?job dir}"; LOG="${2:-/tmp/tb2_batch10.log}"
# REAL harness/society crashes only — NOT generic python tracebacks (agent commands + authored tests
# throw those constantly; they are normal, not errors). Catch: auth/rate, harbor agent-timeout, the bridge
# dying, our own caught-error stages, and JS faults in the society/bridge code.
ERRPAT='"status": ?(401|403|429|500)|Too Many Requests|RESOURCE_EXHAUSTED|PERMISSION_DENIED|UNAUTHENTICATED|rate.?limit|quota exceeded|Agent execution timed out after [0-9]|bridge process failed|"stage":"extract_error"|"stage":"interp_error"|reality gate error|is not a function|Cannot read propert(y|ies)|ReferenceError: |TypeError: '
base=$(find "$JOB" -name reward.txt 2>/dev/null | wc -l | tr -d ' ')
deadline=$(( SECONDS + ${WATCH_HEARTBEAT:-900} ))   # heartbeat (default 15 min)
reason="heartbeat (still running, no new completions)"
while true; do
  sleep 60
  now=$(find "$JOB" -name reward.txt 2>/dev/null | wc -l | tr -d ' ')
  # Scan ONLY where a REAL harness/society crash surfaces: the main log, per-task exception.txt, and our
  # progress.json. NOT the agent code-worker/trace JSONs — those are full of the agent's OWN command errors
  # (python TypeErrors, tracebacks) which are normal solving noise, not harness faults.
  err=$(grep -hoE "$ERRPAT" "$LOG" "$JOB"/*/exception.txt "$JOB"/*/agent/*progress.json 2>/dev/null | sort -u | head -4)
  if [ "$now" != "$base" ]; then reason="task_completed ($base -> $now)"; break; fi
  if [ -n "$err" ]; then reason="REAL_ERROR"; break; fi
  if ! pgrep -f "harbor run" >/dev/null 2>&1; then reason="harbor_exited"; break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then break; fi
done
echo "=== WATCH EVENT: $reason  ($(date)) ==="
[ -n "${err:-}" ] && { echo "--- error lines ---"; echo "$err"; }
echo "--- per-task ---"
for d in "$JOB"/*/; do t=$(basename "$d"); [ "$t" = "logs" ] && continue
  rw=$(cat "$d/verifier/reward.txt" 2>/dev/null)
  st=$(grep -ohE '"stage":"[a-z_]+"' "$d"/agent/*progress.json 2>/dev/null | tail -1 | cut -d'"' -f4)
  vd=$(grep -ohE '"verdict":"[a-z]+"' "$d"/agent/*progress.json 2>/dev/null | cut -d'"' -f4 | sort | uniq -c | tr -s ' ' | paste -sd' ' -)
  [ -n "$st$rw" ] && printf "  %-30s stage=%-16s verdicts=[%s] reward=%s\n" "$t" "${st:--}" "${vd:-none}" "${rw:--}"
done
done_n=$(find "$JOB" -name reward.txt 2>/dev/null | wc -l | tr -d ' ')
pass_n=$(grep -rl '^1' "$JOB"/*/verifier/reward.txt 2>/dev/null | wc -l | tr -d ' ')
echo "--- totals: completed=$done_n/10  passed=$pass_n ---"
pgrep -f "harbor run" >/dev/null 2>&1 && echo "harbor ALIVE" || echo "harbor GONE"
