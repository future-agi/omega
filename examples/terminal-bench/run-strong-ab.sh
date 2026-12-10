#!/usr/bin/env bash
# Strong-Agent A/B: basic vs reflective on the curated medium-tail subset.
# Same internal-retry budget (OMEGA_TB_VERIFICATION_RETRY_COUNT default 2 = 3 attempts/trial);
# the ONLY difference is OMEGA_TB_REFLECTION=1 (failed attempt -> corrected hint -> next attempt).
# harbor -k 1 (pass@1) because reflection acts INSIDE the bridge's internal retry loop.
set -uo pipefail
cd "$(dirname "$0")/../.."
source "$(pwd)/examples/load-env.sh"
omega_load_optional_env_file || exit $?
MIN_FREE_GIB="${MIN_FREE_GIB:-40}"
SUBSET="${SUBSET:-configure-git-webserver,openssl-selfsigned-cert,make-mips-interpreter,schemelike-metacircular-eval,extract-elf,gcode-to-text}"
STAMP="$(date +%Y%m%d-%H%M%S)"; AB="jobs/strong-ab-${STAMP}"; mkdir -p "$AB"
export OMEGA_TB_PROVIDER="anthropic"
[ -z "$ANTHROPIC_API_KEY" ] && { echo "ABORT no key"; exit 2; }
IFS=',' read -ra T <<< "$SUBSET"; INC=(); for t in "${T[@]}"; do INC+=(-i "$t"); done
fg(){ df -g . | awk 'NR==2{print $4}'; }; guard(){ local f=$(fg); [ "${f:-0}" -lt "$MIN_FREE_GIB" ] && { echo "ABORT disk ${f}GiB"; exit 3; }; echo "[disk ${f}GiB]"; }
res(){ python3 -c "
import json,glob,sys
g=glob.glob('$1/*/result.json')
if not g: print('(none)'); sys.exit()
d=json.load(open(g[0]));s=d.get('stats',{});ev=list(s.get('evals',{}).values())
one=ev[0].get('reward_stats',{}).get('reward',{}).get('1.0',[]) if ev else []
m=ev[0]['metrics'][0]['mean'] if ev and ev[0].get('metrics') else '?'
print(f'{len(one)}/{d.get(\"n_total_trials\",\"?\")} resolved mean={round(m,3) if isinstance(m,(int,float)) else m} | {sorted(t.split(\"__\")[0] for t in one)}')
" 2>/dev/null; }
arm(){ local label=$1; local refl=$2; local out="$AB/$label"; echo "=== $label (OMEGA_TB_REFLECTION=${refl:-0}) ==="; guard
  if [ "$refl" = "1" ]; then export OMEGA_TB_STRONG_AGENT=1; export OMEGA_TB_REFLECTION=1; else unset OMEGA_TB_STRONG_AGENT; unset OMEGA_TB_REFLECTION; fi
  PYTHONPATH="$(pwd)/examples/terminal-bench" uvx harbor run -d terminal-bench@2.0 \
    --agent-import-path omega_tb_agent:OmegaTerminalBenchAgent -m anthropic/claude-opus-4-8 \
    -k 1 -n 1 "${INC[@]}" -o "$out" > "$out.log" 2>&1 || echo "(harbor nonzero, see $out.log)"
  echo "  $label: $(res "$out")"; }
echo "Strong-Agent A/B — subset: $SUBSET"; guard
arm basic ""
arm strong 1
echo ""; echo "===== REFLECTION A/B SUMMARY ====="
echo "basic      : $(res "$AB/basic")"
echo "strong     : $(res "$AB/strong")"
echo "================================="; echo "artifacts: $AB"
