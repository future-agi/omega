#!/usr/bin/env bash
# Compatibility entry point. The Python runner owns the script(1) process group and cleanup.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
exec python3 "$SCRIPT_DIR/drive.py" "$@"
