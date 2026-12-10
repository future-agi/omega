/**
 * Bounded-width concurrency for one benchmark shard.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 *
 * `batch-drive.mjs` runs `for (const task of spec)` with `spawnSync`. Measured on
 * the live corpus-10k campaign, shard 1 took 100 minutes for 10 tasks — 10 min a
 * task. 10 145 corpus records at that rate is ~1 690 hours, ~70 days. The corpus
 * cannot be covered serially, so the shard has to run tasks side by side.
 *
 * ── WHY A PROCESS POOL AND NOT AN ASYNC LOOP ────────────────────────────────
 *
 * The per-task body in batch-drive is ~730 lines of straight-line synchronous
 * code: `spawnSync` for the runner, and again for screen-snapshot, diagnose,
 * timeline, docker and curl. Making that body concurrent in one process means
 * rewriting every one of those into async, which changes the code path that
 * produces the verdict. The requirement is a speedup that does not change
 * results, and the cheapest way to be SURE of that is to not touch the path at
 * all: each task runs in its own `batch-drive.mjs` child, at width 1, over a
 * one-task spec. The concurrent runner and the serial runner therefore execute
 * the same instructions per task; only the number of them in flight differs.
 *
 * One child per TASK rather than one child per lane is deliberate:
 *   - a crash costs exactly one task, not a lane's remaining queue;
 *   - the queue is pulled, so a slow task cannot strand a lane (no stragglers);
 *   - width can be lowered mid-shard simply by not launching the next one.
 *
 * ── WHAT MAKES IT SAFE TO SHARE ONE RUN DIRECTORY ───────────────────────────
 *
 * Children share `TUI_SIM_RUN_DIR` and `TUI_SIM_WORKSPACE_DIR` with the parent,
 * and they must: a result row records its evidence path RELATIVE to the run
 * directory, and `verifiedRawPtyEvidence` re-resolves it against the directory
 * holding the result file. Give a child its own run directory and every row it
 * produces stops verifying the moment the parent merges it — the campaign would
 * silently re-offer finished work forever.
 *
 * Sharing is safe because the per-task names are already unique:
 *   - captures are `<runDir>/<safeId(task.id)>.raw`, and a spec never repeats an id;
 *   - private dirs and workspaces are `task-<n>-<uuid>` (`anonymousTaskStem`);
 *   - the SWE-bench lease is sha256(workspace)[0..16], so it inherits that uuid;
 *   - WebArena container names carry a per-request nonce hash, and its host port
 *     is allocated by `docker run --publish` with retry-on-conflict, which is
 *     bind-and-hold rather than check-then-use.
 *
 * The two things that were NOT safe are fixed at their source rather than worked
 * around here: the shared content-addressed capture blob store created its shard
 * directories with a check-then-`mkdirSync` race (`pty-capture-writer.mjs`), and
 * `result.json` had exactly one name, so every child would clobber the parent's
 * ledger (`TUI_SIM_RESULT_BASENAME`, consumed by `batch-drive.mjs`).
 *
 * ── FAIL-SAFE, NEVER FAIL-FAST ──────────────────────────────────────────────
 *
 * Width only ever goes DOWN. The pool halves it when the machine says it is out
 * of memory or when the provider starts refusing, and never raises it again
 * inside a shard — a width that oscillates would make the run's throughput
 * unattributable, and the campaign gets a fresh width every shard anyway. The
 * floor is 1, so degradation ends at the serial behaviour that already works
 * rather than at a crash.
 *
 * Everything here is pure or injected, so the policy is unit-tested without a
 * machine in the state it describes and without spawning anything.
 */

/** Serial. The default must never silently change an existing campaign's shape. */
export const DEFAULT_BATCH_WIDTH = 1;
/**
 * Refuse anything wider than this outright.
 *
 * Not a performance ceiling — a blast radius. Each task holds a PTY, a node
 * tree and at least one container, and the colima VM's OOM killer is global
 * rather than cgroup-scoped: on 2026-07-26 it reaped the operator's postgres and
 * clickhouse. A typo of `TUI_SIM_BATCH_WIDTH=40` must not be the thing that
 * decides how many containers exist.
 */
export const MAX_BATCH_WIDTH = 12;
/** Consecutive provider failures that mean "the credential is the bottleneck, not the model". */
export const DEFAULT_PROVIDER_FAILURE_THRESHOLD = 2;
/** How long to wait for memory to come back before giving up on launching more. */
export const DEFAULT_HEALTH_BACKOFF_MS = 30_000;
/** Consecutive health refusals with nothing in flight before the pool stops launching. */
export const DEFAULT_HEALTH_MAX_WAITS = 20;
/**
 * Consecutive lanes that died before reaching a model before the pool stops launching.
 *
 * A broken harness does not fail slowly. On 2026-07-28 `run-task.mjs` was written 19 seconds
 * before the module it imports from, and every lane launched in that window threw
 * `ReferenceError` at load. Nine tasks were consumed in those 19 seconds, because a task that
 * crashes at startup costs ~2s instead of the ~10min a real attempt costs. The per-task report
 * was already loud, but nothing STOPPED — so the queue drained at 300x speed into a build that
 * could not run. Loudness is not arrest.
 *
 * Three, not two: a single benchmark family with a genuinely bad fixture can fail setup twice in
 * a row without the harness being broken. Three consecutive lanes that never reached a model is
 * a statement about the build, not about the tasks.
 */
export const DEFAULT_SETUP_FAILURE_THRESHOLD = 3;

export const BATCH_WIDTH_ENV = "TUI_SIM_BATCH_WIDTH";
export const RESULT_BASENAME_ENV = "TUI_SIM_RESULT_BASENAME";

/**
 * The width this shard should run at.
 *
 * Environment-only on purpose. `batch-drive.mjs` forwards its trailing argv to
 * the Omega process under test, and `assertHarnessOwnsBenchmarkState` exists to
 * stop a task from reaching into that argv; adding a runner flag there would put
 * a scheduling decision on the same wire as benchmark state. Every other knob in
 * this harness is a `TUI_SIM_*` variable, and the supervisor already exports
 * several.
 */
export function resolveBatchWidth(env = process.env) {
  const raw = String(env[BATCH_WIDTH_ENV] ?? "").trim();
  if (raw.length === 0) return DEFAULT_BATCH_WIDTH;
  const width = Number(raw);
  if (!Number.isSafeInteger(width) || width < 1) {
    throw new Error(`${BATCH_WIDTH_ENV} must be a positive integer; received ${raw}`);
  }
  if (width > MAX_BATCH_WIDTH) {
    throw new Error(`${BATCH_WIDTH_ENV}=${width} exceeds the maximum supported width ${MAX_BATCH_WIDTH}`);
  }
  return width;
}

/** Docker-safe, filename-safe token identifying one task's lane artifacts. */
export function laneToken(taskIndex, nonce) {
  const index = Number(taskIndex);
  if (!Number.isSafeInteger(index) || index < 0) throw new TypeError("laneToken needs a non-negative task index");
  const suffix = String(nonce ?? "").replace(/[^a-z0-9]+/giu, "").slice(0, 12).toLowerCase();
  if (suffix.length === 0) throw new TypeError("laneToken needs a non-empty alphanumeric nonce");
  return `lane-${index + 1}-${suffix}`;
}

/**
 * Where a child writes its own result ledger.
 *
 * A DIFFERENT BASENAME IN THE SAME DIRECTORY, which is the whole trick. Evidence
 * verification takes the result file's directory as the root it resolves
 * relative evidence paths against (and steps out of `.private` when it is one),
 * so a child's rows verify exactly as the parent's do — while
 * `select-batch --skip-attempted` walks for paths ending in `/result.json` and
 * therefore never sees a half-finished lane file as campaign truth.
 */
export function laneResultBasename(token) {
  const clean = String(token ?? "").trim();
  if (!/^lane-[0-9]+-[a-z0-9]+$/u.test(clean)) throw new TypeError(`invalid lane token: ${token}`);
  return `result.${clean}.json`;
}

/** Is this basename a lane ledger rather than the campaign's own? */
export function isLaneResultBasename(name) {
  return /^result\.lane-[0-9]+-[a-z0-9]+\.json$/u.test(String(name ?? ""));
}

/**
 * The next width, given what just happened. Pure.
 *
 * Halving rather than decrementing: both signals mean "there is too much in
 * flight", and stepping down by one from 6 would take four more failures to
 * reach a width that works, each costing a task. Halving reaches the floor in
 * log steps. The floor is 1 — never 0, which would deadlock the queue.
 */
export function nextLaneWidth(width, { memoryBreached = false, providerSaturated = false, floor = 1 } = {}) {
  const current = Number(width);
  const bottom = Math.max(1, Number(floor) || 1);
  if (!Number.isSafeInteger(current) || current < 1) throw new TypeError("width must be a positive integer");
  if (!memoryBreached && !providerSaturated) return current;
  return Math.max(bottom, Math.floor(current / 2));
}

/**
 * Does this outcome mean OUR provider concurrency caused the failure?
 *
 * Deliberately narrow. A wrong answer, a failing oracle and a task that ran out
 * of turns are all model results and must never lower the width — that would let
 * a hard family look like a rate limit. Only transport-level refusals count, and
 * the caller supplies the classifier that the rest of the harness already uses
 * so there is one definition of "provider failure", not two.
 */
export function providerSaturationSignal(outcomes, threshold = DEFAULT_PROVIDER_FAILURE_THRESHOLD) {
  const limit = Math.max(1, Number(threshold) || DEFAULT_PROVIDER_FAILURE_THRESHOLD);
  const recent = Array.isArray(outcomes) ? outcomes.slice(-limit) : [];
  return recent.length >= limit && recent.every((failed) => failed === true);
}

/**
 * Run `tasks` with at most `width` in flight, pulling from the queue.
 *
 * `start(task, index)` returns a promise for one task's outcome; nothing here
 * knows what a task or an outcome IS, which is what lets the scheduling policy
 * be tested without Docker, a PTY or a provider.
 *
 * Returns outcomes in TASK ORDER, not completion order: a shard's ledger must
 * not depend on which task happened to finish first, or two runs of the same
 * spec would produce different files for reasons that have nothing to do with
 * the tasks.
 */
export async function runLanePool({
  tasks,
  width,
  start,
  floor = 1,
  health,
  isProviderFailure = () => false,
  isSetupFailure = () => false,
  onWidthChange,
  onSkipped,
  onHalt,
  healthBackoffMs = DEFAULT_HEALTH_BACKOFF_MS,
  healthMaxWaits = DEFAULT_HEALTH_MAX_WAITS,
  providerFailureThreshold = DEFAULT_PROVIDER_FAILURE_THRESHOLD,
  setupFailureThreshold = DEFAULT_SETUP_FAILURE_THRESHOLD,
  wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const queue = Array.isArray(tasks) ? tasks.map((task, index) => ({ task, index })) : [];
  if (typeof start !== "function") throw new TypeError("runLanePool needs a start(task, index) function");
  let effectiveWidth = Number(width);
  if (!Number.isSafeInteger(effectiveWidth) || effectiveWidth < 1) {
    throw new TypeError("runLanePool needs a positive integer width");
  }

  const outcomes = new Array(queue.length);
  const skipped = [];
  const inFlight = new Map();
  const providerHistory = [];
  let healthWaits = 0;
  let launching = true;
  let peakInFlight = 0;
  let consecutiveSetupFailures = 0;
  let haltReason;

  const lowerWidth = (reason) => {
    const next = nextLaneWidth(effectiveWidth, {
      memoryBreached: reason === "memory",
      providerSaturated: reason === "provider",
      floor,
    });
    if (next === effectiveWidth) return;
    const previous = effectiveWidth;
    effectiveWidth = next;
    onWidthChange?.(next, previous, reason);
  };

  const settleOne = async () => {
    const settled = await Promise.race(inFlight.values());
    inFlight.delete(settled.index);
    outcomes[settled.index] = settled.outcome;
    const failed = isProviderFailure(settled.outcome) === true;
    providerHistory.push(failed);
    if (failed && providerSaturationSignal(providerHistory, providerFailureThreshold)) {
      providerHistory.length = 0;
      lowerWidth("provider");
    } else if (!failed) {
      providerHistory.length = 0;
    }

    // A lane that never reached a model says nothing about the model. Enough of them in a row
    // says something about the build, and the only useful response is to stop feeding it tasks.
    // Narrowing width would not help: every lane is running the same broken tree.
    if (isSetupFailure(settled.outcome) === true) {
      consecutiveSetupFailures += 1;
      if (consecutiveSetupFailures >= Math.max(1, Number(setupFailureThreshold) || DEFAULT_SETUP_FAILURE_THRESHOLD)
        && launching) {
        // Same contract as the health path: stop LAUNCHING, let everything in flight finish and
        // be graded, and report the remainder unstarted so the campaign re-offers it.
        launching = false;
        haltReason = "setup-failures";
        onHalt?.("setup-failures", consecutiveSetupFailures);
      }
    } else {
      consecutiveSetupFailures = 0;
    }
  };

  while (queue.length > 0 || inFlight.size > 0) {
    if (launching && queue.length > 0 && inFlight.size < effectiveWidth) {
      const verdict = health === undefined ? { ok: true } : await health();
      if (verdict?.ok === false) {
        lowerWidth("memory");
        if (inFlight.size > 0) {
          await settleOne();
          continue;
        }
        healthWaits += 1;
        if (healthWaits >= healthMaxWaits) {
          // Stop LAUNCHING, not the shard. Everything already running is allowed
          // to finish and be graded; the rest is reported unstarted so the
          // campaign re-offers it rather than recording a verdict the machine,
          // not the model, produced.
          launching = false;
          continue;
        }
        await wait(healthBackoffMs);
        continue;
      }
      healthWaits = 0;
      const { task, index } = queue.shift();
      const promise = Promise.resolve()
        .then(() => start(task, index))
        .then(
          (outcome) => ({ index, outcome }),
          // The task travels WITH the error. Without it the caller has an
          // failure it cannot attribute to a task record, and a benchmark
          // failure that cannot name its task cannot be re-offered.
          (error) => ({
            index,
            outcome: { task, error: error instanceof Error ? error : new Error(String(error)) },
          }),
        );
      inFlight.set(index, promise);
      peakInFlight = Math.max(peakInFlight, inFlight.size);
      continue;
    }
    if (inFlight.size > 0) {
      await settleOne();
      continue;
    }
    // Not launching and nothing in flight: whatever is left never starts.
    for (const entry of queue.splice(0)) {
      skipped.push(entry);
      onSkipped?.(entry.task, entry.index);
    }
  }

  return { outcomes, skipped, finalWidth: effectiveWidth, peakInFlight, haltReason };
}
