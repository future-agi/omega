#!/bin/sh
# The stand-in coding CLI for "Admit delegated workers". Omega hands it the task on stdin and runs it
# in the repository it should edit. A task that mentions the typo gets a one-line fix in greet.sh;
# any other task, such as the admission trial, changes nothing. To play a worker that crashes, the test
# writes an exit code to ../worker-exit, or passes WORKER_EXIT with --pass-env (a worker does not see
# the omega process's environment unless a flag hands it over).
task=$(cat)
printf 'worker got: %s\n' "$task"
case "$task" in
  *typo*)
    sed "s/Helo/Hello/" greet.sh > greet.sh.tmp && mv greet.sh.tmp greet.sh
    echo "worker: fixed the greeting in greet.sh"
    ;;
  *)
    echo "worker: no file changes for this task"
    ;;
esac
exit "${WORKER_EXIT:-$(cat ../worker-exit 2>/dev/null || echo 0)}"
