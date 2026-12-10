#!/usr/bin/env bash
# Embodiment A/B + "getting better over time" harness.
#
# Measures whether the OMEGA_TB_EMBODIMENT profile (a) flips previously-FAILED
# Terminal-Bench tasks vs baseline, and (b) IMPROVES OVER ITERATIONS as the
# shared memory store accumulates lessons + tool-usage patterns across runs.
#
# Design:
#   - BASELINE arm: the curated failed subset, embodiment OFF, once.
#   - EMBODIED arm: the SAME subset, embodiment ON, run ITERATIONS times, all
#     sharing ONE persistent store (OMEGA_TB_EMBODIMENT_STORE). Tasks run SERIALLY
#     (-n 1) so the store accumulates cleanly (no concurrent write races): task B
#     in an iteration sees task A's learning, and iteration N sees 1..N-1.
#   - The "over time" curve = resolved count per embodied iteration.
#
# SAFETY: run only when no other benchmark is live (disk-guarded anyway).
#   - refuses to start if free < MIN_FREE_GIB (default 40); reuses cached images.
# PREREQUISITE: dist rebuilt with the embodiment code + OMEGA_TB_EMBODIMENT wired.
set -uo pipefail
cd "$(dirname "$0")/../.."
source "$(pwd)/examples/load-env.sh"
omega_load_optional_env_file || exit $?

MIN_FREE_GIB="${MIN_FREE_GIB:-40}"
ITERATIONS="${ITERATIONS:-2}"
ATTEMPTS="${ATTEMPTS:-1}"        # pass@1 per task (cheap, directional)
CONCURRENCY="${CONCURRENCY:-1}"  # serial so the shared store accumulates without races
SUBSET="${SUBSET:-configure-git-webserver,openssl-selfsigned-cert,make-mips-interpreter,schemelike-metacircular-eval,extract-elf}"
STAMP="${STAMP:-$(date +%Y%m%d-%H%M%S)}"
AB_DIR="jobs/ab-${STAMP}"
SHARED_STORE="${SHARED_STORE:-$(pwd)/${AB_DIR}/embodiment-store.json}"
mkdir -p "$AB_DIR"

export OMEGA_TB_PROVIDER="${OMEGA_TB_PROVIDER:-anthropic}"
[ -z "${ANTHROPIC_API_KEY:-}" ] && { echo "ABORT: set ANTHROPIC_API_KEY or OMEGA_ENV_FILE"; exit 2; }

# Build repeatable -i flags from the comma list (harbor: -i is one task name each).
IFS=',' read -ra _TASKS <<< "$SUBSET"
INC=(); for t in "${_TASKS[@]}"; do INC+=(-i "$t"); done

free_gib() { df -g . | awk 'NR==2{print $4}'; }
guard() { local f; f="$(free_gib)"; if [ "${f:-0}" -lt "$MIN_FREE_GIB" ]; then echo "ABORT: free ${f}GiB < ${MIN_FREE_GIB}GiB" >&2; exit 3; fi; echo "[disk ${f}GiB ok]"; }

resolved_count() { # $1 = arm outdir -> "resolved/total mean=x"
  python3 -c "
import json,glob,sys
g=glob.glob('$1/*/result.json')
if not g: print('(no result.json)'); sys.exit()
d=json.load(open(g[0])); s=d.get('stats',{}); ev=list(s.get('evals',{}).values())
one=ev[0].get('reward_stats',{}).get('reward',{}).get('1.0',[]) if ev else []
mean=ev[0]['metrics'][0]['mean'] if ev and ev[0].get('metrics') else '?'
print(f'{len(one)}/{d.get(\"n_total_trials\",\"?\")} resolved  mean={round(mean,3) if isinstance(mean,(int,float)) else mean}  | {sorted(t.split(\"__\")[0] for t in one)}')
" 2>/dev/null
}

run_arm() { # $1=label $2=embodiment(0/1) $3=outdir
  local label="$1" emb="$2" out="$3"
  echo "=== $label (OMEGA_TB_EMBODIMENT=${emb}) -> $out ==="; guard
  if [ "$emb" = "1" ]; then export OMEGA_TB_EMBODIMENT=1; export OMEGA_TB_EMBODIMENT_STORE="$SHARED_STORE"; else unset OMEGA_TB_EMBODIMENT; unset OMEGA_TB_EMBODIMENT_STORE; fi
  PYTHONPATH="$(pwd)/examples/terminal-bench" \
  uvx harbor run -d terminal-bench@2.0 \
    --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent \
    -m anthropic/claude-opus-4-8 \
    -k "$ATTEMPTS" -n "$CONCURRENCY" "${INC[@]}" \
    -o "$out" > "$out.log" 2>&1 || echo "(harbor nonzero — see $out.log)"
  echo "  $label: $(resolved_count "$out")"
}

echo "Embodiment A/B over time — subset: $SUBSET ; iterations: $ITERATIONS ; serial ; store: $SHARED_STORE"
guard
run_arm "baseline" 0 "$AB_DIR/baseline"
for i in $(seq 1 "$ITERATIONS"); do
  run_arm "embodied-iter${i}" 1 "$AB_DIR/embodied-iter${i}"
  if [ -f "$SHARED_STORE" ]; then
    entries=$(python3 -c "import json;d=json.load(open('$SHARED_STORE'));bs=d.get('brainState',d);print(len(bs.get('entries',[])))" 2>/dev/null || echo '?')
    echo "  [store after iter${i}: ${entries} entries]"
  else echo "  [WARN: store NOT written after iter${i} — embodiment may not have engaged]"; fi
done

echo ""
echo "================ SUMMARY (getting better over time) ================"
echo "baseline       : $(resolved_count "$AB_DIR/baseline")"
for i in $(seq 1 "$ITERATIONS"); do echo "embodied iter$i : $(resolved_count "$AB_DIR/embodied-iter${i}")"; done
echo "===================================================================="
echo "Artifacts under: $AB_DIR"
