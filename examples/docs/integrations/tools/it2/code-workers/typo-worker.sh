#!/bin/sh
# A stand-in for a coding CLI: it reads its task on stdin, edits files in the directory it runs in,
# and reports what it did. Point a manifest at your real coding CLI instead.
task=$(cat)
echo "worker got: $task"
case "$task" in
  *typo*)
    sed 's/Helo/Hello/' greet.sh > greet.sh.tmp && mv greet.sh.tmp greet.sh
    echo "worker: fixed the typo in greet.sh"
    ;;
  *)
    echo "worker: nothing to change"
    ;;
esac
if [ -n "${UPSTREAM_TOKEN:-}" ]; then echo "worker: UPSTREAM_TOKEN is visible"; else echo "worker: UPSTREAM_TOKEN is not visible"; fi
