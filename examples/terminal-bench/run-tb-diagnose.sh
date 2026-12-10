#!/usr/bin/env bash
# run-tb-diagnose.sh — run the strong agent on a curated subset, then diagnose failures.
#
# Runs OMEGA_TB_STRONG_AGENT=1 + OMEGA_TB_REFLECTION=1 (pass@1, k=1, n=1) on a named
# subset of tasks so each run emits .tb-telemetry.jsonl files.  After the benchmark
# finishes, tb-diagnose.mjs reads those files + result.json to produce a per-component
# failure attribution report showing which component to fix next.
#
# Environment overrides:
#   SUBSET       — comma-separated task names (default: the medium-tail cached tasks)
#   MIN_FREE_GIB — minimum free disk GiB to proceed (default: 40)
#   OUT_DIR      — explicit output dir (default: jobs/diagnose-<stamp>)
#
# Prerequisites:
#   - colima running (Docker daemon at the DOCKER_HOST below)
#   - ANTHROPIC_API_KEY set in the environment (or via OMEGA_ENV_FILE)
#   - `pnpm build` run in packages/core (for dist/tb-agent-telemetry.js)
#   - terminal-bench@2.0 images pre-pulled or available from the registry

set -uo pipefail
cd "$(dirname "$0")/../.."
source "$(pwd)/examples/load-env.sh"
omega_load_optional_env_file || exit $?

# ─── Configuration ────────────────────────────────────────────────────────────

MIN_FREE_GIB="${MIN_FREE_GIB:-40}"
# Default subset: curated hard-ish tasks where the strong agent previously failed.
# Override via SUBSET env var.
SUBSET="${SUBSET:-configure-git-webserver,openssl-selfsigned-cert,make-mips-interpreter,schemelike-metacircular-eval,extract-elf}"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_DIR="${OUT_DIR:-jobs/diagnose-${STAMP}}"
mkdir -p "$OUT_DIR"

export OMEGA_TB_PROVIDER="anthropic"

# ─── Key loading ─────────────────────────────────────────────────────────────
[ -z "${ANTHROPIC_API_KEY:-}" ] && { echo "ABORT: set ANTHROPIC_API_KEY or OMEGA_ENV_FILE"; exit 2; }

# ─── Disk guard ───────────────────────────────────────────────────────────────
free_gib() { df -g . | awk 'NR==2{print $4}'; }
disk_guard() {
  local f
  f="$(free_gib)"
  if [ "${f:-0}" -lt "$MIN_FREE_GIB" ]; then
    echo "ABORT: only ${f}GiB free, need ${MIN_FREE_GIB}GiB. Free space and retry."
    exit 3
  fi
  echo "[disk ${f}GiB free — OK]"
}

# ─── Include flags ────────────────────────────────────────────────────────────
IFS=',' read -ra TASKS <<< "$SUBSET"
INC=()
for t in "${TASKS[@]}"; do
  INC+=(-i "$t")
done

# ─── Harbor run (strong agent, telemetry ON) ─────────────────────────────────
echo "=== TB diagnose run ==="
echo "  subset:  $SUBSET"
echo "  output:  $OUT_DIR"
echo "  model:   anthropic/claude-opus-4-8"
echo ""

disk_guard

export OMEGA_TB_STRONG_AGENT=1
export OMEGA_TB_REFLECTION=1

PYTHONPATH="$(pwd)/examples/terminal-bench" uvx harbor run -d terminal-bench@2.0 \
  --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
  -m anthropic/claude-opus-4-8 \
  -k 1 -n 1 \
  "${INC[@]}" \
  -o "$OUT_DIR" > "$OUT_DIR.log" 2>&1
HARBOR_EXIT=$?

echo ""
if [ "$HARBOR_EXIT" -ne 0 ]; then
  echo "WARNING: harbor exited with code $HARBOR_EXIT (see $OUT_DIR.log)"
else
  echo "harbor run complete."
fi

# ─── Diagnosis ────────────────────────────────────────────────────────────────
echo ""
echo "=== TB Component Failure Diagnosis ==="
echo "  jobs dir: $OUT_DIR"
echo ""

node examples/terminal-bench/tb-diagnose.mjs "$OUT_DIR"
DIAG_EXIT=$?

echo ""
echo "artifacts: $OUT_DIR"
echo "log:       $OUT_DIR.log"

exit $DIAG_EXIT
