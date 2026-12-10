#!/usr/bin/env bash
# Run the returns desk's eval suite on your model, from the project directory. Your shell or CI job
# sets OMEGA_MODEL_BASE_URL, OMEGA_MODEL and OMEGA_MODEL_API_KEY. The script exits 1 when a case
# fails, so the CI job fails too.
set -euo pipefail
omega eval --spec omega.agent.json --suite omega.eval.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini
