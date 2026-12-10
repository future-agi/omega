#!/usr/bin/env bash
# Re-run a SPECIFIC set of tb2.1 tasks with omega-tb-bridge2 (for the iterate loop:
# strengthen verifier -> re-run just the failing tasks -> measure). Fresh, organs, within-trial verify.
# Usage: TASKS="terminal-bench/foo,terminal-bench/bar" NREP=4 bash tb21_tasks_bridge2.sh
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$REPO_ROOT" || exit 1
export PYTHONPATH="$(pwd)/examples/terminal-bench"
export OMEGA_TB_BRIDGE_SCRIPT="${OMEGA_TB_BRIDGE_SCRIPT:-examples/omega-tb-bridge2-sv.mjs}"  # full-component bridge (was the bare bridge2)
SA="${OMEGA_VERTEX_CREDS:-${OMEGA_VERTEX_SA:-${GOOGLE_APPLICATION_CREDENTIALS:-}}}"
[ -n "$SA" ] || { echo "set OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, or GOOGLE_APPLICATION_CREDENTIALS" >&2; exit 2; }
SA_ACCT="$(python3 -c "import json;print(json.load(open('$SA'))['client_email'])")"
gcloud auth activate-service-account --key-file="$SA" >/dev/null 2>&1 || true
VTOKFILE=/tmp/omega_vertex_token_tasks
gcloud auth print-access-token "$SA_ACCT" 2>/dev/null > "$VTOKFILE"
export VERTEX_TOKEN="$(cat "$VTOKFILE")"
[ -z "$VERTEX_TOKEN" ] && { echo "[tasks-b2] FATAL: no Vertex token"; exit 1; }
: "${VERTEX_PROJECT:?set VERTEX_PROJECT to the GCP project hosting the Vertex endpoint}"
( while true; do sleep 1800; gcloud auth print-access-token "$SA_ACCT" 2>/dev/null > "$VTOKFILE.tmp" && mv "$VTOKFILE.tmp" "$VTOKFILE"; done ) & TOKREFRESH=$!
unset OMEGA_TB_PROVIDER
export OMEGA_TB_BASE_URL="https://aiplatform.googleapis.com/v1/projects/${VERTEX_PROJECT}/locations/global/endpoints/openapi"
export OMEGA_TB_API_KEY_ENV="VERTEX_TOKEN" OMEGA_TB_VERTEX_TOKEN_FILE="$VTOKFILE" OMEGA_TB_RESPONSES_API=0 OMEGA_TB_MODEL="google/gemini-3.5-flash"
export OMEGA_TB_FORGE_TOOLS=1 OMEGA_TB_DEEP_CONTEXT=1 OMEGA_TB_TOOL_SKILL=1 OMEGA_TB_CURIOSITY=1
export OMEGA_TB_VERIFY_ROUNDS="${OMEGA_TB_VERIFY_ROUNDS:-3}"
# ── FULL SYSTEM: every Omega component ON by default (override any one for A/B with VAR=0) ──
export OMEGA_TB_SOCIETY="${OMEGA_TB_SOCIETY:-1}"                            # SOCIETY is the spine (owner: most important) — all components run inside it
export OMEGA_TB_SOCIETY_ROUNDS="${OMEGA_TB_SOCIETY_ROUNDS:-2}"              # (vestigial — loop is budget-driven now, not capped here)
export OMEGA_TB_SOCIETY_MAX_ROUNDS="${OMEGA_TB_SOCIETY_MAX_ROUNDS:-200}"    # ROUND BUDGET: keep trying up to this many rounds (hard cap 1000); time budget bounds it too
export OMEGA_TB_SOCIETY_MEMBER_SEC="${OMEGA_TB_SOCIETY_MEMBER_SEC:-480}"    # per-member solve budget; lower → more rounds fit in the time budget
export OMEGA_TB_TREE="${OMEGA_TB_TREE:-0}"                                  # tree mode is EXCLUSIVE with society; off by default (society does the decompose+verify now)
export OMEGA_TB_TREE_CERTIFY_RETRIES="${OMEGA_TB_TREE_CERTIFY_RETRIES:-2}"  # within-certify re-author on an undecidable verdict (anti give-up)
export OMEGA_TB_TREE_MEMORY_FILE="${OMEGA_TB_TREE_MEMORY_FILE:-/tmp/omega_tree_mem_$$.jsonl}"  # FRESH per run → learns in-run, NOT pre-loaded (legit, not contamination)
export OMEGA_TB_EXECUTED_VERIFY="${OMEGA_TB_EXECUTED_VERIFY:-1}"            # in-solve executed verify gate (force verify-then-finish)
export OMEGA_TB_EXECUTED_VERIFY_RETRIES="${OMEGA_TB_EXECUTED_VERIFY_RETRIES:-8}"
export OMEGA_TB_UNDERSTAND="${OMEGA_TB_UNDERSTAND:-1}"                      # comprehend + meta-doubt prepass
export OMEGA_TB_INTERP_DIVERSITY="${OMEGA_TB_INTERP_DIVERSITY:-1}"          # per-trial reading of the key ambiguity (needs OMEGA_TB_TRIAL_INDEX per rep to be non-inert)
export OMEGA_TB_PLAN_ALIGN="${OMEGA_TB_PLAN_ALIGN:-1}"                      # requirement-coverage gap feedback (uses understand-first)
export OMEGA_TB_HANDOFF="${OMEGA_TB_HANDOFF:-1}"                            # structured refutation→reconciliation feedback
export OMEGA_TB_CONTEXT_COMPACTION="${OMEGA_TB_CONTEXT_COMPACTION:-1}"      # organized [anchor + progress summary + recent] compaction
export OMEGA_TB_ANTI_THRASH="${OMEGA_TB_ANTI_THRASH:-1}"                    # escalate-only on repeated identical failures  (NOTE: owner earlier set OFF — historically underperformed; now ON per "every flag on")
export OMEGA_TB_PRESSURE="${OMEGA_TB_PRESSURE:-1}"                          # war-pressure (4-quadrant psychology survival drive)
export OMEGA_TB_DEEP_AGENT="${OMEGA_TB_DEEP_AGENT:-1}"                      # deep-embodiment (afterTurn world-model)
export OMEGA_TB_REASONING_EFFORT="${OMEGA_TB_REASONING_EFFORT:-high}"       # full Gemini reasoning depth (the 54/89 baseline used high)
# OFF on purpose (owner: "matrix and oracle are part of RSI"): no OMEGA_TB_VERIFIED_TREE pre-load (matrix answers
# = cross-task contamination) and the verifier NEVER uses the official grader/oracle (test.sh) — spec-grounded only.
export OMEGA_TB_BRIDGE_TIMEOUT_SEC="${OMEGA_TB_BRIDGE_TIMEOUT_SEC:-10800}"  # 3hr/task budget (owner: "lots of budget, don't give up")
unset OMEGA_TB_VERIFIED_TREE OMEGA_TB_FORGED_TOOL_STORE 2>/dev/null || true
( while true; do sleep 120; docker network prune -f >/dev/null 2>&1; done ) & GUARD=$!
trap 'kill $TOKREFRESH $GUARD 2>/dev/null || true' EXIT
IFS=',' read -ra T <<< "${TASKS:?set TASKS=comma,separated,task,names}"
IFLAGS=(); for t in "${T[@]}"; do IFLAGS+=(-i "$t"); done
echo "[tasks-b2] $(date) bridge=$OMEGA_TB_BRIDGE_SCRIPT tasks=${#T[@]} rounds=$OMEGA_TB_VERIFY_ROUNDS nrep=${NREP:-4}"
echo "[tasks-b2] FULL SYSTEM: SOCIETY=$OMEGA_TB_SOCIETY rounds=$OMEGA_TB_SOCIETY_ROUNDS TREE=$OMEGA_TB_TREE certifyRetries=$OMEGA_TB_TREE_CERTIFY_RETRIES execVerify=$OMEGA_TB_EXECUTED_VERIFY understand=$OMEGA_TB_UNDERSTAND interpDiv=$OMEGA_TB_INTERP_DIVERSITY planAlign=$OMEGA_TB_PLAN_ALIGN handoff=$OMEGA_TB_HANDOFF compaction=$OMEGA_TB_CONTEXT_COMPACTION antiThrash=$OMEGA_TB_ANTI_THRASH pressure=$OMEGA_TB_PRESSURE deepAgent=$OMEGA_TB_DEEP_AGENT reasoning=$OMEGA_TB_REASONING_EFFORT budget=${OMEGA_TB_BRIDGE_TIMEOUT_SEC}s mem=$OMEGA_TB_TREE_MEMORY_FILE"
# --agent-timeout-multiplier: harbor's OWN agent-phase wait = task.timeout_sec × this. Default 1 was killing
# our agent at ~900s, far under our bridge budget. Set high so HARBOR never cuts before the bridge's own
# OMEGA_TB_BRIDGE_TIMEOUT_SEC deadline (the bridge is then the single source of truth for the per-task budget).
uvx harbor run -d terminal-bench/terminal-bench-2-1 "${IFLAGS[@]}" \
  --agent-timeout-multiplier "${OMEGA_TB_AGENT_TIMEOUT_MULT:-20}" \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent -m "google/gemini-3.5-flash" -k 1 -n "${NREP:-4}"
echo "[tasks-b2] EXIT=$? $(date)  job: $(ls -dt jobs/*/ 2>/dev/null | head -1)"
