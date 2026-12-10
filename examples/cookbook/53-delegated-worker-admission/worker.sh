#!/bin/sh
# Cookbook 53's stand-in for a third-party coding CLI. Omega hands it the task on stdin and runs it in
# the workspace it should edit. A task that mentions the typo gets a one-line fix in greet.sh; any other
# task (the admission trial) changes nothing. WORKER_FIX and WORKER_EXIT play a sloppy or a crashing worker.
# The worker starts from a minimal environment: they arrive by name with --pass-env (admitWorker) or as KEY=value with --env (runJob).
task=$(cat)
printf 'worker got: %s\n' "$task"
case "$task" in
  *typo*)
    sed "s/Helo/${WORKER_FIX:-Hello}/" greet.sh > greet.sh.tmp && mv greet.sh.tmp greet.sh
    echo "worker: replaced Helo with ${WORKER_FIX:-Hello} in greet.sh"
    ;;
  *)
    echo "worker: no file changes for this task"
    ;;
esac
exit "${WORKER_EXIT:-0}"
