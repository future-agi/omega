#!/bin/sh
# Challenge 3 of "Work with the terminal agent": run the agent from a script, as a CI job would. The
# test runs this file in a new greet project, with `omega` on PATH and OMEGA_MODEL_BASE_URL naming the
# scripted model. The page shows the lines after `set -e`.
set -e
printf '%s\n' '/mode auto-edit' 'Fix the failing test in src/greet.mjs.' |
  omega chat --backend gateway --json > session.jsonl
node test.mjs
