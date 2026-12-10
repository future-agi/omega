#!/usr/bin/env bash
# Score three versions of the returns desk on one suite, then let `omega experiment run` pick one.
# Run it from the project directory, with OMEGA_MODEL_BASE_URL, OMEGA_MODEL and OMEGA_MODEL_API_KEY
# set for your model.
set -euo pipefail
out=.omega/experiment
mkdir -p "$out"

# Step 2: score every version on the same suite. omega eval exits 1 when a case fails; the score
# is still written, so the loop carries on.
for version in current photo-rule short-policy; do
  omega eval --spec "specs/$version.agent.json" --suite omega.eval.json --json \
    --provider chat-completions --provider-id openai:gpt-4o-mini > "$out/$version.eval.json" || true
done

# Step 3: turn each result into a variant: an id, and a descriptor that carries the score.
variant() {
  node -e 'const [id, file] = process.argv.slice(1);
    const score = Number(require(file).score.toFixed(3));
    console.log(JSON.stringify({ id, descriptor: { score, spec: `specs/${id}.agent.json` } }));' \
    "$1" "./$out/$1.eval.json"
}
variant current > "$out/baseline.json"
echo "[$(variant photo-rule), $(variant short-policy)]" > "$out/variants.json"

# Step 4: pick the highest score, and propose it only if it beats the current version by over 0.1.
omega experiment run --goal "Answer returns questions the way support needs" \
  --variants "$out/variants.json" --baseline "$out/baseline.json" --baseline-margin 0.1
