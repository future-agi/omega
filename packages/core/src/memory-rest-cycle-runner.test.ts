/**
 * memory-rest-cycle-runner.test.ts
 *
 * Falsifiable controls (per spec):
 * 1. due pressure + applyEnabled:true ⇒ tick runs consolidation (apply path),
 *    returns the receipt + rollbackRef.
 * 2. not_due pressure ⇒ tick skips consolidation, skipReason records why.
 * 3. shouldTick respects the min-interval (no over-firing) + idle gate.
 * 4. dry-run default: applyEnabled omitted (false) ⇒ zero mutations (dry_run
 *    outcome), no rollbackBundle on receipt.
 *
 * All tests are deterministic: clock, idFactory, and fixtures are pinned.
 * No wall-clock access. No Math.random in the runner path (except inside
 * FakeConsolidationStore helper which doesn't affect outcomes under test).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  MemoryRestCycleRunner,
  shouldTick,
  RestCyclePlanMismatchError,
  OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL,
  type RestCycleRunnerConfig,
  type PressureSummaryProvider
} from "./memory-rest-cycle-runner.js";
import {
  createDaemonState,
  OMEGA_SLEEP_DAEMON_PROTOCOL
} from "./sleep-daemon.js";
import type {
  ConsolidationApplyPort
} from "@omega/memory/machinery";
import type {
  MemoryConsolidationAction,
  MemoryConsolidationCycleDueState,
  MemoryConsolidationGate,
  MemoryConsolidationPlan,
  MemoryRestCyclePressure,
  MemorySnapshotBundle,
  MemoryVersionSnapshot
} from "@omega/memory/stores";
import type { MemoryRecord, MemoryScope, MemoryKind } from "./types.js";

// ---------------------------------------------------------------------------
// Pinned timestamps
// ---------------------------------------------------------------------------

const T0 = "2026-01-01T00:00:00.000Z";
const T1_HOUR = "2026-01-01T01:00:00.000Z"; // +1 h — interval elapsed
const T0_MS = Date.parse(T0);
const T1_HOUR_MS = Date.parse(T1_HOUR);

// ---------------------------------------------------------------------------
// Fake in-memory store implementing ConsolidationApplyPort
// (mirrors the pattern in memory-consolidation-apply.test.ts)
// ---------------------------------------------------------------------------

class FakeConsolidationStore implements ConsolidationApplyPort {
  private records = new Map<string, MemoryRecord>();
  public takeCallCount = 0;
  public putCallCount = 0;
  public deleteCallCount = 0;
  public restoreCallCount = 0;

  seed(records: MemoryRecord[]): void {
    for (const r of records) {
      this.records.set(r.id, r);
    }
  }

  snapshot(): Map<string, MemoryRecord> {
    return new Map(this.records);
  }

  async takePriorBundle(label: string): Promise<MemorySnapshotBundle> {
    this.takeCallCount++;
    const records = Array.from(this.records.values());
    const snap: MemoryVersionSnapshot = {
      id: `memv_fake_${label}`,
      fingerprint: `fp_${label}`,
      label,
      generatedAt: T0,
      records: records.map((r) => ({
        kind: "record" as const,
        id: r.id,
        updatedAt: r.updatedAt,
        fingerprint: `rec_fp_${r.id}`,
        citation: r.id
      })),
      blocks: [],
      stats: { recordCount: records.length }
    };
    return {
      id: `bundle_fake_${label}`,
      fingerprint: `bundle_fp_${label}`,
      exportedAt: T0,
      snapshot: snap,
      records: records.map((r) => ({ ...r })),
      blocks: [],
      links: [],
      operations: []
    };
  }

  async restoreFromBundle(bundle: MemorySnapshotBundle): Promise<void> {
    this.restoreCallCount++;
    this.records = new Map(bundle.records.map((r) => [r.id, r]));
    this.putCallCount = 0;
    this.deleteCallCount = 0;
  }

  async putRecord(
    record: Omit<MemoryRecord, "createdAt" | "updatedAt"> & { id: string }
  ): Promise<MemoryRecord> {
    this.putCallCount++;
    const saved: MemoryRecord = {
      ...record,
      createdAt: this.records.get(record.id)?.createdAt ?? T0,
      updatedAt: T1_HOUR
    };
    this.records.set(record.id, saved);
    return saved;
  }

  async deleteRecord(id: string): Promise<boolean> {
    this.deleteCallCount++;
    return this.records.delete(id);
  }

  async listRecords(_scope?: MemoryScope): Promise<MemoryRecord[]> {
    return Array.from(this.records.values());
  }
}

// ---------------------------------------------------------------------------
// Fixture builders (pure, deterministic)
// ---------------------------------------------------------------------------

function makeRecord(id: string): MemoryRecord {
  return {
    id,
    scope: "workspace",
    kind: "working" as MemoryKind,
    content: `test content ${id}`,
    tags: ["test"],
    importance: 0.5,
    createdAt: T0,
    updatedAt: T0
  };
}

function makeDueState(
  overrides: Partial<MemoryConsolidationCycleDueState> = {}
): MemoryConsolidationCycleDueState {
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

function makeAction(
  id = "act_1",
  kind: MemoryConsolidationAction["kind"] = "archive_working_memory"
): MemoryConsolidationAction {
  return {
    id,
    kind,
    phase: "mutate",
    priority: "high",
    label: `Action ${id}`,
    detail: "test",
    dependsOnActionIds: [],
    recordIds: ["rec_1"],
    blockIds: [],
    linkIds: [],
    evidenceRefs: [],
    suggestedArtifactKinds: [],
    proposedMutation: {
      kind: "prune_record",
      recordId: "rec_1",
      reason: "test prune"
    }
  };
}

function makePlan(
  actions: readonly MemoryConsolidationAction[],
  overrides: Partial<MemoryConsolidationPlan> = {}
): MemoryConsolidationPlan {
  return {
    id: "plan_runner_test",
    fingerprint: "fp_runner",
    generatedAt: T0,
    sourceBundleId: "bundle_runner",
    sourceSnapshotId: "snap_runner",
    status: "ready",
    summary: {},
    actions,
    gates: [] as MemoryConsolidationGate[],
    rollback: { bundleId: "bundle_prior", snapshotId: "snap_prior", action: "restore_from_bundle" },
    ...overrides
  };
}

function makeDuePressure(
  actions: readonly MemoryConsolidationAction[],
  staleWorkingMemory = 4
): MemoryRestCyclePressure {
  const plan = makePlan(actions);
  return {
    protocol: "omega-memory-rest-cycle-pressure/v0",
    id: "memrest_runner_due",
    fingerprint: "fp_due",
    generatedAt: T1_HOUR,
    sourceBundleId: "bundle_runner",
    sourceSnapshotId: "snap_runner",
    status: "due",
    dueState: makeDueState(),
    plan,
    pressure: {
      staleWorkingMemory,
      proceduralPromotionCandidates: 0,
      importantEpisodesForReplay: 0,
      semanticPromotionCandidates: 0,
      pruneCandidates: 0,
      expiredPruneCandidates: 0,
      duplicatePruneCandidates: 0,
      conflictReviewActions: 0,
      retrievalRefreshActions: 0,
      affectedRecords: staleWorkingMemory,
      affectedBlocks: 0,
      affectedLinks: 0,
      records: 10,
      blocks: 0,
      links: 0,
      actions: actions.length
    },
    actionCounts: { archive_working_memory: staleWorkingMemory },
    gateCounts: { passed: 0, pending: 0, failed: 0 },
    topActions: [],
    recommendedNextActions: [],
    summary: {}
  };
}

function makeIdlePressure(): MemoryRestCyclePressure {
  const plan = makePlan([]);
  return {
    protocol: "omega-memory-rest-cycle-pressure/v0",
    id: "memrest_runner_idle",
    fingerprint: "fp_idle",
    generatedAt: T0,
    sourceBundleId: "bundle_runner",
    sourceSnapshotId: "snap_runner",
    status: "idle",
    dueState: makeNotDueState(),
    plan,
    pressure: {
      staleWorkingMemory: 0,
      proceduralPromotionCandidates: 0,
      importantEpisodesForReplay: 0,
      semanticPromotionCandidates: 0,
      pruneCandidates: 0,
      expiredPruneCandidates: 0,
      duplicatePruneCandidates: 0,
      conflictReviewActions: 0,
      retrievalRefreshActions: 0,
      affectedRecords: 0,
      affectedBlocks: 0,
      affectedLinks: 0,
      records: 0,
      blocks: 0,
      links: 0,
      actions: 0
    },
    actionCounts: {},
    gateCounts: { passed: 0, pending: 0, failed: 0 },
    topActions: [],
    recommendedNextActions: [],
    summary: {}
  };
}

// ---------------------------------------------------------------------------
// Control 1: due pressure + applyEnabled:true ⇒ apply path, receipt + rollback
// ---------------------------------------------------------------------------

describe("control-1: due pressure with applyEnabled:true runs consolidation apply", () => {
  it("returns due:true, applied:true, consolidationReceipt, and rollbackRef on a real apply", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1")]);

    const actions = [
      makeAction("act_1", "archive_working_memory")
    ];
    const pressure = makeDuePressure(actions, 4);

    const provider: PressureSummaryProvider = async () => pressure;
    const clock = () => T1_HOUR;

    const runner = new MemoryRestCycleRunner(provider, clock, {
      minIntervalMs: 0, // allow ticking immediately
      applyEnabled: true,
      store,
      schedulerThresholds: {
        minStaleWorkingMemoryCount: 3,
        minDueActionCount: 1,
        minIntervalFraction: 1.0
      }
    });

    const receipt = await runner.tick(undefined, false);

    expect(receipt.protocol).toBe(OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL);
    expect(receipt.due).toBe(true);
    expect(receipt.applied).toBe(true);
    expect(receipt.skipped).toBe(false);
    expect(receipt.consolidationReceipt).toBeDefined();
    // rollbackRef is the priorBundle from the consolidation apply receipt
    expect(receipt.rollbackRef).toBeDefined();
    expect(receipt.rollbackRef).toHaveProperty("id");
    expect(receipt.schedulerDecision?.verdict).toBe("due");
  });

  it("consolidationReceipt.outcome is 'applied' and rollbackBundle is present", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1")]);

    const actions = [
      makeAction("act_1", "archive_working_memory"),
      makeAction("act_2", "archive_working_memory"),
      makeAction("act_3", "archive_working_memory")
    ];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0,
      applyEnabled: true,
      store
    });

    const receipt = await runner.tick(undefined, false);

    expect(receipt.consolidationReceipt?.outcome).toBe("applied");
    expect(receipt.consolidationReceipt?.rollbackBundle).toBeDefined();
    // Rollback bundle has the priorBundle with correct type
    expect(receipt.consolidationReceipt?.rollbackBundle?.priorBundle).toHaveProperty("id");
    expect(receipt.consolidationReceipt?.rollbackBundle?.priorBundle).toHaveProperty("snapshot");
  });

  it("tick receipt carries rollbackRef as the priorBundle object", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1")]);

    const actions = [makeAction("act_1", "archive_working_memory")];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0,
      applyEnabled: true,
      store
    });

    const receipt = await runner.tick(undefined, false);

    // rollbackRef must equal the priorBundle of the rollbackBundle
    const applyRollbackPrior = receipt.consolidationReceipt?.rollbackBundle?.priorBundle;
    expect(receipt.rollbackRef).toEqual(applyRollbackPrior);
  });
});

// ---------------------------------------------------------------------------
// Control 2: not_due pressure ⇒ skip consolidation, reason recorded
// ---------------------------------------------------------------------------

describe("control-2: not_due pressure skips consolidation", () => {
  it("returns due:false, applied:false, skipReason:'scheduler_not_due' when pressure is idle", async () => {
    const pressure = makeIdlePressure();
    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0
    });

    const receipt = await runner.tick(undefined, false);

    expect(receipt.due).toBe(false);
    expect(receipt.applied).toBe(false);
    expect(receipt.skipped).toBe(false);
    expect(receipt.skipReason).toBe("scheduler_not_due");
    expect(receipt.schedulerDecision?.verdict).toBe("not_due");
    expect(receipt.consolidationReceipt).toBeUndefined();
    expect(receipt.rollbackRef).toBeUndefined();
  });

  it("returns skipReason:'scheduler_not_due' when scheduler finds insufficient stale records", async () => {
    // Build a pressure that passes status="due" but has insufficient stale count
    // The scheduler's own thresholds will catch it.
    const actions = [makeAction("act_1")];
    // staleWorkingMemory = 1 which is below default threshold of 3
    const pressure = makeDuePressure(actions, 1);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0,
      schedulerThresholds: {
        minStaleWorkingMemoryCount: 3,
        minDueActionCount: 1,
        minIntervalFraction: 1.0
      }
    });

    const receipt = await runner.tick(undefined, false);

    expect(receipt.due).toBe(false);
    expect(receipt.skipReason).toBe("scheduler_not_due");
    expect(receipt.schedulerDecision?.verdict).toBe("not_due");
    expect(receipt.consolidationReceipt).toBeUndefined();
  });

  it("consolidation provider is never called when shouldTick is false (interval)", async () => {
    const providerSpy = vi.fn<[], Promise<MemoryRestCyclePressure>>();

    const runner = new MemoryRestCycleRunner(providerSpy, () => T1_HOUR, {
      minIntervalMs: 3_600_000 // 1 hour minimum
    });

    // lastTickAt is only 30 seconds ago
    const thirtySecondsAgo = new Date(T1_HOUR_MS - 30_000).toISOString();
    const receipt = await runner.tick(thirtySecondsAgo, false);

    expect(providerSpy).not.toHaveBeenCalled();
    expect(receipt.skipped).toBe(true);
    expect(receipt.skipReason).toBe("interval_not_elapsed");
  });
});

// ---------------------------------------------------------------------------
// Control 3: shouldTick respects min-interval + idle gate
// ---------------------------------------------------------------------------

describe("control-3: shouldTick idle/interval policy", () => {
  describe("idle gate", () => {
    it("returns false when idle=true regardless of elapsed time", () => {
      // Even if last tick was a long time ago, idle suppresses
      const lastTickAt = new Date(T0_MS - 10_000_000).toISOString();
      expect(shouldTick(T0_MS, lastTickAt, 0, true)).toBe(false);
    });

    it("returns false when idle=true and lastTickAt is undefined (never ticked)", () => {
      expect(shouldTick(T0_MS, undefined, 0, true)).toBe(false);
    });
  });

  describe("min-interval gate", () => {
    it("returns false when elapsed < minIntervalMs", () => {
      // last tick 30s ago, minInterval 60s
      const lastTickAt = new Date(T1_HOUR_MS - 30_000).toISOString();
      expect(shouldTick(T1_HOUR_MS, lastTickAt, 60_000, false)).toBe(false);
    });

    it("returns true when elapsed >= minIntervalMs", () => {
      // last tick 61s ago, minInterval 60s
      const lastTickAt = new Date(T1_HOUR_MS - 61_000).toISOString();
      expect(shouldTick(T1_HOUR_MS, lastTickAt, 60_000, false)).toBe(true);
    });

    it("returns true when elapsed === minIntervalMs exactly (boundary inclusive)", () => {
      const lastTickAt = new Date(T1_HOUR_MS - 60_000).toISOString();
      expect(shouldTick(T1_HOUR_MS, lastTickAt, 60_000, false)).toBe(true);
    });

    it("returns true when lastTickAt is undefined (first run)", () => {
      expect(shouldTick(T1_HOUR_MS, undefined, 60_000, false)).toBe(true);
    });

    it("returns true when minIntervalMs=0 (no floor) even if last tick was just now", () => {
      const lastTickAt = T1_HOUR;
      expect(shouldTick(T1_HOUR_MS, lastTickAt, 0, false)).toBe(true);
    });
  });

  describe("tick receipt skipped reasons", () => {
    it("tick receipt has skipReason:'not_idle' when idle=true", async () => {
      const pressure = makeDuePressure([makeAction()], 4);
      const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
        minIntervalMs: 0
      });
      const receipt = await runner.tick(undefined, true);
      expect(receipt.skipped).toBe(true);
      expect(receipt.skipReason).toBe("not_idle");
    });

    it("tick receipt has skipReason:'interval_not_elapsed' when interval not met", async () => {
      const pressure = makeDuePressure([makeAction()], 4);
      const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
        minIntervalMs: 3_600_000
      });
      // last tick was 5 minutes ago
      const recentTick = new Date(T1_HOUR_MS - 300_000).toISOString();
      const receipt = await runner.tick(recentTick, false);
      expect(receipt.skipped).toBe(true);
      expect(receipt.skipReason).toBe("interval_not_elapsed");
    });

    it("no over-firing: second consecutive tick within interval is suppressed", async () => {
      const actions = [makeAction("act_1", "archive_working_memory")];
      const pressure = makeDuePressure(actions, 4);
      const callLog: string[] = [];

      const provider: PressureSummaryProvider = async () => {
        callLog.push("called");
        return pressure;
      };

      const runner = new MemoryRestCycleRunner(provider, () => T1_HOUR, {
        minIntervalMs: 60_000
      });

      // First tick (no lastTickAt) — should reach provider
      const firstReceipt = await runner.tick(undefined, false);
      expect(callLog).toHaveLength(1);
      expect(firstReceipt.skipped).toBe(false);

      // Second tick immediately — lastTickAt is now T1_HOUR, clock is still T1_HOUR
      // elapsed = 0 < 60_000 → suppressed
      const secondReceipt = await runner.tick(T1_HOUR, false);
      expect(callLog).toHaveLength(1); // provider NOT called again
      expect(secondReceipt.skipped).toBe(true);
      expect(secondReceipt.skipReason).toBe("interval_not_elapsed");
    });
  });
});

// ---------------------------------------------------------------------------
// Control 4: dry-run default — zero mutation, no rollbackBundle
// ---------------------------------------------------------------------------

describe("control-4: dry-run default does zero mutation", () => {
  it("applyEnabled omitted (false) ⇒ outcome is dry_run, no rollbackBundle, store untouched", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1"), makeRecord("rec_2")]);
    const snapshotBefore = store.snapshot();

    const actions = [
      makeAction("act_1", "archive_working_memory"),
      makeAction("act_2", "archive_working_memory"),
      makeAction("act_3", "archive_working_memory")
    ];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0
      // applyEnabled: not set → defaults to false
      // store: not set
    });

    const receipt = await runner.tick(undefined, false);

    // Scheduler must have said "due"
    expect(receipt.due).toBe(true);
    expect(receipt.schedulerDecision?.verdict).toBe("due");

    // Apply receipt must exist but be dry_run
    expect(receipt.consolidationReceipt).toBeDefined();
    expect(receipt.consolidationReceipt?.isDryRun).toBe(true);
    expect(receipt.consolidationReceipt?.outcome).toBe("dry_run");
    expect(receipt.consolidationReceipt?.applied).toBe(false);

    // No rollbackBundle in dry-run
    expect(receipt.consolidationReceipt?.rollbackBundle).toBeUndefined();
    expect(receipt.rollbackRef).toBeUndefined();

    // tick-level applied must be false
    expect(receipt.applied).toBe(false);

    // The fake store was NOT touched (store was not injected)
    expect(store.takeCallCount).toBe(0);
    expect(store.putCallCount).toBe(0);
    expect(store.deleteCallCount).toBe(0);
    // Store contents unchanged
    expect(store.snapshot()).toEqual(snapshotBefore);
  });

  it("dry_run receipt carries plannedActions but appliedActions is empty", async () => {
    const actions = [
      makeAction("act_1", "archive_working_memory"),
      makeAction("act_2", "archive_working_memory"),
      makeAction("act_3", "archive_working_memory")
    ];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0
    });

    const receipt = await runner.tick(undefined, false);

    expect(receipt.consolidationReceipt?.plannedActions).toHaveLength(3);
    expect(receipt.consolidationReceipt?.appliedActions).toHaveLength(0);
  });

  it("dry-run: store.takePriorBundle is NEVER called (no snapshot taken)", async () => {
    const store = new FakeConsolidationStore();
    const actions = [makeAction("act_1", "archive_working_memory")];
    const pressure = makeDuePressure(actions, 4);

    // Even if store is injected but applyEnabled is false, no snapshot is taken
    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0,
      applyEnabled: false,
      store
    });

    await runner.tick(undefined, false);

    expect(store.takeCallCount).toBe(0);
    expect(store.putCallCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Control 5: opt-in sleep-daemon cadence wiring
// ---------------------------------------------------------------------------

describe("control-5: scheduled sleep-daemon wiring", () => {
  it("DEFAULT-OFF: no sleepDaemonSchedule means no daemon check, no pressure call, and unchanged state", async () => {
    const pressure = makeDuePressure([makeAction("act_default_off")], 4);
    const providerSpy = vi.fn(async () => pressure);
    const runner = new MemoryRestCycleRunner(providerSpy, () => T1_HOUR, {
      minIntervalMs: 3_600_000
    });
    const state = createDaemonState();
    const stateBefore = JSON.stringify(state);

    const result = await runner.runScheduledSleepCheck(state);

    expect(result).toBeUndefined();
    expect(providerSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(state)).toBe(stateBefore);
  });

  it("drives the sleep daemon cadence: before due nothing fires, after due a held consolidation receipt is produced", async () => {
    const action = makeAction("act_daemon_cadence", "archive_working_memory");
    const pressure = makeDuePressure([action], 4);
    const providerSpy = vi.fn(async () => pressure);

    let now = new Date(T0_MS + 30_000).toISOString();
    const runner = new MemoryRestCycleRunner(providerSpy, () => now, {
      minIntervalMs: 3_600_000,
      sleepDaemonSchedule: {
        checkIntervalMs: 3_600_000,
        sleepIntervalMs: 3_600_000
      },
      schedulerThresholds: {
        minStaleWorkingMemoryCount: 3,
        minDueActionCount: 1,
        minIntervalFraction: 1.0
      }
    });
    const state = createDaemonState();
    state.lastSleptAt = T0;

    const beforeDue = await runner.runScheduledSleepCheck(state);

    expect(beforeDue).toBeDefined();
    expect(beforeDue?.slept).toBe(false);
    if (beforeDue === undefined || beforeDue.slept) throw new Error("unreachable");
    expect(beforeDue.awakeReason).toBe("interval_not_elapsed");
    expect(providerSpy).not.toHaveBeenCalled();
    expect(state.sleepCount).toBe(0);
    expect(state.sleepReceipts).toHaveLength(0);

    now = T1_HOUR;
    const due = await runner.runScheduledSleepCheck(state);

    expect(providerSpy).toHaveBeenCalledTimes(1);
    expect(due).toBeDefined();
    expect(due?.slept).toBe(true);
    if (due === undefined || !due.slept) throw new Error("unreachable");

    const sleepReceipt = due.sleepReceipt;
    const tickReceipt = sleepReceipt.tickReceipt;
    const consolidation = tickReceipt.consolidationReceipt;

    expect(sleepReceipt.protocol).toBe(OMEGA_SLEEP_DAEMON_PROTOCOL);
    expect(sleepReceipt.sleptAt).toBe(T1_HOUR);
    expect(tickReceipt.protocol).toBe(OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL);
    expect(tickReceipt.due).toBe(true);
    expect(tickReceipt.schedulerDecision?.verdict).toBe("due");
    expect(consolidation).toBeDefined();
    expect(consolidation?.outcome).toBe("dry_run");
    expect(consolidation?.isDryRun).toBe(true);
    expect(consolidation?.applied).toBe(false);
    expect(consolidation?.plannedActions.map((planned) => planned.id)).toEqual([
      "act_daemon_cadence"
    ]);
    expect(consolidation?.summary).toMatchObject({
      outcome: "dry_run",
      planId: pressure.plan.id,
      plannedMutableActionCount: 1,
      archivedRecordCount: 1
    });
    expect(tickReceipt.applied).toBe(false);
    expect(tickReceipt.rollbackRef).toBeUndefined();
    expect(state.sleepCount).toBe(1);
    expect(state.sleepReceipts[0]).toBe(sleepReceipt);
  });
});

// ---------------------------------------------------------------------------
// Protocol constant and receipt shape
// ---------------------------------------------------------------------------

describe("protocol constant and receipt invariants", () => {
  it("OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL is the correct v1 string", () => {
    expect(OMEGA_MEMORY_REST_CYCLE_RUNNER_PROTOCOL).toBe(
      "omega-memory-rest-cycle-runner/v1"
    );
  });

  it("every tick receipt carries the protocol field", async () => {
    const pressure = makeIdlePressure();
    const runner = new MemoryRestCycleRunner(async () => pressure, () => T0, {
      minIntervalMs: 0
    });
    const receipt = await runner.tick(undefined, false);
    expect(receipt.protocol).toBe("omega-memory-rest-cycle-runner/v1");
  });

  it("every tick receipt carries tickedAt matching the injected clock", async () => {
    const pressure = makeIdlePressure();
    const fixedClock = () => T1_HOUR;
    const runner = new MemoryRestCycleRunner(async () => pressure, fixedClock, {
      minIntervalMs: 0
    });
    const receipt = await runner.tick(undefined, false);
    expect(receipt.tickedAt).toBe(T1_HOUR);
  });

  it("metadata is passed through to the tick receipt when set", async () => {
    const pressure = makeIdlePressure();
    const runner = new MemoryRestCycleRunner(async () => pressure, () => T0, {
      minIntervalMs: 0,
      metadata: { source: "test-runner", runId: "run_42" }
    });
    const receipt = await runner.tick(undefined, false);
    expect(receipt.metadata).toEqual({ source: "test-runner", runId: "run_42" });
  });
});

// ---------------------------------------------------------------------------
// Composition proof: runner composes, does not reimplement
// ---------------------------------------------------------------------------

describe("composition: runner calls scheduler + apply, does not reimplement logic", () => {
  it("schedulerDecision is the verbatim output of decideRestCycle (same proposedPlan ref)", async () => {
    const actions = [makeAction("act_1", "archive_working_memory")];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0
    });

    const receipt = await runner.tick(undefined, false);

    // The scheduler's proposedPlan must be the same reference as the one in the receipt
    expect(receipt.schedulerDecision?.proposedPlan).toBe(pressure.plan);
  });

  it("consolidation uses the plan from the scheduler decision, not a copy", async () => {
    const actions = [makeAction("act_1", "archive_working_memory")];
    const pressure = makeDuePressure(actions, 4);

    const runner = new MemoryRestCycleRunner(async () => pressure, () => T1_HOUR, {
      minIntervalMs: 0
    });

    const receipt = await runner.tick(undefined, false);

    // The consolidation receipt's planId must match the plan's id
    expect(receipt.consolidationReceipt?.planId).toBe(pressure.plan.id);
  });
});


// ---------------------------------------------------------------------------
// control-6: the shell hooks (approvePlan / verifyPlan) used by `omega memory rest-cycle`
// ---------------------------------------------------------------------------

describe("control-6: approvePlan and verifyPlan", () => {
  const thresholds = { minStaleWorkingMemoryCount: 3, minDueActionCount: 1, minIntervalFraction: 1.0 };
  const due = () => makeDuePressure([makeAction("act_1", "archive_working_memory")], 4);

  it("a plan that does not match the store throws RestCyclePlanMismatchError with the reasons, and the port is never written", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1")]);
    const runner = new MemoryRestCycleRunner(async () => due(), () => T1_HOUR, {
      minIntervalMs: 0, applyEnabled: true, store, schedulerThresholds: thresholds,
      verifyPlan: async () => ["rec_9 is not in the store", "rec_8 is not in the store"]
    });
    const error = await runner.tick(undefined, false).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(RestCyclePlanMismatchError);
    expect((error as RestCyclePlanMismatchError).mismatches).toEqual(["rec_9 is not in the store", "rec_8 is not in the store"]);
    expect((error as RestCyclePlanMismatchError).code).toBe("REST_CYCLE_PLAN_MISMATCH");
    expect(store.takeCallCount + store.putCallCount + store.deleteCallCount + store.restoreCallCount).toBe(0);
  });

  it("verifyPlan sees the plan approvePlan returned, and the applied plan is that approved plan", async () => {
    const store = new FakeConsolidationStore();
    store.seed([makeRecord("rec_1")]);
    const seenByVerify: string[] = [];
    const runner = new MemoryRestCycleRunner(async () => due(), () => T1_HOUR, {
      minIntervalMs: 0, applyEnabled: true, store, schedulerThresholds: thresholds,
      approvePlan: (plan) => ({ ...plan, reviewerId: "alice" }),
      verifyPlan: (plan) => { seenByVerify.push(String(plan.reviewerId)); return []; }
    });
    const receipt = await runner.tick(undefined, false);
    expect(seenByVerify).toEqual(["alice"]);
    expect(receipt.due).toBe(true);
    expect(receipt.consolidationReceipt?.planId).toBe(receipt.schedulerDecision?.proposedPlan?.id);
  });

  it("verifyPlan is not consulted on a dry run (nothing would be written), but approvePlan still shapes the dry-run plan", async () => {
    const verify = vi.fn(async () => ["would refuse"]);
    const approve = vi.fn((plan: MemoryConsolidationPlan) => plan);
    const runner = new MemoryRestCycleRunner(async () => due(), () => T1_HOUR, {
      minIntervalMs: 0, schedulerThresholds: thresholds, verifyPlan: verify, approvePlan: approve
    });
    const receipt = await runner.tick(undefined, false);
    expect(verify).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(receipt).toMatchObject({ due: true, applied: false });
  });

  it("neither hook runs when the scheduler says not due", async () => {
    const verify = vi.fn(() => []);
    const approve = vi.fn((plan: MemoryConsolidationPlan) => plan);
    const runner = new MemoryRestCycleRunner(async () => makeIdlePressure(), () => T1_HOUR, { minIntervalMs: 0, applyEnabled: true, verifyPlan: verify, approvePlan: approve });
    const receipt = await runner.tick(undefined, false);
    expect(receipt.due).toBe(false);
    expect(verify).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });
});
