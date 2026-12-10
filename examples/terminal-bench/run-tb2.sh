#!/usr/bin/env bash
# run-tb2.sh — official terminal-bench@2.0 (Harbor) run with the Phase 7C infra fix.
#
# The 2026-06-12 run lost 14/89 tasks to a containerd content-store race: the disk guard
# ran `docker image prune -af` + `fstrim` every 210s WHILE Harbor pulled images, deleting
# in-progress ingest blobs mid-commit (`rename .../ingest/...: no such file or directory`).
# FIX: the guard here only ever prunes DANGLING images (`prune -f`, never `-af`), and only
# when free space is genuinely low (threshold-gated, not unconditionally) — so it cannot
# delete a tagged image a pull is committing. This does NOT modify task timeouts/resources.
#
# USAGE:
#   bash examples/terminal-bench/run-tb2.sh [-k K] [-n N] [-i "task1 task2 ..."]
# Defaults: K=1 (pass@1), N=2 (concurrency). -i restricts to a task subset (else full 89).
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
# Backend selection (default anthropic — byte-identical to before):
#   TB_BACKEND=anthropic  -m default anthropic/claude-opus-4-8 (requires ANTHROPIC_API_KEY)
#   TB_BACKEND=openrouter -m default openai/gpt-5.5 (requires OPENROUTER_API_KEY, OpenAI-compatible)
# TB_MODEL overrides the harbor model id (e.g. openai/gpt-5.5, anthropic/claude-opus-4.7).
TB_BACKEND="${TB_BACKEND:-anthropic}"
if [ "$TB_BACKEND" = "openrouter" ]; then
  HARBOR_MODEL="${TB_MODEL:-openai/gpt-5.5}"
  unset OMEGA_TB_PROVIDER                                # unset ⇒ OpenAI-compatible chat-completions
  export OMEGA_TB_BASE_URL="${OMEGA_TB_BASE_URL:-https://openrouter.ai/api/v1}"
  export OMEGA_TB_API_KEY_ENV="OPENROUTER_API_KEY"
  : "${OPENROUTER_API_KEY:?TB_BACKEND=openrouter requires OPENROUTER_API_KEY}"
  export OMEGA_TB_MODEL="$HARBOR_MODEL"                  # base-url set ⇒ full id kept (e.g. openai/gpt-5.5)
elif [ "$TB_BACKEND" = "openai" ]; then
  # Direct OpenAI (chat-completions). Use OPENAI_API_KEY directly or select a file
  # explicitly with OMEGA_ENV_FILE.
  # Default model gpt-5.1; TB_MODEL overrides it (e.g. gpt-5-codex, gpt-5-pro).
  HARBOR_MODEL="${TB_MODEL:-gpt-5.1}"
  unset OMEGA_TB_PROVIDER                                # OpenAI-compatible chat-completions
  export OMEGA_TB_BASE_URL="${OMEGA_TB_BASE_URL:-https://api.openai.com/v1}"
  export OMEGA_TB_API_KEY_ENV="OPENAI_API_KEY"
  if [ -z "${OPENAI_API_KEY:-}" ] && [ -n "${OMEGA_ENV_FILE:-}" ] && [ -f "$OMEGA_ENV_FILE" ]; then
    export OPENAI_API_KEY="$(grep -iE '^OPENAI_API_KEY=' "$OMEGA_ENV_FILE" | head -1 | cut -d= -f2- | tr -d '"'"'"' \r' | tr -d "'")"
  fi
  : "${OPENAI_API_KEY:?TB_BACKEND=openai requires OPENAI_API_KEY}"
  # OpenAI's newest models (gpt-5.5+) require /responses for function tools + reasoning. Default ON
  # for the openai backend; OMEGA_TB_RESPONSES_API=0 forces chat-completions (works for gpt-5.1/4o).
  export OMEGA_TB_RESPONSES_API="${OMEGA_TB_RESPONSES_API:-1}"
  export OMEGA_TB_MODEL="$HARBOR_MODEL"                  # base-url set ⇒ full id kept (no vendor prefix)
elif [ "$TB_BACKEND" = "vertex" ]; then
  # Google Vertex AI (Gemini) via the OpenAI-compatible endpoint. Bearer = a GCP access token (VERTEX_TOKEN)
  # minted from the service account; uses Google/GCP credits. Vertex speaks chat-completions, not /responses.
  # The newest Gemini (3.x) lives ONLY on the `global` location (host aiplatform.googleapis.com, no region
  # prefix); regional endpoints 404 for 3.x. Default to the latest pro.
  HARBOR_MODEL="${TB_MODEL:-google/gemini-3.1-pro-preview}"
  unset OMEGA_TB_PROVIDER
  : "${VERTEX_PROJECT:?TB_BACKEND=vertex requires VERTEX_PROJECT}"
  : "${VERTEX_TOKEN:?TB_BACKEND=vertex requires VERTEX_TOKEN}"
  VERTEX_LOCATION="${VERTEX_LOCATION:-global}"
  if [ "$VERTEX_LOCATION" = "global" ]; then VHOST="aiplatform.googleapis.com"; else VHOST="${VERTEX_LOCATION}-aiplatform.googleapis.com"; fi
  export OMEGA_TB_BASE_URL="${OMEGA_TB_BASE_URL:-https://${VHOST}/v1/projects/${VERTEX_PROJECT}/locations/${VERTEX_LOCATION}/endpoints/openapi}"
  export OMEGA_TB_API_KEY_ENV="VERTEX_TOKEN"
  export OMEGA_TB_RESPONSES_API=0
  export OMEGA_TB_MODEL="$HARBOR_MODEL"                  # full id kept (e.g. google/gemini-3.1-pro-preview)
else
  HARBOR_MODEL="${TB_MODEL:-anthropic/claude-opus-4-8}"
  export OMEGA_TB_PROVIDER="anthropic"
  export OMEGA_TB_MODEL="${HARBOR_MODEL##*/}"            # native anthropic id (strip vendor prefix)
  : "${ANTHROPIC_API_KEY:?TB_BACKEND=anthropic requires ANTHROPIC_API_KEY}"
fi

free_gib() { df -g / | tail -1 | awk '{print $4}'; }
FREE=$(free_gib); echo "[tb2] preflight free=${FREE}GiB model=$OMEGA_TB_MODEL k=$K n=$N tasks=${TASKS:-ALL}"
if [ "${FREE:-0}" -lt "${OMEGA_TB_MIN_FREE_GIB:-40}" ]; then echo "[tb2] ABORT <${OMEGA_TB_MIN_FREE_GIB:-40}GiB"; exit 1; fi

# SAFE disk guard: reclaims space WITHOUT racing pulls. When low, prune DANGLING images only
# (`prune -f`, never `-af`: no tagged image, the operator's or a task's, is ever deleted), and
# only those older than 15min (the `until=15m` window excludes recent ingests, which was the
# content-store-race cause). No `fstrim` (trimming the FS mid-commit was the likely corruptor).
# Threshold-gated; keep the critical hard-kill.
# OMEGA_TB_GUARD_NO_PRUNE=1 disables the image-prune step (keeps ONLY the critical hard-kill) so a
# run never deletes even the operator's dangling images to reclaim space. The hard-kill
# at <12GiB still protects against ENOSPC wedging the daemon.
#
# NETWORK-LEAK FIX (grounded in the mission-society corpus mine, 2026-06-16): 95 of 130 dead trials
# died on the IDENTICAL "all predefined address pools have been fully subnetted" error — per-trial
# Docker bridge networks were never reclaimed, exhausting the daemon's address pool ~40% of trials
# before the agent ran. `docker network prune -f` removes only networks with NO attached container,
# so a COMPLETED trial's network is reclaimed while an ACTIVE trial's network (and the operator's
# stacks) are untouched. Runs every guard tick — cheap, safe, and the single biggest trial-completion lever.
( while true; do
    sleep 120
    docker network prune -f >/dev/null 2>&1   # reclaim completed-trial networks → stops address-pool exhaustion
    F=$(free_gib)
    if [ "${OMEGA_TB_GUARD_NO_PRUNE:-0}" != "1" ] && [ "${F:-0}" -lt 30 ]; then docker image prune -f --filter "until=15m" >/dev/null 2>&1; F=$(free_gib); fi
    echo "[guard] free=${F}GiB nets=$(docker network ls -q 2>/dev/null | wc -l | tr -d ' ') $(date +%H:%M:%S)"
    if [ "${F:-0}" -lt 12 ]; then echo "[guard] CRITICAL kill"; pkill -f "harbor run"; break; fi
  done ) &
GUARD=$!

# Build optional -i include flags
INC=""
if [ -n "$TASKS" ]; then for t in $TASKS; do INC="$INC -i $t"; done; fi

# TB_AGENT_TIMEOUT_MULT raises the per-task AGENT timeout (e.g. 10 = 10x) so deep-reasoning models
# (gpt-5.5 xhigh) get room to finish. NOTE: a >1 multiplier is NOT leaderboard-comparable (the
# leaderboard uses each task's standard timeout) — it measures the capability ceiling. Pair with
# OMEGA_TB_ADAPTIVE_CONTINUATION=1 so only PROGRESSING tasks consume the extra budget.
TIMEOUT_FLAG=""
if [ -n "${TB_AGENT_TIMEOUT_MULT:-}" ]; then TIMEOUT_FLAG="--agent-timeout-multiplier $TB_AGENT_TIMEOUT_MULT"; fi

echo "[tb2] START $(date) timeout_mult=${TB_AGENT_TIMEOUT_MULT:-1}"
# shellcheck disable=SC2086
uvx harbor run \
  -d terminal-bench@2.0 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m "$HARBOR_MODEL" \
  -k "$K" \
  -n "$N" \
  $TIMEOUT_FLAG \
  $INC 2>&1 | tail -250
RC=${PIPESTATUS[0]}
kill "$GUARD" 2>/dev/null
echo "[tb2] EXIT=$RC $(date) free=$(free_gib)GiB"
echo "[tb2] job: $(ls -dt jobs/*/ 2>/dev/null | head -1)"
