#!/usr/bin/env bash
# PREPARE PHASE ON CLOUD VM ONLY; never run locally or during network-disabled tests.
# Downloads/install output remains separate; only authored scripts execute here.
set -euo pipefail
ROOT=${1:?absolute shipped checkout required}
DEPS=${2:?new empty private dependency environment required}
case "$ROOT:$DEPS" in /*:/*) ;; *) printf '%s\n' 'SETUP_ERROR: absolute paths required'; exit 3;; esac
[ ! -e "$DEPS" ] || { printf '%s\n' 'SETUP_ERROR: dependency destination must be new'; exit 3; }
mkdir -p "$DEPS"
cp "$ROOT/packages/bridge-runtime-node/fixtures/mastra/project/package.json" "$DEPS/package.json"
# Pin file is authored harness setup, NOT an upstream package or pre-reviewed lock.
printf '%s  %s\n' f44469f014db61d4f4cfc35792572fcda437eb5662c42ac674004824b7aee6f2 "$DEPS/package.json" | sha256sum -c - >/dev/null
# npm stays in an authored script's checkout, never in downloaded/extracted code.
# Scripts are disabled; all diagnostics are private raw artifacts.
env -i PATH="$PATH" HOME="$DEPS" NPM_CONFIG_USERCONFIG=/dev/null \
  npm install --prefix "$DEPS" --ignore-scripts --no-audit --no-fund >"$DEPS/install.raw.log" 2>&1
node "$ROOT/packages/bridge-runtime-node/fixtures/mastra/record-install.mjs" "$DEPS"
