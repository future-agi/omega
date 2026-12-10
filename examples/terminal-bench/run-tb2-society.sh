#!/usr/bin/env bash
# run-tb2-society.sh — multi-model SOCIETY relay over the official terminal-bench@2.0 Harbor harness.
#
# Each task is solved by a RELAY of models against the SAME task container (model A works the
# workspace; if its bridge verification does not pass, model B CONTINUES the shared container; then
# C). The relay stops at the first member whose bridge run passes; Harbor grades the final container
# state once. This is "many models, one workspace, one goal" — the society differentiator — NOT N
# independent attempts. Implemented in omega_tb_agent.py (_run_society_relay), gated by
# OMEGA_TB_SOCIETY_MODELS_JSON; with it unset the agent is byte-identical single-model.
#
# IMPORTANT: this script must NOT export OMEGA_TB_PROVIDER/MODEL/BASE_URL/API_KEY_ENV — the relay sets
# those per-member from the JSON specs. It DOES export the keys the specs reference.
#
# USAGE: bash examples/terminal-bench/run-tb2-society.sh [-k K] [-n N] [-i "task1 task2 ..."]
set -uo pipefail
cd "$(cd "$(dirname "$0")/../.." && pwd)"
source "$(pwd)/examples/load-env.sh"
omega_load_optional_env_file || exit $?

K=1; N=2; TASKS=""
while [ $# -gt 0 ]; do case "$1" in
  -k) K="$2"; shift 2;; -n) N="$2"; shift 2;; -i) TASKS="$2"; shift 2;;
  *) echo "unknown arg: $1" >&2; exit 2;; esac; done

export PYTHONPATH="$(pwd)/examples/terminal-bench"
export OMEGA_TB_MAX_TURNS="${OMEGA_TB_MAX_TURNS:-40}"

# Society member keys (NEVER printed).
: "${ANTHROPIC_API_KEY:?ANTHROPIC_API_KEY is required}"
: "${OPENROUTER_API_KEY:?OPENROUTER_API_KEY is required}"

# The society: Opus (Anthropic native) → gpt-5.5 (OpenRouter) → grok-4.20 (OpenRouter). Order = stop
# at the first member that closes the task; later members only engage on the leftovers, continuing the
# shared container. Override with OMEGA_TB_SOCIETY_MODELS_JSON in the environment.
export OMEGA_TB_SOCIETY_MODELS_JSON="${OMEGA_TB_SOCIETY_MODELS_JSON:-$(cat <<'JSON'
[
  {"label":"opus","model":"claude-opus-4-8","provider":"anthropic","api_key_env":"ANTHROPIC_API_KEY"},
  {"label":"gpt5.5","model":"openai/gpt-5.5","base_url":"https://openrouter.ai/api/v1","api_key_env":"OPENROUTER_API_KEY"},
  {"label":"grok","model":"x-ai/grok-4.20","base_url":"https://openrouter.ai/api/v1","api_key_env":"OPENROUTER_API_KEY"}
]
JSON
)}"

# Harbor needs a nominal -m label; the relay overrides per-member, so this is only for run naming.
HARBOR_MODEL="anthropic/claude-opus-4-8"

free_gib() { df -g / | tail -1 | awk '{print $4}'; }
FREE=$(free_gib)
MEMBERS=$(python3 -c "import json,os;print(len(json.loads(os.environ['OMEGA_TB_SOCIETY_MODELS_JSON'])))" 2>/dev/null || echo "?")
echo "[society] preflight free=${FREE}GiB members=${MEMBERS} k=$K n=$N tasks=${TASKS:-ALL}"
if [ "${FREE:-0}" -lt "${OMEGA_TB_MIN_FREE_GIB:-40}" ]; then echo "[society] ABORT <${OMEGA_TB_MIN_FREE_GIB:-40}GiB free"; exit 1; fi

# Disk guard: reclaim COMPLETED-trial networks every tick (safe); prune only DANGLING images older than
# 15min (`prune -f`, never `-af`) when low AND not OMEGA_TB_GUARD_NO_PRUNE=1 (never races a pull, never
# deletes a tagged image);
# hard-kill at <12GiB to protect the daemon (and the operator's stacks) from ENOSPC.
( while true; do
    sleep 120
    docker network prune -f >/dev/null 2>&1
    F=$(free_gib)
    if [ "${OMEGA_TB_GUARD_NO_PRUNE:-0}" != "1" ] && [ "${F:-0}" -lt 30 ]; then docker image prune -f --filter "until=15m" >/dev/null 2>&1; F=$(free_gib); fi
    echo "[guard] free=${F}GiB nets=$(docker network ls -q 2>/dev/null | wc -l | tr -d ' ') $(date +%H:%M:%S)"
    if [ "${F:-0}" -lt 12 ]; then echo "[guard] CRITICAL kill"; pkill -f "harbor run"; break; fi
  done ) &
GUARD=$!

INC=""
if [ -n "$TASKS" ]; then for t in $TASKS; do INC="$INC -i $t"; done; fi

echo "[society] START $(date)"
# shellcheck disable=SC2086
uvx harbor run \
  -d terminal-bench@2.0 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m "$HARBOR_MODEL" \
  -k "$K" \
  -n "$N" \
  $INC 2>&1 | tail -300
RC=${PIPESTATUS[0]}
kill "$GUARD" 2>/dev/null
echo "[society] EXIT=$RC $(date) free=$(free_gib)GiB"
echo "[society] job: $(ls -dt jobs/*/ 2>/dev/null | head -1)"
