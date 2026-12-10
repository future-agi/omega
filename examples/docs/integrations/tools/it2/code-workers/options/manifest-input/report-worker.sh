#!/bin/sh
# A stand-in worker that reports what it received: its arguments, its stdin, its working directory
# and two variables. With --sleep it hangs, to show a timeout.
if [ "${1:-}" = "--sleep" ]; then sleep 30; fi
printf 'args: %s\n' "$*"
printf 'stdin: %s\n' "$(cat)"
printf 'cwd: %s\n' "$(basename "$PWD")"
printf 'DEPLOY_REGION: %s, UPSTREAM_TOKEN: %s\n' "${DEPLOY_REGION:-unset}" "${UPSTREAM_TOKEN:-unset}"
