#!/usr/bin/env bash
# Capture what a failed run teaches, from its trace, as learning items for review. Run it from the
# project directory: bash feedback.sh <trace id>.
set -euo pipefail
omega learning feedback-from-trace "$1" --spec omega.agent.json \
  --trace-file .omega/traces/production.json
