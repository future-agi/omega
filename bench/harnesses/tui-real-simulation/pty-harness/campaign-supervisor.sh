#!/bin/zsh
# Corpus-10k campaign supervisor.
#
# Shape chosen deliberately: the previous campaign was killed nine times by a single
# ECONNRESET because one crash took the whole runner down. Everything here exists to make
# a crash cost at most one shard.
#
#   - bounded shards      : a crash loses at most $QUOTA*10 tasks of in-flight work
#   - stratified shards   : every prefix of the campaign is balanced across families, so
#                           early numbers are readable before the run finishes
#   - resume by predicate : select-batch --skip-attempted re-derives the remaining work
#                           from durable artifacts on every iteration; there is no
#                           in-memory cursor to lose
#   - restart on crash    : a non-zero batch-drive exit is logged and the loop continues
#   - append-only stream  : each shard's graded attempts are appended to attempts.jsonl,
#                           so the campaign has one monotonically-growing record
#   - disk floor          : hard stop before the run wedges the machine
#   - memory floor        : hard stop before the colima VM OOMs. This is NOT a performance
#                           guard. The kernel OOM killer in this VM is GLOBAL, not
#                           cgroup-scoped: on 2026-07-26 a swe-bench `conda create` was
#                           reaped and took the OPERATOR's postgres and clickhouse
#                           containers with it. The floor protects those 25 containers,
#                           so it is checked before every shard and never disabled.
#
# It is safe to Ctrl-C this script and re-run the identical command: completed graded
# attempts are excluded by --skip-attempted and are never re-run.
#
# usage: RUN=... CORPUS=... ./campaign-supervisor.sh

set -u

HARNESS="${HARNESS:-${0:A:h}}"
CORPUS="${CORPUS:?set CORPUS to the corpus-10k.json path}"
RUN="${RUN:?set RUN to a run directory OUTSIDE the repository}"
QUOTA="${QUOTA:-25}"          # tasks per family per shard
MAX_SHARDS="${MAX_SHARDS:-400}"
DISK_FLOOR_GB="${DISK_FLOOR_GB:-30}"
# Available MiB inside the colima VM. CALIBRATED, not guessed — recalibrated 2026-07-27
# after the owner upgraded the VM 8GiB -> 24GiB / 8 CPUs specifically to unblock the
# container-heavy families.
#
# Measured 2026-07-27 on the 24GiB VM:
#   - steady state beside the operator's 25 containers   ~16.6-17.0 GiB available
#   - worst probe load (swe-bench conda create + webarena
#     shopping_admin + toolathlon + live campaign shard,
#     ALL CONCURRENT)                                     min 10.1 GiB available
#   - historical damage point (8GiB VM)                   259 MiB available at load 43,
#     where the global OOM took the operator's postgres and clickhouse
#
# 4096 MiB sits far above the old damage point, far below steady state, and above the
# largest observed single-task spike (~1.9GiB conda create), so a shard never starts
# into memory that one task could exhaust. The asymmetry is deliberate: a false stop
# costs one `./campaign-supervisor.sh` re-run, a missed OOM costs the operator's
# database. Prefer the false stop. (Historical 8GiB calibration: floor 260 MiB against
# a ~310-340 MiB operator steady state.)
MEM_FLOOR_MB="${MEM_FLOOR_MB:-4096}"
MODEL="${MODEL:-gpt-5.6-terra}"
# Tasks in flight per shard. 1 = the historical serial shard.
#
# WHY IT IS A KNOB AND NOT A CONSTANT. Serial, this campaign measured 10 min a
# task (shard 1: 10 tasks, 22:14:30Z -> 23:54:02Z). 10 145 corpus records at that
# rate is ~1 690 hours — ~70 days — so the corpus cannot be covered serially.
# Width is the only lever, and it is bounded by the machine rather than by the
# harness: see batch-lane-pool.mjs for what makes concurrent tasks isolated, and
# host-exclusive-lock.mjs for the two host resources (the system clipboard and
# ~/.omega/directory-trust) that must be serialized inside a wide shard.
#
# MEASURED 2026-07-29, same 6 tasks (bfcl x2, evalplus x2, bigcodebench x2), same
# spec, same build, back to back on this host:
#
#   width 1   20.7 min   3.45 min/task   VM min 5 725 MiB   host swap min 218 MiB
#   width 4    7.3 min   1.22 min/task   VM min 5 999 MiB   host swap min 263 MiB
#
#   speedup 2.83x. Verdicts IDENTICAL on all six: same grader, same evidence
#   shape, same accepted/taskOk/reason, zero cross-contamination between
#   captures, six distinct workspaces and six distinct private dirs each run.
#   Provider errors 0/6 at both widths. Peak containers 32 at both widths, and
#   the operator's 25 were all alive afterwards.
#
# Note what the memory numbers say: width 4 did NOT cost more memory than width
# 1. Both floors were set by the rest of the machine, not by the shard — the
# per-lane host footprint is ~140 MiB (batch-drive 38 + run-task 46 + TUI 55),
# so four lanes are ~560 MiB against ~6 GiB available. The binding constraint is
# the VM, and it is the container-heavy families that draw on it.
#
# WHY 4 AND NOT MORE. Untested above 4, and untested for swe-bench / webarena /
# toolathlon concurrency (stratified QUOTA=1 puts at most one task per family in
# a shard, so no two of those have ever run side by side here). The historical
# worst single-task VM spike is ~1.9 GiB (swe-bench conda create); at width 4
# with two container-heavy tasks that is ~4 GiB drawn against ~6 GiB of headroom
# above MEM_FLOOR_MB. Raise this only with the memory watcher's output in hand.
#
# The default stays 1 on purpose. A campaign already in flight must not change
# shape because this file was edited; the operator opts in.
WIDTH="${WIDTH:-1}"
# Families excluded by default because they are ENVIRONMENTALLY blocked on this host, not
# because they fail. Nothing here is a statement about capability, and none of it may be
# reported as a score of any kind.
#
# 2026-07-27, after the 8GiB -> 24GiB VM upgrade, every previously memory-blocked family
# was re-admitted on single-task probe evidence under a memory watchdog
# (~/omega-bench-runs/heavy-probe/): toolathlon and webarena produced durable graded
# attempts with oracle PASS, swe-bench-verified produced a durable graded attempt with
# the official hidden-tests oracle, and VM available memory never fell below 10.1 GiB
# with all probes AND a live campaign shard running concurrently.
#
#   terminal-bench : still excluded, and NOT because of memory. Its corpus-10k.json
#     records predate the current material contract — they carry contentSha256 but not
#     materialSnapshotSha256/testsSnapshotSha256 — so every task dies in setup
#     ("materialSnapshotSha256 must be a lowercase sha256", probe 2026-07-27). The fix is
#     a corpus rebuild, and that MUST NOT happen mid-campaign: the durable-attempt
#     fingerprint binds sourceCorpusSha256 (the whole corpus file hash), so rebuilding
#     corpus-10k.json orphans every completed attempt and restarts the campaign from
#     zero. Re-admit terminal-bench only in a NEW campaign against the rebuilt corpus.
EXCLUDE_FAMILIES="${EXCLUDE_FAMILIES:-terminal-bench}"

mkdir -p "$RUN/runs" "$RUN/ws"
LOG="$RUN/campaign.log"
STREAM="$RUN/attempts.jsonl"

export TUI_SIM_BACKEND="${TUI_SIM_BACKEND:-codex}"
export TUI_SIM_RUN_DIR="$RUN/runs"
export TUI_SIM_WORKSPACE_DIR="$RUN/ws"
export TUI_SIM_MODEL_ISOLATION="${TUI_SIM_MODEL_ISOLATION:-docker}"
export TUI_SIM_BATCH_WIDTH="$WIDTH"
# The SAME floor the supervisor gates shards on, handed to the runner that gates
# lanes on it. Two different numbers for "how much memory is too little" would be
# two different policies, and the one that matters is the one checked while the
# shard is actually running.
export TUI_SIM_VM_FLOOR_MB="$MEM_FLOOR_MB"

log() { print -r -- "[supervisor $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG"; }

# Preflight. `docker info` is NOT a valid health check — it passed for 38 hours while the
# containerd content store was returning EIO on every read and write.
if ! docker image ls >/dev/null 2>&1; then
  log "ABORT: 'docker image ls' fails — the container store is unhealthy. Do not launch."
  exit 2
fi

cd "$HARNESS" || exit 2

for shard in $(seq 1 "$MAX_SHARDS"); do
  FREE=$(df -g "$RUN" | awk 'NR==2{print $4}')
  if [ "$FREE" -lt "$DISK_FLOOR_GB" ]; then
    log "STOP: disk floor reached (${FREE}GiB < ${DISK_FLOOR_GB}GiB)"
    break
  fi

  # Memory floors, on BOTH machines a shard uses. Checked before every shard because the
  # OOM killer inside the VM is global and would reap the operator's containers, not just
  # ours. Waits rather than aborting: memory here is reclaimable, unlike disk.
  #
  # This used to read `colima ssh -- free -m` and nothing else. The runner does not live
  # there: batch-drive.mjs, run-task.mjs and the TUI under test all run on the HOST, whose
  # memory is what the VM's fixed allocation is carved OUT of. On 2026-07-28 shard 1 died
  # with `batch-drive exit 137` (SIGKILL) while that check was reading 10.7-11.3 GiB
  # available and passing on every sample. host-memory-floor.mjs measures both machines and
  # names which one breached; its thresholds and the measurements behind them live there.
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    MEMLINE=$(node host-memory-floor.mjs --vm-floor "$MEM_FLOOR_MB" 2>/dev/null)
    MEMOK=$?
    [ "$MEMOK" -eq 0 ] && break
    log "shard $shard: memory floor — ${MEMLINE:-unreadable} — waiting 60s ($attempt/10)"
    sleep 60
  done
  if [ "$MEMOK" -ne 0 ]; then
    log "STOP: memory stayed below floor for 10min — refusing to risk the operator's containers: ${MEMLINE}"
    break
  fi

  SPEC="$RUN/spec-$shard.json"
  if ! node stratified-shard.mjs --corpus "$CORPUS" --runs-dir "$RUN/runs" \
        --quota "$QUOTA" --seed "$shard" --exclude-families "$EXCLUDE_FAMILIES" > "$SPEC" 2>>"$RUN/select.err"; then
    log "shard $shard: selection failed; backing off 60s"
    sleep 60
    continue
  fi

  COUNT=$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).length))' "$SPEC")
  if [ "$COUNT" = "0" ]; then
    log "DONE: no selectable work remains — every gradeable task has a durable graded attempt"
    break
  fi
  log "shard $shard: $COUNT tasks"

  # Memory is checked BETWEEN shards, and a shard runs for tens of minutes. Measured
  # 2026-07-28 while a shard was live: VM available dipped to 3 511 MiB — below the
  # configured 4 096 MiB floor — and nothing observed it, because nothing was looking. This
  # watcher samples both machines throughout the shard and logs every breach, so a shard
  # that dies to memory says so instead of leaving an unattributed exit 137.
  #
  # It still only OBSERVES, but the reason changed. It used to be that the shard's
  # footprint (~60 MiB RSS) was too small for lowering concurrency to be the fix, because
  # concurrency was already 1. At WIDTH > 1 the shard IS a meaningful consumer — so
  # batch-drive now samples these same floors itself, before launching each lane, and
  # halves its width rather than adding another process that decides to kill things. One
  # authority for "there is too much in flight", and it is the one holding the queue.
  node host-memory-floor.mjs --watch 30 --vm-floor "$MEM_FLOOR_MB" 2>/dev/null \
    | while IFS= read -r line; do log "shard $shard: memory $line"; done &
  MEMWATCH=$!

  # A crash here is expected and survivable. Do not abort the campaign on it.
  node batch-drive.mjs "$SPEC" "corpus10k-$shard" --model "$MODEL" >>"$LOG" 2>&1
  STATUS=$?
  kill "$MEMWATCH" 2>/dev/null
  wait "$MEMWATCH" 2>/dev/null
  log "shard $shard: batch-drive exit $STATUS"
  if [ "$STATUS" -eq 137 ]; then
    # 137 = 128+SIGKILL. The runner did not choose this. Record what the machine looked
    # like the moment it happened, beside the watcher's samples above.
    log "shard $shard: SIGKILL — machine at exit: $(node host-memory-floor.mjs --vm-floor "$MEM_FLOOR_MB" 2>/dev/null)"
  fi

  # Append this shard's per-task records to the campaign-wide append-only stream.
  # result.json now also CARRIES FORWARD durable rows from earlier shards (that is what
  # makes `--skip-attempted` see completed work across shard boundaries), so the append
  # is filtered to the current shard's spec — carried rows were already streamed by the
  # shard that produced them, and re-appending them would duplicate the stream every
  # shard.
  node -e '
    const { readFileSync, appendFileSync, existsSync } = require("node:fs");
    const [resultPath, streamPath, shard, specPath] = process.argv.slice(1);
    if (!existsSync(resultPath)) process.exit(0);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    const specIds = new Set(JSON.parse(readFileSync(specPath, "utf8")).map((task) => task.id));
    for (const row of result.results ?? []) {
      if (!specIds.has(row.id)) continue;
      appendFileSync(streamPath, JSON.stringify({ shard: Number(shard), ...row }) + "\n");
    }
  ' "$RUN/runs/result.json" "$STREAM" "$shard" "$SPEC" 2>>"$RUN/select.err"

  sleep 15
done

log "supervisor exit"
