/**
 * memory-rest-cycle-scheduler.test.ts
 *
 * Focused tests for the Phase-2E rest-cycle scheduler.
 *
 * Falsifiable controls (per spec):
 * 1. High-pressure / past-min-interval  => verdict "due" + rollbackRef preserved + proposed plan.
 * 2. Low-pressure / within-min-interval => verdict "not_due" (no false trigger).
 * 3. Scheduler is pure: the returned object is read-only (never calls a memory write).
 */

import { describe, expect, it } from "vitest";
import type {
  MemoryConsolidationAction,
  MemoryConsolidationCycleDueState,
  MemoryConsolidationGate,
  MemoryConsolidationPlan,
  MemoryRestCyclePressure,
  MemoryRestCycleActionRef
} from "@omega/memory/stores";
import {
  OMEGA_MEMORY_REST_CYCLE_SCHEDULER_PROTOCOL,
  decideRestCycle,
  type RestCycleSchedulerDecision,
  type RestCycleSchedulerThresholds
} from "./memory-rest-cycle-scheduler.js";

// ---------------------------------------------------------------------------
// Minimal fixture builders
// ---------------------------------------------------------------------------

const T0 = "2026-01-01T00:00:00.000Z";
const T1_HOUR = "2026-01-01T01:00:00.000Z"; // +1 h (past default interval)

function makeDueState(overrides: Partial<MemoryConsolidationCycleDueState> = {}): MemoryConsolidationCycleDueState {
  return {
    due: true,
    reason: "interval_elapsed",
    now: T1_HOUR,
    intervalMs: 3_600_000,
    lastRunAt: T0,
    nextRunAt: T1_HOUR,
    remainingMs: 0,
    overdueMs: 0,
    ...overrides
  };
}

function makeNotDueState(): MemoryConsolidationCycleDueState {
  return {
    due: false,
    reason: "not_due",
    now: T0,
    intervalMs: 3_600_000,
    lastRunAt: T0,
    nextRunAt: T1_HOUR,
    remainingMs: 3_600_000,
    overdueMs: 0
  };
}

function makeAction(overrides: Partial<MemoryConsolidationAction> = {}): MemoryConsolidationAction {
  return {
    id: "act_1",
    kind: "archive_working_memory",
    phase: "mutate",
    priority: "high",
    label: "Archive stale working memory",
    detail: "Record is older than the max working-memory age.",
    dependsOnActionIds: [],
    recordIds: ["rec_1"],
    blockIds: [],
    linkIds: [],
    evidenceRefs: [],
    suggestedArtifactKinds: [],
    ...overrides
  };
}

function makePlan(
  actions: readonly MemoryConsolidationAction[],
  overrides: Partial<MemoryConsolidationPlan> = {}
): MemoryConsolidationPlan {
  return {
    id: "plan_test",
    fingerprint: "fp_test",
    generatedAt: T0,
    sourceBundleId: "bundle_1",
    sourceSnapshotId: "snap_1",
    status: "ready",
    summary: {},
    actions,
    gates: [] as MemoryConsolidationGate[],
    rollback: { bundleId: "bundle_0", snapshotId: "snap_0", action: "restore_from_bundle" },
    ...overrides
  };
}

function makeTopAction(): MemoryRestCycleActionRef {
  return {
    actionId: "act_1",
    kind: "archive_working_memory",
    phase: "mutate",
    priority: "high",
    label: "Archive stale working memory",
    recordIds: ["rec_1"],
    blockIds: [],
    linkIds: []
  };
}

function makePressure(
  actions: readonly MemoryConsolidationAction[],
  dueState: MemoryConsolidationCycleDueState,
  pressureMetrics: Record<string, number> = {},
  planOverrides: Partial<MemoryConsolidationPlan> = {},
  statusOverride?: MemoryRestCyclePressure["status"]
): MemoryRestCyclePressure {
  const plan = makePlan(actions, planOverrides);
  const stale = pressureMetrics.staleWorkingMemory ?? actions.filter((a) => a.kind === "archive_working_memory").length;
  const pressure = {
    staleWorkingMemory: stale,
    importantEpisodesForReplay: 0,
    semanticPromotionCandidates: 0,
    proceduralPromotionCandidates: pressureMetrics.proceduralPromotionCandidates ?? 0,
    pruneCandidates: 0,
    expiredPruneCandidates: 0,
    duplicatePruneCandidates: 0,
    conflictReviewActions: 0,
    retrievalRefreshActions: 0,
    affectedRecords: stale,
    affectedBlocks: 0,
    affectedLinks: 0,
    records: 10,
    blocks: 2,
    links: 0,
    actions: actions.length,
    phaseCounts: { review: 0, replay: 0, mutate: actions.length, index: 0 },
    priorityCounts: { high: actions.length, medium: 0, low: 0 },
    ...pressureMetrics
  };
  const derivedStatus: MemoryRestCyclePressure["status"] =
    statusOverride ??
    (plan.status === "blocked"
      ? "blocked"
      : plan.status === "review_required"
        ? "review_required"
        : actions.length === 0
          ? "idle"
          : dueState.due
            ? "due"
            : "watch");
  return {
    protocol: "omega-memory-rest-cycle-pressure/v0",
    id: "memrest_test",
    fingerprint: "fp_pressure",
    generatedAt: dueState.now,
    sourceBundleId: "bundle_1",
    sourceSnapshotId: "snap_1",
    status: derivedStatus,
    dueState,
    plan,
    pressure,
    actionCounts: { archive_working_memory: stale },
    gateCounts: { passed: 0, pending: 0, failed: 0 },
    topActions: [makeTopAction()],
    recommendedNextActions: ["Create a consolidation receipt for the plan."],
    summary: {}
  };
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("memory-rest-cycle-scheduler / decideRestCycle", () => {
  // -------------------------------------------------------------------------
  // Control 1: high-pressure + past-interval => "due" with plan + rollbackRef
  // -------------------------------------------------------------------------

  describe("control-1: high pressure past min-interval => due", () => {
    it("returns verdict 'due' when stale count + action count are above thresholds and interval has elapsed", () => {
      const actions = [
        makeAction({ id: "act_1", kind: "archive_working_memory" }),
        makeAction({ id: "act_2", kind: "archive_working_memory" }),
        makeAction({ id: "act_3", kind: "archive_working_memory" }),
        makeAction({ id: "act_4", kind: "promote_procedural_memory" as const })
      ];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 4 });
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("due");
    });

    it("carries the proposed plan through unmodified", () => {
      const actions = [makeAction(), makeAction({ id: "act_2", kind: "archive_working_memory" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("due");
      expect(decision.proposedPlan).toBe(pressure.plan); // referential equality — NOT copied
    });

    it("carries rollbackRef passthrough from the plan unchanged", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.rollbackRef).toEqual({
        bundleId: "bundle_0",
        snapshotId: "snap_0",
        action: "restore_from_bundle"
      });
    });

    it("carries topActions through from the pressure summary", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.topActions).toBe(pressure.topActions);
    });

    it("sets protocol constant correctly", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.protocol).toBe(OMEGA_MEMORY_REST_CYCLE_SCHEDULER_PROTOCOL);
      expect(decision.protocol).toBe("omega-memory-rest-cycle-scheduler/v0");
    });

    it("resolves urgency 'critical' when stale count exceeds critical threshold", () => {
      const actions = Array.from({ length: 12 }, (_, i) => makeAction({ id: `act_${i}` }));
      const pressure = makePressure(actions, makeDueState({ overdueMs: 500 }), { staleWorkingMemory: 12 });
      const thresholds: RestCycleSchedulerThresholds = { criticalStaleWorkingMemoryCount: 10 };
      const decision = decideRestCycle({ pressure, thresholds });
      expect(decision.urgency).toBe("critical");
    });

    it("resolves urgency 'high' when procedural promotions exceed high-urgency threshold", () => {
      const actions = Array.from({ length: 5 }, (_, i) =>
        makeAction({ id: `act_${i}`, kind: "promote_procedural_memory" as const })
      );
      const pressure = makePressure(
        actions,
        makeDueState(),
        { staleWorkingMemory: 3, proceduralPromotionCandidates: 6 }
      );
      const thresholds: RestCycleSchedulerThresholds = { minProceduralPromotionForHighUrgency: 5 };
      const decision = decideRestCycle({ pressure, thresholds });
      expect(decision.verdict).toBe("due");
      expect(decision.urgency).toBe("high");
    });

    it("respects a custom minIntervalSinceLastConsolidationMs that is satisfied", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      // lastRunAt = T0 (2026-01-01T00:00:00Z), decidedAt = T1_HOUR (+1 h)
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const thresholds: RestCycleSchedulerThresholds = {
        minIntervalSinceLastConsolidationMs: 1_800_000 // 30 min — well within the 1h elapsed
      };
      const decision = decideRestCycle({ pressure, now: T1_HOUR, thresholds });
      expect(decision.verdict).toBe("due");
    });
  });

  // -------------------------------------------------------------------------
  // Control 2: low-pressure / within-min-interval => "not_due"
  // -------------------------------------------------------------------------

  describe("control-2: low pressure / within-interval => not_due", () => {
    it("returns 'not_due' when interval has not elapsed (fraction < 1.0)", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeNotDueState(), { staleWorkingMemory: 3 }, {}, "watch");
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("interval_not_elapsed");
    });

    it("returns 'not_due' when action count is below threshold", () => {
      // Only 2 actions, minDueActionCount set to 5
      const actions = [makeAction(), makeAction({ id: "act_2" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const thresholds: RestCycleSchedulerThresholds = { minDueActionCount: 5 };
      const decision = decideRestCycle({ pressure, thresholds });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("insufficient_action_count");
    });

    it("returns 'not_due' when stale working memory is below threshold and procedural promotions are also below high-urgency", () => {
      // 1 stale record, threshold = 3; 0 procedural promotions, high-urgency threshold = 5
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 1, proceduralPromotionCandidates: 0 });
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("insufficient_stale_working_memory");
    });

    it("returns 'not_due' when pressure is idle", () => {
      const pressure = makePressure([], makeDueState(), {}, {}, "idle");
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("pressure_idle");
    });

    it("returns 'not_due' when pressure is blocked", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 }, { status: "blocked" as const }, "blocked");
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("pressure_blocked");
    });

    it("returns 'not_due' when minIntervalSinceLastConsolidationMs floor is not satisfied", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      // lastRunAt = T0, now = T0 (no time elapsed) but floor = 1 h
      const dueState = makeDueState({ lastRunAt: T0, now: T0, due: true, remainingMs: 0, overdueMs: 0 });
      const pressure = makePressure(actions, dueState, { staleWorkingMemory: 3 });
      const thresholds: RestCycleSchedulerThresholds = {
        minIntervalSinceLastConsolidationMs: 3_600_000 // 1 h, but 0 ms elapsed
      };
      const decision = decideRestCycle({ pressure, now: T0, thresholds });
      expect(decision.verdict).toBe("not_due");
      expect(decision.notDueReason).toBe("min_interval_floor_not_elapsed");
    });

    it("does NOT emit 'due' for zero actions even when interval has elapsed", () => {
      const pressure = makePressure([], makeDueState(), {});
      // status will be "idle" because actions.length === 0
      const decision = decideRestCycle({ pressure });
      expect(decision.verdict).toBe("not_due");
    });
  });

  // -------------------------------------------------------------------------
  // Control 3: purity — the scheduler returns data, never calls a write
  // -------------------------------------------------------------------------

  describe("control-3: purity / zero mutations", () => {
    it("returns a plain object — not a class with write methods", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision: RestCycleSchedulerDecision = decideRestCycle({ pressure });
      // No write-like methods on the decision object
      expect(typeof (decision as Record<string, unknown>)["write"]).toBe("undefined");
      expect(typeof (decision as Record<string, unknown>)["apply"]).toBe("undefined");
      expect(typeof (decision as Record<string, unknown>)["save"]).toBe("undefined");
      expect(typeof (decision as Record<string, unknown>)["mutate"]).toBe("undefined");
    });

    it("does not mutate the input pressure object", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const originalId = pressure.id;
      const originalStatus = pressure.status;
      const originalPlanId = pressure.plan.id;
      decideRestCycle({ pressure });
      expect(pressure.id).toBe(originalId);
      expect(pressure.status).toBe(originalStatus);
      expect(pressure.plan.id).toBe(originalPlanId);
    });

    it("is deterministic: same inputs produce identical decisions", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const d1 = decideRestCycle({ pressure, now: T1_HOUR });
      const d2 = decideRestCycle({ pressure, now: T1_HOUR });
      expect(d1.verdict).toBe(d2.verdict);
      expect(d1.urgency).toBe(d2.urgency);
      expect(d1.decidedAt).toBe(d2.decidedAt);
      expect(d1.sourcePressureId).toBe(d2.sourcePressureId);
    });

    it("the proposed plan in the decision is referentially the same (not cloned — no copy-write risk)", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      // Scheduler passes plan by reference, not deep-copied: read-only passthrough
      expect(decision.proposedPlan).toBe(pressure.plan);
    });

    it("includes sourcePressureId referencing the input pressure id", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.sourcePressureId).toBe(pressure.id);
    });
  });

  // -------------------------------------------------------------------------
  // Additional edge-case coverage
  // -------------------------------------------------------------------------

  describe("threshold defaults and overrides", () => {
    it("uses pressure.generatedAt as decidedAt when no explicit 'now' provided", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const decision = decideRestCycle({ pressure });
      expect(decision.decidedAt).toBe(pressure.generatedAt);
    });

    it("uses explicit 'now' when provided", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const now = "2026-06-01T12:00:00.000Z";
      const decision = decideRestCycle({ pressure, now });
      expect(decision.decidedAt).toBe(now);
    });

    it("includes resolved thresholds in the decision for traceability", () => {
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressure = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const thresholds: RestCycleSchedulerThresholds = { minStaleWorkingMemoryCount: 2 };
      const decision = decideRestCycle({ pressure, thresholds });
      expect(decision.thresholds.minStaleWorkingMemoryCount).toBe(2);
      // Other thresholds fall back to defaults
      expect(decision.thresholds.minDueActionCount).toBe(1);
    });

    it("includes a non-empty reason string for every verdict", () => {
      // due path
      const actions = [makeAction(), makeAction({ id: "act_2" }), makeAction({ id: "act_3" })];
      const pressureDue = makePressure(actions, makeDueState(), { staleWorkingMemory: 3 });
      const dueDecision = decideRestCycle({ pressure: pressureDue });
      expect(dueDecision.reason.length).toBeGreaterThan(0);

      // not_due path
      const pressureNotDue = makePressure(actions, makeNotDueState(), { staleWorkingMemory: 3 }, {}, "watch");
      const notDueDecision = decideRestCycle({ pressure: pressureNotDue });
      expect(notDueDecision.reason.length).toBeGreaterThan(0);
    });

    it("allows stale count below threshold when procedural promotions compensate", () => {
      // stale = 1 < minStaleWorkingMemoryCount = 3
      // but proceduralPromotionCandidates = 6 >= minProceduralPromotionForHighUrgency = 5
      const actions = Array.from({ length: 6 }, (_, i) =>
        makeAction({ id: `act_${i}`, kind: "promote_procedural_memory" as const })
      );
      const pressure = makePressure(actions, makeDueState(), {
        staleWorkingMemory: 1,
        proceduralPromotionCandidates: 6
      });
      const thresholds: RestCycleSchedulerThresholds = {
        minStaleWorkingMemoryCount: 3,
        minProceduralPromotionForHighUrgency: 5
      };
      const decision = decideRestCycle({ pressure, thresholds });
      expect(decision.verdict).toBe("due");
      expect(decision.urgency).toBe("high");
    });
  });
});
