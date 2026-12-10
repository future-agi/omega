#!/usr/bin/env bash
set -euo pipefail
test "$(bash total.sh)" = "50"
