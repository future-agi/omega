#!/usr/bin/env bash
# The scheduled online eval job: judge every staging release by the runs pinned to it, and gate
# its promotion. A scheduler runs it every five minutes; a 4-minute interval lets an early call run.
set -euo pipefail
omega release online-eval-worker --schedule-id staging-online-eval --environment staging \
  --interval-ms 240000 --min-observations 3 --min-pass-rate 0.95 --gate-promotion
