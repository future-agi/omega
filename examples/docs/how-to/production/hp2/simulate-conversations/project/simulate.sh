#!/usr/bin/env bash
# Play the late-order conversation against the order desk on your model, from the project
# directory. Your shell or CI job sets OMEGA_MODEL_BASE_URL, OMEGA_MODEL and OMEGA_MODEL_API_KEY.
# The script exits 1 when any turn fails, so the CI job fails too.
set -euo pipefail
omega simulate --spec omega.agent.json --scenario omega.simulation.json \
  --provider chat-completions --provider-id openai:gpt-4o-mini
