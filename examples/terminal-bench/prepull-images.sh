#!/usr/bin/env bash
# prepull-images.sh — Phase 7C infra repair for the Terminal-Bench 2.0 lane.
#
# WHY: the 2026-06-12 full run lost 14/89 tasks to a containerd content-store race
# (`failed commit on ref ... rename .../ingest/...: no such file or directory`) plus
# 600s env-start timeouts. Root cause (found in a full Terminal-Bench 2 run): the
# run script's disk guard ran `docker image prune -af` every 210s WHILE Harbor pulled
# images concurrently (n>=2) — a prune racing a pull corrupts the content store, and
# heavy images then time out on a cold pull.
#
# FIX: pull every task image SERIALLY (one at a time — no concurrent pulls to race the
# content store), with retries, BEFORE the benchmark runs, so each trial starts from a
# warm cache. The disk guard here only ever prunes DANGLING images (`prune -f`, never
# `-af`) and never while a pull is in flight (the loop is serial), so it cannot corrupt
# the store. This is an infra-quality fix (it does NOT modify task timeouts/resources or
# touch task content) — safe for a leaderboard submission run on clean infra.
#
# USAGE:
#   DOCKER_HOST=unix:///Users/<you>/.colima/default/docker.sock \
#     bash examples/terminal-bench/prepull-images.sh [tasks-file] [tag] [min-free-gib]
# Defaults: tasks-file=examples/terminal-bench/tb2-tasks.txt  tag=20251031  min-free-gib=20
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TASKS_FILE="${1:-$HERE/tb2-tasks.txt}"
TAG="${2:-20251031}"
REGISTRY="alexgshaw"          # Terminal-Bench 2.0 prebuilt image namespace
MIN_FREE_GIB="${3:-20}"
RETRIES=3

[ -f "$TASKS_FILE" ] || { echo "FATAL: tasks file not found: $TASKS_FILE" >&2; exit 2; }
command -v docker >/dev/null 2>&1 || { echo "FATAL: docker not on PATH" >&2; exit 2; }

free_gib() { df -g / 2>/dev/null | awk 'NR==2{print $4}'; }

total=$(grep -cve '^[[:space:]]*$' "$TASKS_FILE")
i=0; ok=0; failed=0; failed_list=""
echo "[prepull] $total images from $TASKS_FILE  tag=$TAG  min-free=${MIN_FREE_GIB}GiB"

while IFS= read -r task; do
  task="$(echo "$task" | tr -d '[:space:]')"
  [ -z "$task" ] && continue
  i=$((i+1))
  img="$REGISTRY/$task:$TAG"

  # Safe disk guard: only ever prune DANGLING images, and only between (never during) pulls.
  free="$(free_gib)"; free="${free:-0}"
  if [ "$free" -lt "$MIN_FREE_GIB" ]; then
    echo "[prepull] free=${free}GiB < ${MIN_FREE_GIB} — pruning DANGLING only (safe, no -a)"
    docker image prune -f >/dev/null 2>&1
    colima ssh -- sudo fstrim -a >/dev/null 2>&1 || true
    free="$(free_gib)"; free="${free:-0}"
    if [ "$free" -lt "$MIN_FREE_GIB" ]; then
      echo "[prepull] STILL low (${free}GiB). Stopping cleanly at $i/$total — re-run after freeing space." >&2
      break
    fi
  fi

  if docker image inspect "$img" >/dev/null 2>&1; then
    echo "[prepull] $i/$total cached  $img"
    ok=$((ok+1)); continue
  fi

  pulled=0
  for attempt in $(seq 1 "$RETRIES"); do
    echo "[prepull] $i/$total pull (try $attempt/$RETRIES)  $img  free=${free}GiB"
    if docker pull "$img" >/dev/null 2>&1; then pulled=1; break; fi
    sleep 5
  done
  if [ "$pulled" -eq 1 ]; then ok=$((ok+1)); else
    failed=$((failed+1)); failed_list="$failed_list $task"
    echo "[prepull] FAILED after $RETRIES tries: $img" >&2
  fi
done < "$TASKS_FILE"

echo "[prepull] done: $ok ok, $failed failed of $total"
[ -n "$failed_list" ] && echo "[prepull] failed:$failed_list" >&2
# Non-zero only if something actually failed, so the caller can gate the run on a warm cache.
[ "$failed" -eq 0 ]
