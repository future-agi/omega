/**
 * sleep-daemon.ts
 *
 * Protocol: omega-sleep-daemon/v0
 *
 * Autonomous sleep daemon: a governed, default-OFF loop that drives the
 * MemoryRestCycleRunner on a rhythm without being externally prompted — the
 * same way humans sleep on a schedule rather than waiting for a request.
 *
 * Position in the chain:
 *   (server worker `setInterval`) → SleepDaemon.runSleepCheck()
 *     → reconcileMemory()                    (memory-reconciliation.ts) [optional]
 *     → MemoryRestCycleRunner.tick()         (memory-rest-cycle-runner.ts)
 *       → decideRestCycle()                  (memory-rest-cycle-scheduler.ts)
 *         → applyConsolidation()             (memory-consolidation-apply.ts)
 *
 * The RECONCILIATION step is the biological "sleep makes memory BETTER, not just
 * smaller" organ.  Each autonomous sleep, when a memory population is available,
 * RECONCILES it (abstraction / contradiction resolution / re-weighting) and
 * attaches the resulting governed proposal to the sleep-session receipt.  The
 * proposal is advisory-only (`applied: false`); the consolidation step the runner
 * drives is the gated enactor.  This makes a sleep a true rest cycle rather than
 * a prune-only pass.
 *
 * Invariants:
 * - Default-OFF: nothing constructs a SleepDaemon or calls runSleepDaemon
 *   unless a server worker or the runner's opt-in scheduled hook explicitly
 *   wires it. Import alone has zero effect.
 * - Default byte-identical: when no memory population is supplied (no
 *   `memoriesProvider` config and no per-check `memories`), the reconcile step is
 *   skipped entirely and the receipt has no `reconciliation` field — identical to
 *   the prune-only daemon.
 * - Deterministic: clock is always injected. No wall-clock reads at call sites.
 *   No Math.random.  The reconcile step inherits the daemon's clock as its `now`.
 * - Composes, never reimplements: ALL scheduling logic lives in shouldTick +
 *   MemoryRestCycleRunner (which itself composes decideRestCycle +
 *   applyConsolidation); ALL reconciliation logic lives in reconcileMemory. This
 *   module is pure orchestration.
 * - The driving loop (`setInterval`) belongs to the caller/server worker.
 *   The per-check DECISION + accumulation logic is here and fully testable.
 * - No edits needed to: memory.ts, index.ts, or any other barrel/runtime file.
 */

import {
  MemoryRestCycleRunner,
  shouldTick,
  type PressureSummaryProvider,
  type RestCycleRunnerConfig,
  type RestCycleTickReceipt
} from "./memory-rest-cycle-runner.js";
import {
  reconcileMemory,
  type ReconcileMemoryOptions,
  type ReconciliationResult
} from "@omega/memory/machinery";
import type { JsonObject, MemoryRecord } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SLEEP_DAEMON_PROTOCOL = "omega-sleep-daemon/v0" as const;

// ---------------------------------------------------------------------------
// Sleep check result types
// ---------------------------------------------------------------------------

/**
 * Why the daemon decided it is awake (not due to sleep) on this check.
 */
export type SleepDaemonAwakeReason =
  | "interval_not_elapsed"   // min-interval between checks not reached
  | "idle_suppressed"        // caller signals the system is actively idle-locked
  | "pressure_not_due"       // runner's shouldTick passed but scheduler said not_due
  | "memory_pressure_low";   // pressure-threshold gate (low-pressure shortcut)

/**
 * A single sleep-session receipt emitted when the daemon ran a consolidation tick.
 * Carries everything needed for audit, rollback, and monitoring.
 */
export interface SleepSessionReceipt {
  readonly protocol: typeof OMEGA_SLEEP_DAEMON_PROTOCOL;
  /** ISO-8601 timestamp of this sleep session. */
  readonly sleptAt: string;
  /** The check number (1-based) within the current daemon run that fired sleep. */
  readonly checkIndex: number;
  /** The underlying tick receipt from MemoryRestCycleRunner. */
  readonly tickReceipt: RestCycleTickReceipt;
  /**
   * Rollback reference from the consolidation apply.
   * Present when the apply step ran with apply:true and captured a bundle.
   */
  readonly rollbackRef?: JsonObject;
  /**
   * Number of consolidation actions in the plan that fired.
   */
  readonly consolidatedActionCount: number;
  /**
   * The governed RECONCILIATION proposal computed for this sleep, when a memory
   * population was available (via `memoriesProvider` config or a per-check
   * `memories` override).  Advisory-only: every proposal carries `applied: false`
   * — the consolidation the runner drives is the gated enactor.  ABSENT when no
   * memory population was supplied (default byte-identical, prune-only sleep).
   */
  readonly reconciliation?: ReconciliationResult;
  /** Optional daemon-level metadata. */
  readonly metadata?: JsonObject;
}

/**
 * The result of a single `runSleepCheck` call.
 *
 * - When `slept === true`: a sleep session happened; `sleepReceipt` is present
 *   and `lastSleptAt` is updated to this check's timestamp.
 * - When `slept === false`: no sleep occurred; `awakeReason` explains why.
 */
export type SleepCheckResult =
  | {
      readonly slept: true;
      readonly checkedAt: string;
      readonly lastSleptAt: string;
      readonly sleepReceipt: SleepSessionReceipt;
    }
  | {
      readonly slept: false;
      readonly checkedAt: string;
      readonly lastSleptAt: string | undefined;
      readonly awakeReason: SleepDaemonAwakeReason;
    };

// ---------------------------------------------------------------------------
// Daemon state
// ---------------------------------------------------------------------------

/**
 * Mutable daemon state threaded through each check call.
 * The caller (or `runSleepDaemon`) owns and advances this state.
 */
export interface SleepDaemonState {
  /**
   * ISO-8601 timestamp of the last sleep session (undefined if never slept).
   */
  lastSleptAt: string | undefined;
  /**
   * ISO-8601 timestamp of the last check call (undefined if never checked).
   */
  lastCheckedAt: string | undefined;
  /**
   * Running count of total checks performed.
   */
  checkCount: number;
  /**
   * Running count of sleep sessions performed.
   */
  sleepCount: number;
  /**
   * All sleep-session receipts accumulated during the current run.
   * Grows only when `slept === true`.
   */
  readonly sleepReceipts: SleepSessionReceipt[];
}

// ---------------------------------------------------------------------------
// Daemon configuration
// ---------------------------------------------------------------------------

/**
 * Configuration for the SleepDaemon.
 *
 * All mutation-enabling fields default to the safest value (off / dry-run).
 * The daemon inherits the runner's `applyEnabled: false` default — it will
 * only materialize consolidation when the caller explicitly sets it.
 */
export interface SleepDaemonConfig {
  /**
   * Minimum milliseconds between CHECK calls (independent of the runner's own
   * minIntervalMs).  The daemon short-circuits immediately if the time since
   * `state.lastCheckedAt` is below this floor.
   * Default: 30_000 (30 s).
   */
  readonly checkIntervalMs?: number;

  /**
   * Minimum milliseconds between consecutive sleep sessions (passed through
   * to the inner MemoryRestCycleRunner as `minIntervalMs`).
   * Default: 3_600_000 (1 h).
   */
  readonly sleepIntervalMs?: number;

  /**
   * When true, idle is considered "active session in progress" and
   * the runner's tick is suppressed.  Callers inject this per-check.
   * Default used by the bounded driver: false.
   */
  readonly defaultIdle?: boolean;

  /**
   * Forwarded verbatim to MemoryRestCycleRunner.
   * Must be `true` for real consolidation to occur.  Default: false (dry-run).
   */
  readonly applyEnabled?: boolean;

  /**
   * Forwarded to the runner (the store port for real apply).
   */
  readonly store?: RestCycleRunnerConfig["store"];

  /**
   * Forwarded to the runner's scheduler thresholds.
   */
  readonly schedulerThresholds?: RestCycleRunnerConfig["schedulerThresholds"];

  /**
   * Optional actor id forwarded to the runner.
   */
  readonly actorId?: string;

  /**
   * Injected pressure provider (forwarded to MemoryRestCycleRunner).
   */
  readonly pressureProvider: PressureSummaryProvider;

  /**
   * OPTIONAL injected memory-population provider.  When present, each sleep
   * session that fires RECONCILES the returned population (abstraction /
   * contradiction resolution / re-weighting) and attaches the proposal to the
   * sleep-session receipt.  A per-check `memories` override takes precedence over
   * this provider.
   *
   * When ABSENT (and no per-check `memories`), the reconcile step is skipped
   * entirely — the sleep is prune-only and byte-identical to the historical
   * daemon.  The provider is only consulted when a sleep actually fires, so it is
   * never called on awake/not-due checks.
   */
  readonly memoriesProvider?: () => Promise<readonly MemoryRecord[]> | readonly MemoryRecord[];

  /**
   * OPTIONAL reconciliation options forwarded verbatim to `reconcileMemory`
   * (clusterer, signals, thresholds, idFactory).  The reconcile run's `now` is
   * always pinned to the daemon's clock reading for this check (any `now` here is
   * overridden), preserving determinism.
   */
  readonly reconcileOptions?: ReconcileMemoryOptions;

  /**
   * Injected clock.  Must return an ISO-8601 "now" string.
   * Never reads wall-clock unless this defaults.
   * Default: `() => new Date().toISOString()`.
   */
  readonly clock?: () => string;

  /**
   * Optional metadata written into SleepSessionReceipt.
   */
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// createSleepDaemon
// ---------------------------------------------------------------------------

/**
 * A sleep daemon wrapping a `MemoryRestCycleRunner` with an additional
 * check-level interval gate and per-check decision accumulation.
 *
 * Default-OFF: constructing this class has zero side effects.  Call
 * `runSleepCheck()` from a server worker's `setInterval`.
 *
 * Usage (dry-run, safe to call anywhere):
 * ```ts
 * const daemon = createSleepDaemon({ pressureProvider, clock });
 * const state  = createDaemonState();
 * const result = await daemon.runSleepCheck(state, { idle: false });
 * ```
 *
 * Usage (real apply, explicit opt-in required):
 * ```ts
 * const daemon = createSleepDaemon({
 *   pressureProvider,
 *   clock,
 *   applyEnabled: true,
 *   store: myPort
 * });
 * ```
 */
export interface SleepDaemon {
  /**
   * Run one autonomous sleep check.  Returns a `SleepCheckResult` describing
   * whether the daemon slept (consolidated) or remained awake (and why).
   *
   * The caller must advance `state` between calls (the returned result carries
   * the updated `lastSleptAt`; callers update the state manually, or use
   * `runSleepDaemon` which does this automatically).
   *
   * @param state  Mutable daemon state (updated in place by this call).
   * @param opts   Per-check options (idle flag, optional clock override, and an
   *               optional `memories` population to reconcile this sleep).  A
   *               per-check `memories` array takes precedence over the config's
   *               `memoriesProvider`.
   */
  runSleepCheck(
    state: SleepDaemonState,
    opts?: { idle?: boolean; clock?: () => string; memories?: readonly MemoryRecord[] }
  ): Promise<SleepCheckResult>;
}

/**
 * Factory that wires a SleepDaemon from config.
 * Constructs the inner MemoryRestCycleRunner; nothing runs until
 * `runSleepCheck` is called.
 */
export function createSleepDaemon(config: SleepDaemonConfig): SleepDaemon {
  const {
    checkIntervalMs = 30_000,
    sleepIntervalMs = 3_600_000,
    applyEnabled = false,
    store,
    schedulerThresholds,
    actorId,
    pressureProvider,
    memoriesProvider,
    reconcileOptions,
    clock: configClock = () => new Date().toISOString(),
    metadata
  } = config;

  // Mutable clock slot: the runner uses this reference at call-time, so
  // per-check clock overrides (injected by the stepped driver) propagate into
  // the runner's `shouldTick` and `tickedAt` without rebuilding the runner.
  let activeClock: () => string = configClock;

  // Build the inner runner once (stateless, reusable across checks).
  // The runner's clock is a thunk that delegates to `activeClock`, so the
  // stepping clock injected per-check is always reflected inside the runner.
  const runner = new MemoryRestCycleRunner(pressureProvider, () => activeClock(), {
    minIntervalMs: sleepIntervalMs,
    applyEnabled,
    ...(store !== undefined ? { store } : {}),
    ...(schedulerThresholds !== undefined ? { schedulerThresholds } : {}),
    ...(actorId !== undefined ? { actorId } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });

  return {
    async runSleepCheck(
      state: SleepDaemonState,
      opts: { idle?: boolean; clock?: () => string; memories?: readonly MemoryRecord[] } = {}
    ): Promise<SleepCheckResult> {
      const effectiveClock = opts.clock ?? configClock;
      // Update the active clock slot so the runner sees the same "now".
      activeClock = effectiveClock;
      const idle = opts.idle ?? config.defaultIdle ?? false;

      const checkedAt = effectiveClock();
      const checkedAtMs = Date.parse(checkedAt);

      // Advance check count first so it's always reflected.
      state.checkCount++;
      state.lastCheckedAt = checkedAt;

      // --- Check-interval gate (daemon level, above the runner's own gate) ---
      // This gate prevents over-calling the runner's pressure provider when the
      // server worker fires more frequently than needed.
      if (state.lastSleptAt !== undefined) {
        const lastMs = Date.parse(state.lastSleptAt);
        if (
          Number.isFinite(lastMs) &&
          Number.isFinite(checkedAtMs) &&
          checkedAtMs - lastMs < checkIntervalMs
        ) {
          return {
            slept: false,
            checkedAt,
            lastSleptAt: state.lastSleptAt,
            awakeReason: "interval_not_elapsed"
          };
        }
      }

      // --- Delegate to runner (carries shouldTick + scheduler + apply chain) ---
      const tickReceipt = await runner.tick(state.lastSleptAt, idle);

      // Runner said "skipped" (shouldTick returned false or idle gate fired).
      if (tickReceipt.skipped) {
        const awakeReason: SleepDaemonAwakeReason =
          tickReceipt.skipReason === "not_idle"
            ? "idle_suppressed"
            : "interval_not_elapsed";
        return {
          slept: false,
          checkedAt,
          lastSleptAt: state.lastSleptAt,
          awakeReason
        };
      }

      // Runner reached the scheduler but decided "not_due".
      if (!tickReceipt.due) {
        return {
          slept: false,
          checkedAt,
          lastSleptAt: state.lastSleptAt,
          awakeReason: "pressure_not_due"
        };
      }

      // Runner said "due" but consolidation was blocked (e.g. dry-run with no
      // mutable actions, or plan not ready).  We still treat this as "not slept"
      // to avoid updating lastSleptAt based on a blocked consolidation. A consolidation that was
      // rolled back (aborted or a write failed) changed nothing, so it is not a sleep either.
      if (
        tickReceipt.consolidationReceipt !== undefined &&
        (tickReceipt.consolidationReceipt.outcome === "blocked" || tickReceipt.consolidationReceipt.outcome === "rolled_back")
      ) {
        return {
          slept: false,
          checkedAt,
          lastSleptAt: state.lastSleptAt,
          awakeReason: "pressure_not_due"
        };
      }

      // --- Sleep session fired (due + dry_run or applied) ---
      const consolidatedActionCount =
        tickReceipt.consolidationReceipt?.plannedActions.length ?? 0;

      // --- Reconciliation step (optional; makes the sleep BETTER, not smaller) ---
      // Resolve the memory population for THIS sleep: a per-check `memories`
      // override wins; otherwise consult the config's `memoriesProvider`.  When
      // neither is supplied, the reconcile step is skipped entirely so the receipt
      // is byte-identical to the prune-only daemon (no `reconciliation` field).
      // The provider is consulted ONLY after a sleep fires, so awake/not-due
      // checks never trigger it.
      let reconciliation: ReconciliationResult | undefined;
      const memories =
        opts.memories ??
        (memoriesProvider !== undefined ? await memoriesProvider() : undefined);
      if (memories !== undefined) {
        // Pin `now` to this check's clock reading for determinism — any `now` in
        // reconcileOptions is overridden, mirroring how the runner pins `tickedAt`.
        reconciliation = reconcileMemory(memories, {
          ...(reconcileOptions ?? {}),
          now: checkedAt
        });
      }

      const sleepReceipt: SleepSessionReceipt = {
        protocol: OMEGA_SLEEP_DAEMON_PROTOCOL,
        sleptAt: checkedAt,
        checkIndex: state.checkCount,
        tickReceipt,
        ...(tickReceipt.rollbackRef !== undefined
          ? { rollbackRef: tickReceipt.rollbackRef }
          : {}),
        consolidatedActionCount,
        ...(reconciliation !== undefined ? { reconciliation } : {}),
        ...(metadata !== undefined ? { metadata } : {})
      };

      // Advance state.
      state.lastSleptAt = checkedAt;
      state.sleepCount++;
      state.sleepReceipts.push(sleepReceipt);

      return {
        slept: true,
        checkedAt,
        lastSleptAt: checkedAt,
        sleepReceipt
      };
    }
  };
}

// ---------------------------------------------------------------------------
// createDaemonState — helper to construct fresh state
// ---------------------------------------------------------------------------

/**
 * Build fresh, zeroed SleepDaemonState.
 * Used by callers and `runSleepDaemon`.
 */
export function createDaemonState(): SleepDaemonState {
  return {
    lastSleptAt: undefined,
    lastCheckedAt: undefined,
    checkCount: 0,
    sleepCount: 0,
    sleepReceipts: []
  };
}

// ---------------------------------------------------------------------------
// runSleepDaemon — bounded deterministic driver
// ---------------------------------------------------------------------------

/**
 * Options for the bounded `runSleepDaemon` driver.
 */
export interface RunSleepDaemonOptions {
  /**
   * Maximum number of check cycles to run.
   * Required — the driver is bounded for test + harness use.
   */
  readonly maxChecks: number;

  /**
   * ISO-8601 timestamp of the first check.
   * Required for determinism in tests.  Subsequent timestamps are computed
   * by advancing by `stepMs` on each check.
   */
  readonly startAt: string;

  /**
   * Milliseconds to advance the clock on each successive check.
   * Default: equal to `config.checkIntervalMs ?? 30_000`.
   */
  readonly stepMs?: number;

  /**
   * Whether all checks are treated as idle (suppresses sleep).
   * Default: false.
   */
  readonly idle?: boolean;

  /**
   * OPTIONAL fixed memory population reconciled on every sleep across the run.
   * Forwarded as the per-check `memories` override, taking precedence over the
   * config's `memoriesProvider`.  Omitted ⇒ reconciliation falls back to the
   * config provider (or is skipped entirely when neither is set).
   */
  readonly memories?: readonly MemoryRecord[];
}

/**
 * Receipt from a bounded `runSleepDaemon` run.
 */
export interface RunSleepDaemonReceipt {
  readonly protocol: typeof OMEGA_SLEEP_DAEMON_PROTOCOL;
  /** Total checks run (equals `maxChecks`). */
  readonly totalChecks: number;
  /** Number of sleep sessions that fired. */
  readonly totalSleeps: number;
  /** All sleep-session receipts in order. */
  readonly sleepReceipts: readonly SleepSessionReceipt[];
  /** Final daemon state after all checks. */
  readonly finalState: Readonly<SleepDaemonState>;
  /** ISO-8601 timestamp of the first check. */
  readonly startAt: string;
  /** ISO-8601 timestamp of the last check. */
  readonly endAt: string;
}

/**
 * Bounded deterministic driver for tests and harnesses.
 *
 * Runs exactly `opts.maxChecks` sleep checks against a stepped clock,
 * accumulating sleep-session receipts.  The daemon config's clock is REPLACED
 * by the stepped clock for each check — the pressureProvider and all other
 * config fields are used as-is.
 *
 * Deterministic given: injected pressureProvider + opts.startAt + opts.stepMs.
 *
 * Example: check every 5 min over a 1-h window, sleep every 30 min:
 * ```ts
 * const receipt = await runSleepDaemon(
 *   { pressureProvider, sleepIntervalMs: 30 * 60_000, checkIntervalMs: 5 * 60_000 },
 *   { maxChecks: 12, startAt: "2026-01-01T00:00:00.000Z", stepMs: 5 * 60_000 }
 * );
 * // receipt.totalSleeps === 2  (at t=0 and t=30min)
 * ```
 *
 * Default-OFF: nothing calls this unless a test or harness explicitly invokes it.
 */
export async function runSleepDaemon(
  config: SleepDaemonConfig,
  opts: RunSleepDaemonOptions
): Promise<RunSleepDaemonReceipt> {
  const {
    maxChecks,
    startAt,
    stepMs: rawStepMs,
    idle = false,
    memories
  } = opts;

  const checkIntervalMs = config.checkIntervalMs ?? 30_000;
  const stepMs = rawStepMs ?? checkIntervalMs;

  const startMs = Date.parse(startAt);

  // Build the daemon with a mutable clock slot.
  // We need to advance the clock per check; we do so by injecting a per-check
  // clock override into runSleepCheck rather than mutating the daemon config.
  const daemon = createSleepDaemon(config);
  const state = createDaemonState();

  let endAt = startAt;

  for (let i = 0; i < maxChecks; i++) {
    const checkMs = startMs + i * stepMs;
    const checkAt = new Date(checkMs).toISOString();
    const steppedClock = () => checkAt;

    await daemon.runSleepCheck(state, {
      idle,
      clock: steppedClock,
      ...(memories !== undefined ? { memories } : {})
    });

    endAt = checkAt;
  }

  return {
    protocol: OMEGA_SLEEP_DAEMON_PROTOCOL,
    totalChecks: state.checkCount,
    totalSleeps: state.sleepCount,
    sleepReceipts: [...state.sleepReceipts],
    finalState: { ...state, sleepReceipts: [...state.sleepReceipts] },
    startAt,
    endAt
  };
}
