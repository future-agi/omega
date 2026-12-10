/**
 * memory-rest-cycle-scheduler.ts
 *
 * Protocol: omega-memory-rest-cycle-scheduler/v0
 *
 * PURE, DETERMINISTIC, READ-ONLY scheduler that decides when a memory
 * rest-cycle consolidation is DUE and at what urgency, given an existing
 * MemoryRestCyclePressure summary and configurable thresholds.
 *
 * Invariants:
 * - Zero side effects: it never writes memory, receipts, or any store.
 * - No wall-clock access: the clock is always injected via `now` (defaults
 *   to pressure.generatedAt so callers that have already captured the
 *   instant pay nothing extra).
 * - No Math.random: fully deterministic for identical inputs.
 * - Byte-identical to a tree without this module when not constructed.
 *   (No existing file imports it; the barrel-export addition is the
 *   integrator's separately-gated step.)
 */

import type {
  MemoryConsolidationPlan,
  MemoryRestCyclePressure,
  MemoryRestCycleActionRef
} from "@omega/memory/stores";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_MEMORY_REST_CYCLE_SCHEDULER_PROTOCOL =
  "omega-memory-rest-cycle-scheduler/v0" as const;

// ---------------------------------------------------------------------------
// Threshold configuration
// ---------------------------------------------------------------------------

/**
 * All thresholds that control scheduler sensitivity.  Every field is optional
 * and has a safe default chosen so that out-of-the-box behaviour is
 * conservative (no false triggers).
 */
export interface RestCycleSchedulerThresholds {
  /**
   * Minimum number of stale working-memory records before "due" can fire.
   * Default: 3.
   */
  readonly minStaleWorkingMemoryCount?: number;

  /**
   * Minimum number of total consolidation actions in the plan before "due"
   * can fire.  Default: 1 (any work at all + interval elapsed = due).
   */
  readonly minDueActionCount?: number;

  /**
   * Fraction of the interval that must have elapsed before "due" fires even
   * when action counts pass the threshold.  Range [0, 1].  Default: 1.0
   * (full interval must have elapsed, i.e. dueState.due must be true).
   */
  readonly minIntervalFraction?: number;

  /**
   * Working-memory pressure metric above which urgency escalates to
   * "critical".  Measured as staleWorkingMemory count.  Default: 10.
   */
  readonly criticalStaleWorkingMemoryCount?: number;

  /**
   * Number of procedural-promotion candidates above which urgency is at
   * least "high" (even if the stale-working-memory threshold is not met).
   * Default: 5.
   */
  readonly minProceduralPromotionForHighUrgency?: number;

  /**
   * Minimum milliseconds that MUST have elapsed since the last consolidation
   * (independent of dueState.intervalMs) before this scheduler will emit
   * `due`.  Useful to enforce a hard floor even when callers pass a very
   * short intervalMs.  Default: 0 (no additional floor).
   */
  readonly minIntervalSinceLastConsolidationMs?: number;
}

const DEFAULT_THRESHOLDS: Required<RestCycleSchedulerThresholds> = {
  minStaleWorkingMemoryCount: 3,
  minDueActionCount: 1,
  minIntervalFraction: 1.0,
  criticalStaleWorkingMemoryCount: 10,
  minProceduralPromotionForHighUrgency: 5,
  minIntervalSinceLastConsolidationMs: 0
};

// ---------------------------------------------------------------------------
// Decision types
// ---------------------------------------------------------------------------

export type RestCycleSchedulerVerdict = "due" | "not_due";

export type RestCycleSchedulerUrgency = "low" | "medium" | "high" | "critical";

export type RestCycleSchedulerNotDueReason =
  | "interval_not_elapsed"
  | "min_interval_floor_not_elapsed"
  | "insufficient_stale_working_memory"
  | "insufficient_action_count"
  | "pressure_blocked"
  | "pressure_idle";

/**
 * The scheduler's decision.  When `verdict` is `"due"`, `proposedPlan` and
 * `rollbackRef` are always present and carry the plan from the pressure
 * summary — the APPLY step is the caller's separately-gated responsibility.
 *
 * When `verdict` is `"not_due"`, `notDueReason` explains why.
 */
export interface RestCycleSchedulerDecision {
  readonly protocol: typeof OMEGA_MEMORY_REST_CYCLE_SCHEDULER_PROTOCOL;
  readonly verdict: RestCycleSchedulerVerdict;
  readonly urgency?: RestCycleSchedulerUrgency;
  readonly notDueReason?: RestCycleSchedulerNotDueReason;
  /**
   * Human-readable explanation of the decision (always present).
   */
  readonly reason: string;
  /**
   * The consolidation plan from the pressure summary, carried through
   * unmodified when `verdict === "due"`.
   */
  readonly proposedPlan?: MemoryConsolidationPlan;
  /**
   * Rollback reference from the plan, passthrough — the scheduler does NOT
   * modify or commit it.
   */
  readonly rollbackRef?: JsonObject;
  /**
   * Top actions from the pressure summary, carried through when `verdict === "due"`.
   */
  readonly topActions?: readonly MemoryRestCycleActionRef[];
  /**
   * Snapshot of the pressure metrics that drove this decision, for tracing.
   */
  readonly pressureSnapshot: JsonObject;
  /**
   * ISO-8601 timestamp at which this decision was evaluated.
   */
  readonly decidedAt: string;
  /**
   * Source pressure id.
   */
  readonly sourcePressureId: string;
  /**
   * Resolved thresholds used for this decision (after defaults applied).
   */
  readonly thresholds: Required<RestCycleSchedulerThresholds>;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface RestCycleSchedulerInput {
  /**
   * The pressure summary to evaluate.  Must already be populated (e.g. via
   * `createMemoryRestCyclePressureFromBundle`).
   */
  readonly pressure: MemoryRestCyclePressure;
  /**
   * Configurable thresholds.  Unset fields fall back to safe defaults.
   */
  readonly thresholds?: RestCycleSchedulerThresholds;
  /**
   * ISO-8601 "now" for the decision.  Defaults to `pressure.generatedAt` so
   * callers that have already captured the instant pay nothing extra.  Never
   * reads wall-clock unless this is undefined.
   */
  readonly now?: string;
}

// ---------------------------------------------------------------------------
// Core pure decision function
// ---------------------------------------------------------------------------

/**
 * Decides whether a rest-cycle consolidation is due and at what urgency.
 *
 * This function is PURE:
 * - No network, filesystem, or store access.
 * - No side effects on memory (no writes of any kind).
 * - No Math.random.
 * - Deterministic for identical inputs.
 */
export function decideRestCycle(input: RestCycleSchedulerInput): RestCycleSchedulerDecision {
  const thresholds: Required<RestCycleSchedulerThresholds> = {
    ...DEFAULT_THRESHOLDS,
    ...Object.fromEntries(
      Object.entries(input.thresholds ?? {}).filter(([, v]) => v !== undefined)
    )
  };

  const { pressure } = input;
  const decidedAt = input.now ?? pressure.generatedAt;

  const base = {
    protocol: OMEGA_MEMORY_REST_CYCLE_SCHEDULER_PROTOCOL,
    pressureSnapshot: pressure.pressure,
    decidedAt,
    sourcePressureId: pressure.id,
    thresholds
  } as const;

  // --- Gate 1: pressure must not be blocked --------------------------------
  if (pressure.status === "blocked") {
    return {
      ...base,
      verdict: "not_due",
      notDueReason: "pressure_blocked",
      reason:
        "Consolidation is blocked: the pressure summary reports a blocked plan status. " +
        "Repair the snapshot bundle or rollback source before scheduling."
    };
  }

  // --- Gate 2: there must be something to consolidate ----------------------
  if (pressure.status === "idle") {
    return {
      ...base,
      verdict: "not_due",
      notDueReason: "pressure_idle",
      reason: "Memory has no consolidation pressure (idle). No rest-cycle needed."
    };
  }

  // --- Gate 3: minimum absolute interval floor (scheduler-level) -----------
  const minFloorMs = thresholds.minIntervalSinceLastConsolidationMs;
  if (minFloorMs > 0 && pressure.dueState.lastRunAt !== undefined) {
    const lastRunMs = Date.parse(pressure.dueState.lastRunAt);
    const nowMs = Date.parse(decidedAt);
    const elapsedMs = Number.isFinite(lastRunMs) && Number.isFinite(nowMs)
      ? nowMs - lastRunMs
      : Infinity;
    if (elapsedMs < minFloorMs) {
      return {
        ...base,
        verdict: "not_due",
        notDueReason: "min_interval_floor_not_elapsed",
        reason:
          `Scheduler floor not reached: ${elapsedMs.toFixed(0)} ms elapsed since last ` +
          `consolidation, minimum required ${minFloorMs} ms.`
      };
    }
  }

  // --- Gate 4: interval fraction check -------------------------------------
  // The pressure summary's dueState already computed whether the *pressure-module*
  // interval has elapsed.  The scheduler adds an additional fraction check that
  // lets callers require a fraction < 1.0 (trigger before the full interval) or
  // enforce 1.0 (only when the full interval has passed).
  const { dueState } = pressure;
  const intervalMs = dueState.intervalMs;
  const elapsedMs = intervalMs - dueState.remainingMs; // remainingMs = 0 when due
  const elapsedFraction = intervalMs > 0 ? elapsedMs / intervalMs : 1;

  if (elapsedFraction < thresholds.minIntervalFraction) {
    return {
      ...base,
      verdict: "not_due",
      notDueReason: "interval_not_elapsed",
      reason:
        `Interval not elapsed: ${(elapsedFraction * 100).toFixed(1)}% of the ` +
        `${intervalMs} ms interval has passed (threshold: ` +
        `${(thresholds.minIntervalFraction * 100).toFixed(0)}%).`
    };
  }

  // --- Gate 5: minimum action-count threshold ------------------------------
  const totalActions = pressure.plan.actions.length;
  if (totalActions < thresholds.minDueActionCount) {
    return {
      ...base,
      verdict: "not_due",
      notDueReason: "insufficient_action_count",
      reason:
        `Insufficient consolidation work: ${totalActions} action(s) in the plan, ` +
        `minimum required ${thresholds.minDueActionCount}.`
    };
  }

  // --- Gate 6: stale working-memory threshold ------------------------------
  const staleWorkingMemory = numericFromJsonObject(pressure.pressure, "staleWorkingMemory");
  if (staleWorkingMemory < thresholds.minStaleWorkingMemoryCount) {
    // Only block if the pressure isn't already compensated by procedural promotions
    const proceduralCandidates = numericFromJsonObject(
      pressure.pressure,
      "proceduralPromotionCandidates"
    );
    if (proceduralCandidates < thresholds.minProceduralPromotionForHighUrgency) {
      return {
        ...base,
        verdict: "not_due",
        notDueReason: "insufficient_stale_working_memory",
        reason:
          `Stale working-memory below threshold: ${staleWorkingMemory} record(s) ` +
          `(threshold: ${thresholds.minStaleWorkingMemoryCount}) and procedural ` +
          `promotion candidates ${proceduralCandidates} also below high-urgency ` +
          `threshold (${thresholds.minProceduralPromotionForHighUrgency}).`
      };
    }
  }

  // --- Decision: due -------------------------------------------------------
  const urgency = resolveUrgency(pressure, thresholds, staleWorkingMemory);

  return {
    ...base,
    verdict: "due",
    urgency,
    reason: buildDueReason(pressure, urgency, staleWorkingMemory, totalActions),
    proposedPlan: pressure.plan,
    rollbackRef: pressure.plan.rollback,
    topActions: pressure.topActions
  };
}

// ---------------------------------------------------------------------------
// Helpers (module-private, pure)
// ---------------------------------------------------------------------------

function numericFromJsonObject(obj: JsonObject, key: string): number {
  const value = obj[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function resolveUrgency(
  pressure: MemoryRestCyclePressure,
  thresholds: Required<RestCycleSchedulerThresholds>,
  staleWorkingMemory: number
): RestCycleSchedulerUrgency {
  // Critical: stale working memory exceeds the critical threshold
  if (staleWorkingMemory >= thresholds.criticalStaleWorkingMemoryCount) {
    return "critical";
  }

  // High: procedural promotions at or above the high-urgency threshold
  const proceduralCandidates = numericFromJsonObject(
    pressure.pressure,
    "proceduralPromotionCandidates"
  );
  if (proceduralCandidates >= thresholds.minProceduralPromotionForHighUrgency) {
    return "high";
  }

  // High: significantly overdue
  if (pressure.dueState.overdueMs > pressure.dueState.intervalMs) {
    return "high";
  }

  // Medium: review_required status or multiple action kinds present
  if (pressure.status === "review_required") {
    return "medium";
  }
  const actionKindCount = countActionKinds(pressure.plan.actions);
  if (actionKindCount >= 3) {
    return "medium";
  }

  return "low";
}

function countActionKinds(actions: MemoryConsolidationPlan["actions"]): number {
  const kinds = new Set(actions.map((a) => a.kind));
  return kinds.size;
}

function buildDueReason(
  pressure: MemoryRestCyclePressure,
  urgency: RestCycleSchedulerUrgency,
  staleWorkingMemory: number,
  totalActions: number
): string {
  const overduePart = pressure.dueState.overdueMs > 0
    ? ` (${pressure.dueState.overdueMs.toFixed(0)} ms overdue)`
    : "";
  return (
    `Rest-cycle consolidation is due${overduePart}. ` +
    `Urgency: ${urgency}. ` +
    `${totalActions} action(s) in the plan; ` +
    `${staleWorkingMemory} stale working-memory record(s). ` +
    `Plan id: ${pressure.plan.id}. ` +
    `Rollback ref is passthrough — apply is the caller's separately-gated step.`
  );
}
