#!/usr/bin/env bash
# Cloud VM only. Called unchanged for HEAD and CORE_BASE by the stock rig.
set -euo pipefail
ROOT=${MASTRA_PROOF_ORIGINAL_ROOT:?original checkout path required}
DEPS=${MASTRA_PROOF_DEPS:?prepared private dependency environment required}
RED=${MASTRA_PROOF_RED_REF:?explicit tests-only RED commit required}
FIX=${MASTRA_PROOF_FIX_REF:?explicit candidate commit required}
CURRENT=$(git -C "$PWD" rev-parse HEAD)
if [ "$CURRENT" = "$RED" ]; then ARM=base
elif [ "$CURRENT" = "$FIX" ]; then ARM=fix
else printf '%s\n' 'SETUP_ERROR: unexpected arm commit'; exit 3
fi
mkdir -p "$ROOT/core-out"
# Never inherit provider keys, proxy settings, Node preloads or arbitrary controls.
# The SDK lives only in the private environment, linked into a fresh project by JS.
env -i PATH="$PATH" HOME="$DEPS" \
  node "$ROOT/packages/bridge-runtime-node/fixtures/mastra/run-arm.mjs" \
  "$PWD" "$ROOT/core-out/mastra-$ARM" "$DEPS" "$ARM"
