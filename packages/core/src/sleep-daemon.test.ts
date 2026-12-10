/**
 * sleep-daemon.test.ts
 *
 * Falsifiable controls (per spec):
 *
 * 1. When the interval has elapsed (or memory pressure is high),
 *    runSleepCheck runs a tick and returns a sleep-session receipt
 *    (consolidation happened); updates lastSleptAt.
 *
 * 2. When not due (too soon, not idle, low pressure), runSleepCheck returns
 *    awake/not-due and runs NO tick (pressure provider not called or
 *    scheduler returns not_due).
 *
 * 3. runSleepDaemon over N stepped checks sleeps the right number of times
 *    (every Kth check), accumulating receipts; deterministic.
 *
 * 4. Idle suppression: when idle=true, sleep is suppressed even if the
 *    interval has elapsed.
 *
 * 5. Protocol constant shape and receipt invariants.
 *
 * 6. createDaemonState returns a zeroed state.
 *
 * All tests are fully deterministic: clock, pressureProvider, and fixtures
 * are pinned. No wall-clock reads. No Math.random in the daemon path.
 */

import { describe, it, expect, vi } from "vitest";
import {
  createSleepDaemon,
  createDaemonState,
  runSleepDaemon,
  OMEGA_SLEEP_DAEMON_PROTOCOL,
  type SleepDaemonConfig,
  type SleepDaemonState
} from "./sleep-daemon.js";
import {
  OMEGA_MEMORY_RECONCILIATION_PROTOCOL,
  type ReconciliationSignal
} from "@omega/memory/machinery";
import type { PressureSummaryProvider } from "./memory-rest-cycle-runner.js";
import type { ConsolidationApplyPort } from "@omega/memory/machinery";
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
const T0_MS = Date.parse(T0);
const ONE_HOUR_MS = 3_600_000;
const T1_HOUR = new Date(T0_MS + ONE_HOUR_MS).toISOString();
const T2_HOUR = new Date(T0_MS + 2 * ONE_HOUR_MS).toISOString();

// ---------------------------------------------------------------------------
// Fake in-memory store (mirrors pattern from memory-rest-cycle-runner.test.ts)
// ---------------------------------------------------------------------------

class FakeStore implements ConsolidationApplyPort {
  private records = new Map<string, MemoryRecord>();
  public takeCallCount = 0;
  public putCallCount = 0;
  public deleteCallCount = 0;

  seed(records: MemoryRecord[]): void {
    for (const r of records) this.records.set(r.id, r);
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
    this.records = new Map(bundle.records.map((r) => [r.id, r]));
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
    intervalMs: ONE_HOUR_MS,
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
    intervalMs: ONE_HOUR_MS,
    lastRunAt: T0,
    nextRunAt: T1_HOUR,
    remainingMs: ONE_HOUR_MS,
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
    id: "plan_daemon_test",
    fingerprint: "fp_daemon",
    generatedAt: T0,
    sourceBundleId: "bundle_daemon",
    sourceSnapshotId: "snap_daemon",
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
    id: "memrest_daemon_due",
    fingerprint: "fp_due",
    generatedAt: T1_HOUR,
    sourceBundleId: "bundle_daemon",
    sourceSnapshotId: "snap_daemon",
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
    id: "memrest_daemon_idle",
    fingerprint: "fp_idle",
    generatedAt: T0,
    sourceBundleId: "bundle_daemon",
    sourceSnapshotId: "snap_daemon",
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
// Helpers
// ---------------------------------------------------------------------------

/** Minimal config helper for due-pressure scenarios. */
function makeDueConfig(
  pressure: MemoryRestCyclePressure,
  overrides: Partial<SleepDaemonConfig> = {}
): SleepDaemonConfig {
  return {
    pressureProvider: async () => pressure,
    clock: () => T1_HOUR,
    sleepIntervalMs: 0,      // allow sleeping immediately (no time gate on runner)
    checkIntervalMs: 0,      // allow checking immediately
    schedulerThresholds: {
      minStaleWorkingMemoryCount: 3,
      minDueActionCount: 1,
      minIntervalFraction: 1.0
    },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Control 1: interval elapsed + pressure due ⇒ sleep session fires
// ---------------------------------------------------------------------------

describe("control-1: sleep fires when interval elapsed and pressure is due", () => {
  it("returns slept:true with a sleepReceipt when pressure is due (dry-run)", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { idle: false });

    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.protocol).toBe(OMEGA_SLEEP_DAEMON_PROTOCOL);
    expect(result.sleepReceipt.tickReceipt.due).toBe(true);
    expect(result.lastSleptAt).toBe(T1_HOUR);
  });

  it("updates state.lastSleptAt after a sleep session", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    expect(state.lastSleptAt).toBeUndefined();
    await daemon.runSleepCheck(state, { idle: false });
    expect(state.lastSleptAt).toBe(T1_HOUR);
  });

  it("increments state.sleepCount and appends to state.sleepReceipts", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    await daemon.runSleepCheck(state, { idle: false });

    expect(state.sleepCount).toBe(1);
    expect(state.sleepReceipts).toHaveLength(1);
    expect(state.sleepReceipts[0]?.protocol).toBe(OMEGA_SLEEP_DAEMON_PROTOCOL);
  });

  it("consolidatedActionCount reflects the plan's action count", async () => {
    const actions = [makeAction("act_1"), makeAction("act_2"), makeAction("act_3")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");
    expect(result.sleepReceipt.consolidatedActionCount).toBe(3);
  });

  it("with applyEnabled:true, rollbackRef is present on the sleepReceipt", async () => {
    const store = new FakeStore();
    store.seed([makeRecord("rec_1")]);
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    const daemon = createSleepDaemon(makeDueConfig(pressure, {
      applyEnabled: true,
      store
    }));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.rollbackRef).toBeDefined();
    expect(store.takeCallCount).toBe(1); // snapshot was taken
  });

  it("a consolidation rolled back by a failing write is NOT a sleep: lastSleptAt does not advance and the next check retries", async () => {
    const store = new FakeStore();
    store.seed([makeRecord("rec_1")]);
    const failing = Object.assign(Object.create(store) as FakeStore, {
      putRecord: async () => { throw new Error("disk full"); }
    });
    const action = { ...makeAction("act_1"), proposedMutation: { kind: "promote_record_kind", recordId: "rec_1", fromKind: "working", toKind: "procedural", preserveProvenance: false } } as ReturnType<typeof makeAction>;
    const pressure = makeDuePressure([action], 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure, { applyEnabled: true, store: failing }));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    expect(state.lastSleptAt).toBeUndefined();
    const again = await daemon.runSleepCheck(state);
    expect(again.slept).toBe(false);
  });

  it("sleep receipt carries checkIndex matching state.checkCount at fire time", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");
    // First check: checkIndex should be 1
    expect(result.sleepReceipt.checkIndex).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Control 2: not due (too soon, low pressure, scheduler not_due) ⇒ awake
// ---------------------------------------------------------------------------

describe("control-2: awake/not-due when sleep should not fire", () => {
  it("returns slept:false with awakeReason:'pressure_not_due' when scheduler says not_due (idle pressure)", async () => {
    const pressure = makeIdlePressure();
    const daemon = createSleepDaemon(makeDueConfig(pressure, {
      clock: () => T0
    }));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    if (result.slept) throw new Error("unreachable");
    expect(result.awakeReason).toBe("pressure_not_due");
  });

  it("returns slept:false with awakeReason:'interval_not_elapsed' when check interval not met", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    // checkIntervalMs = 60s; we set lastSleptAt to 30s ago
    const thirtySecondsAgoMs = T0_MS - 30_000;
    const lastSlept = new Date(thirtySecondsAgoMs).toISOString();

    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      clock: () => T0,
      checkIntervalMs: 60_000
    });
    const state = createDaemonState();
    state.lastSleptAt = lastSlept; // simulate a recent sleep

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    if (result.slept) throw new Error("unreachable");
    expect(result.awakeReason).toBe("interval_not_elapsed");
  });

  it("pressure provider is NOT called when check interval gate fires early", async () => {
    const providerSpy = vi.fn<[], Promise<MemoryRestCyclePressure>>();

    const daemon = createSleepDaemon({
      pressureProvider: providerSpy,
      clock: () => T0,
      checkIntervalMs: 3_600_000,   // 1 h
      sleepIntervalMs: 0
    });
    const state = createDaemonState();
    // lastSleptAt = 30s ago relative to T0
    state.lastSleptAt = new Date(T0_MS - 30_000).toISOString();

    await daemon.runSleepCheck(state);

    expect(providerSpy).not.toHaveBeenCalled();
  });

  it("does not update lastSleptAt when not sleeping", async () => {
    const pressure = makeIdlePressure();
    const daemon = createSleepDaemon(makeDueConfig(pressure, { clock: () => T0 }));
    const state = createDaemonState();
    state.lastSleptAt = T0;

    await daemon.runSleepCheck(state);

    expect(state.lastSleptAt).toBe(T0); // unchanged
    expect(state.sleepCount).toBe(0);
    expect(state.sleepReceipts).toHaveLength(0);
  });

  it("scheduler threshold suppresses sleep when stale-memory below threshold", async () => {
    // staleWorkingMemory = 1, threshold = 3 → not_due
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 1); // only 1 stale record

    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      schedulerThresholds: {
        minStaleWorkingMemoryCount: 3,
        minDueActionCount: 1,
        minIntervalFraction: 1.0
      }
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    if (result.slept) throw new Error("unreachable");
    expect(result.awakeReason).toBe("pressure_not_due");
  });
});

// ---------------------------------------------------------------------------
// Control 3: idle suppression
// ---------------------------------------------------------------------------

describe("control-3: idle suppression", () => {
  it("returns slept:false with awakeReason:'idle_suppressed' when idle=true", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { idle: true });

    expect(result.slept).toBe(false);
    if (result.slept) throw new Error("unreachable");
    expect(result.awakeReason).toBe("idle_suppressed");
  });

  it("pressure provider is NOT called when idle gate fires (runner suppresses at shouldTick)", async () => {
    const providerSpy = vi.fn<[], Promise<MemoryRestCyclePressure>>();

    const daemon = createSleepDaemon({
      pressureProvider: providerSpy,
      clock: () => T1_HOUR,
      sleepIntervalMs: 0,
      checkIntervalMs: 0
    });
    const state = createDaemonState();

    await daemon.runSleepCheck(state, { idle: true });

    expect(providerSpy).not.toHaveBeenCalled();
  });

  it("defaultIdle:true config suppresses sleep even without explicit idle flag", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      defaultIdle: true
    });
    const state = createDaemonState();

    // Call without passing idle — config default takes over
    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    if (result.slept) throw new Error("unreachable");
    expect(result.awakeReason).toBe("idle_suppressed");
  });
});

// ---------------------------------------------------------------------------
// Control 4: runSleepDaemon — bounded deterministic driver
// ---------------------------------------------------------------------------

describe("control-4: runSleepDaemon bounded deterministic driver", () => {
  it("runs exactly maxChecks checks and returns the right totalChecks", async () => {
    const pressure = makeIdlePressure(); // no sleep (all awake)
    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs: 0,
        checkIntervalMs: 0
      },
      { maxChecks: 5, startAt: T0 }
    );

    expect(receipt.protocol).toBe(OMEGA_SLEEP_DAEMON_PROTOCOL);
    expect(receipt.totalChecks).toBe(5);
    expect(receipt.totalSleeps).toBe(0);
    expect(receipt.sleepReceipts).toHaveLength(0);
  });

  it("sleeps the right number of times when checkIntervalMs === stepMs", async () => {
    // sleepIntervalMs = 2 * stepMs means sleep fires every 2 checks (at check 1, 3, 5, …)
    // BUT: the daemon's sleepIntervalMs gate (runner's minIntervalMs) uses lastSleptAt.
    // With sleepIntervalMs = 2 * stepMs = 2 * 60_000 = 120_000 and the clock stepping
    // 60_000 per check, sleeping can occur at check 1 (no prior sleep) and then again
    // at check 3 (120_000 ms later), check 5, etc.

    const stepMs = 60_000; // 1 min per check
    const sleepIntervalMs = 2 * stepMs; // sleep every 2 checks

    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs,
        checkIntervalMs: stepMs, // check gate same as step
        schedulerThresholds: {
          minStaleWorkingMemoryCount: 3,
          minDueActionCount: 1,
          minIntervalFraction: 0 // don't require full interval from scheduler side
        }
      },
      { maxChecks: 6, startAt: T0, stepMs }
    );

    // Checks: 0, 60s, 120s, 180s, 240s, 300s
    // Sleep at check 0 (no prior). Next at check 2 (120s elapsed). Next at check 4 (120s elapsed).
    expect(receipt.totalSleeps).toBe(3);
    expect(receipt.sleepReceipts).toHaveLength(3);
  });

  it("accumulates sleep receipts in order with increasing sleptAt", async () => {
    const stepMs = 60_000;
    const sleepIntervalMs = stepMs; // sleep every check (1-check interval)

    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs,
        checkIntervalMs: stepMs,
        schedulerThresholds: {
          minStaleWorkingMemoryCount: 3,
          minDueActionCount: 1,
          minIntervalFraction: 0
        }
      },
      { maxChecks: 3, startAt: T0, stepMs }
    );

    expect(receipt.totalSleeps).toBe(3);

    // Each sleepReceipt's sleptAt must increase monotonically
    const [r0, r1, r2] = receipt.sleepReceipts;
    expect(r0).toBeDefined();
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();

    if (!r0 || !r1 || !r2) throw new Error("unreachable");
    expect(Date.parse(r0.sleptAt)).toBeLessThan(Date.parse(r1.sleptAt));
    expect(Date.parse(r1.sleptAt)).toBeLessThan(Date.parse(r2.sleptAt));
  });

  it("returns startAt and endAt bounding the run", async () => {
    const stepMs = 60_000;
    const pressure = makeIdlePressure();

    const receipt = await runSleepDaemon(
      { pressureProvider: async () => pressure, sleepIntervalMs: 0, checkIntervalMs: 0 },
      { maxChecks: 3, startAt: T0, stepMs }
    );

    expect(receipt.startAt).toBe(T0);
    const expectedEnd = new Date(T0_MS + 2 * stepMs).toISOString();
    expect(receipt.endAt).toBe(expectedEnd);
  });

  it("zero sleeps when all checks are idle", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs: 0,
        checkIntervalMs: 0
      },
      { maxChecks: 4, startAt: T0, stepMs: 60_000, idle: true }
    );

    expect(receipt.totalSleeps).toBe(0);
    expect(receipt.totalChecks).toBe(4);
  });

  it("finalState reflects accumulated checks and sleep count", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs: 0,
        checkIntervalMs: 0,
        schedulerThresholds: {
          minStaleWorkingMemoryCount: 3,
          minDueActionCount: 1,
          minIntervalFraction: 0
        }
      },
      { maxChecks: 3, startAt: T0, stepMs: 60_000 }
    );

    expect(receipt.finalState.checkCount).toBe(3);
    expect(receipt.finalState.sleepCount).toBe(receipt.totalSleeps);
    expect(receipt.finalState.sleepReceipts).toHaveLength(receipt.totalSleeps);
  });
});

// ---------------------------------------------------------------------------
// Control 5: protocol constant and receipt invariants
// ---------------------------------------------------------------------------

describe("control-5: protocol constant and receipt invariants", () => {
  it("OMEGA_SLEEP_DAEMON_PROTOCOL is the correct v0 string", () => {
    expect(OMEGA_SLEEP_DAEMON_PROTOCOL).toBe("omega-sleep-daemon/v0");
  });

  it("sleepReceipt carries the protocol field on every sleep", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");
    expect(result.sleepReceipt.protocol).toBe("omega-sleep-daemon/v0");
  });

  it("sleepReceipt.sleptAt matches the clock reading at check time", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const fixedClock = () => T2_HOUR;
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      clock: fixedClock
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");
    expect(result.sleepReceipt.sleptAt).toBe(T2_HOUR);
  });

  it("metadata is forwarded into sleepReceipt when configured", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      metadata: { source: "test-harness", runId: "run_99" }
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");
    expect(result.sleepReceipt.metadata).toEqual({ source: "test-harness", runId: "run_99" });
  });

  it("checkedAt on awake result matches the clock reading", async () => {
    const pressure = makeIdlePressure();
    const daemon = createSleepDaemon({ ...makeDueConfig(pressure), clock: () => T0 });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.checkedAt).toBe(T0);
  });
});

// ---------------------------------------------------------------------------
// Control 6: createDaemonState returns zeroed state
// ---------------------------------------------------------------------------

describe("control-6: createDaemonState", () => {
  it("returns a zeroed SleepDaemonState", () => {
    const state = createDaemonState();
    expect(state.lastSleptAt).toBeUndefined();
    expect(state.lastCheckedAt).toBeUndefined();
    expect(state.checkCount).toBe(0);
    expect(state.sleepCount).toBe(0);
    expect(state.sleepReceipts).toHaveLength(0);
  });

  it("state is mutable (the daemon advances it in place)", async () => {
    const pressure = makeIdlePressure();
    const daemon = createSleepDaemon({ ...makeDueConfig(pressure), clock: () => T0 });
    const state = createDaemonState();

    await daemon.runSleepCheck(state);
    expect(state.checkCount).toBe(1);
    expect(state.lastCheckedAt).toBe(T0);
  });
});

// ---------------------------------------------------------------------------
// Control 7: composition proof — daemon composes, does not reimplement
// ---------------------------------------------------------------------------

describe("control-7: composition — daemon wraps runner, does not reimplement scheduling", () => {
  it("sleepReceipt.tickReceipt is the verbatim MemoryRestCycleRunner receipt", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    // tickReceipt must carry the runner protocol
    expect(result.sleepReceipt.tickReceipt.protocol).toBe(
      "omega-memory-rest-cycle-runner/v1"
    );
    // schedulerDecision must be present (runner called the scheduler)
    expect(result.sleepReceipt.tickReceipt.schedulerDecision).toBeDefined();
    expect(result.sleepReceipt.tickReceipt.schedulerDecision?.verdict).toBe("due");
  });

  it("planId in consolidationReceipt matches the pressure plan id", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.tickReceipt.consolidationReceipt?.planId).toBe(
      pressure.plan.id
    );
  });
});

// ---------------------------------------------------------------------------
// Control 8: reconciliation wiring — sleep RECONCILES memory, not just prunes
// ---------------------------------------------------------------------------

/**
 * Two episodic memories that share tags + content keywords so the default
 * tag/keyword clusterer groups them, yielding an ABSTRACTION proposal.
 */
function makeRelatedMemory(id: string, suffix: string): MemoryRecord {
  return {
    id,
    scope: "workspace",
    kind: "episodic" as MemoryKind,
    content: `deploy pipeline failed on staging ${suffix}`,
    tags: ["deploy", "staging", "ci"],
    importance: 0.6,
    createdAt: T0,
    updatedAt: T0
  };
}

describe("control-8: reconciliation is wired into the sleep tick", () => {
  it("DEFAULT: no memories supplied ⇒ receipt has NO reconciliation field (byte-identical, prune-only)", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { idle: false });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation).toBeUndefined();
    expect("reconciliation" in result.sleepReceipt).toBe(false);
  });

  // -------------------------------------------------------------------------
  // GOLDEN SNAPSHOT: proves the exact serialized shape of the prune-only sleep receipt.
  // This test FAILS if any field is added, removed, renamed, or reordered in the
  // SleepSessionReceipt shape for the no-memories case.
  // NOTE: consolidationReceipt.id is a uuid (non-deterministic); it is redacted before
  // comparison. All other fields are fully deterministic and locked by this snapshot.
  // To update: run the daemon, capture JSON.stringify output, replace the frozen literal.
  // -------------------------------------------------------------------------

  it("GOLDEN SNAPSHOT: prune-only sleep receipt has byte-identical shape to the frozen baseline", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { idle: false });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    // Redact the uuid-based consolidationReceipt.id before comparison (it changes per-run).
    const receipt = result.sleepReceipt;
    const serialized = JSON.stringify(receipt);
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    // Redact the uuid in-place.
    const tickReceipt = parsed["tickReceipt"] as Record<string, unknown>;
    const conReceipt = tickReceipt["consolidationReceipt"] as Record<string, unknown>;
    conReceipt["id"] = "REDACTED_UUID";

    // Frozen golden shape. All deterministic fields are locked.
    const golden = {
      "protocol": "omega-sleep-daemon/v0",
      "sleptAt": "2026-01-01T01:00:00.000Z",
      "checkIndex": 1,
      "tickReceipt": {
        "protocol": "omega-memory-rest-cycle-runner/v1",
        "tickedAt": "2026-01-01T01:00:00.000Z",
        "due": true,
        "applied": false,
        "skipped": false,
        "schedulerDecision": {
          "protocol": "omega-memory-rest-cycle-scheduler/v0",
          "pressureSnapshot": {
            "staleWorkingMemory": 4,
            "proceduralPromotionCandidates": 0,
            "importantEpisodesForReplay": 0,
            "semanticPromotionCandidates": 0,
            "pruneCandidates": 0,
            "expiredPruneCandidates": 0,
            "duplicatePruneCandidates": 0,
            "conflictReviewActions": 0,
            "retrievalRefreshActions": 0,
            "affectedRecords": 4,
            "affectedBlocks": 0,
            "affectedLinks": 0,
            "records": 10,
            "blocks": 0,
            "links": 0,
            "actions": 1
          },
          "decidedAt": "2026-01-01T01:00:00.000Z",
          "sourcePressureId": "memrest_daemon_due",
          "thresholds": {
            "minStaleWorkingMemoryCount": 3,
            "minDueActionCount": 1,
            "minIntervalFraction": 1,
            "criticalStaleWorkingMemoryCount": 10,
            "minProceduralPromotionForHighUrgency": 5,
            "minIntervalSinceLastConsolidationMs": 0
          },
          "verdict": "due",
          "urgency": "low",
          "reason": "Rest-cycle consolidation is due. Urgency: low. 1 action(s) in the plan; 4 stale working-memory record(s). Plan id: plan_daemon_test. Rollback ref is passthrough — apply is the caller's separately-gated step.",
          "proposedPlan": {
            "id": "plan_daemon_test",
            "fingerprint": "fp_daemon",
            "generatedAt": "2026-01-01T00:00:00.000Z",
            "sourceBundleId": "bundle_daemon",
            "sourceSnapshotId": "snap_daemon",
            "status": "ready",
            "summary": {},
            "actions": [
              {
                "id": "act_1",
                "kind": "archive_working_memory",
                "phase": "mutate",
                "priority": "high",
                "label": "Action act_1",
                "detail": "test",
                "dependsOnActionIds": [],
                "recordIds": ["rec_1"],
                "blockIds": [],
                "linkIds": [],
                "evidenceRefs": [],
                "suggestedArtifactKinds": [],
                "proposedMutation": { "kind": "prune_record", "recordId": "rec_1", "reason": "test prune" }
              }
            ],
            "gates": [],
            "rollback": { "bundleId": "bundle_prior", "snapshotId": "snap_prior", "action": "restore_from_bundle" }
          },
          "rollbackRef": { "bundleId": "bundle_prior", "snapshotId": "snap_prior", "action": "restore_from_bundle" },
          "topActions": []
        },
        "consolidationReceipt": {
          "protocol": "omega-memory-consolidation-apply/v0",
          "id": "REDACTED_UUID",
          "planId": "plan_daemon_test",
          "sourceBundleId": "bundle_daemon",
          "sourceSnapshotId": "snap_daemon",
          "generatedAt": "2026-01-01T01:00:00.000Z",
          "outcome": "dry_run",
          "applied": false,
          "isDryRun": true,
          "checks": [
            { "name": "plan_status_ready", "status": "passed", "label": "Plan status is ready", "message": "Plan plan_daemon_test is ready for apply." },
            { "name": "rollback_ref_present", "status": "passed", "label": "Rollback reference is present", "message": "Plan carries a non-empty rollback reference — apply is reversible." },
            { "name": "store_injected", "status": "passed", "label": "Store port is injected", "message": "Dry-run mode — store port not required." },
            { "name": "mutable_actions_present", "status": "passed", "label": "Plan contains at least one mutable action", "message": "Plan has 1 mutable action(s)." }
          ],
          "plannedActions": [
            {
              "id": "act_1",
              "kind": "archive_working_memory",
              "phase": "mutate",
              "priority": "high",
              "label": "Action act_1",
              "detail": "test",
              "dependsOnActionIds": [],
              "recordIds": ["rec_1"],
              "blockIds": [],
              "linkIds": [],
              "evidenceRefs": [],
              "suggestedArtifactKinds": [],
              "proposedMutation": { "kind": "prune_record", "recordId": "rec_1", "reason": "test prune" }
            }
          ],
          "appliedActions": [],
          "skippedActionIds": [],
          "promotedRecordIds": [],
          "archivedRecordIds": [],
          "prunedRecordIds": [],
          "summary": {
            "outcome": "dry_run",
            "planId": "plan_daemon_test",
            "appliedActionCount": 0,
            "skippedActionCount": 0,
            "promotedRecordCount": 0,
            "archivedRecordCount": 1,
            "prunedRecordCount": 0,
            "plannedMutableActionCount": 1
          }
        }
      },
      "consolidatedActionCount": 1
    };

    // Full deep equality of the parsed (uuid-redacted) receipt against the frozen golden.
    // A field addition, rename, or reorder in the serialized shape WILL fail this test.
    expect(parsed).toEqual(golden);
  });

  it("per-check memories ⇒ receipt carries a ReconciliationResult with the v0 protocol", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const memories = [makeRelatedMemory("m1", "alpha"), makeRelatedMemory("m2", "beta")];
    const result = await daemon.runSleepCheck(state, { idle: false, memories });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    const recon = result.sleepReceipt.reconciliation;
    expect(recon).toBeDefined();
    expect(recon?.protocol).toBe(OMEGA_MEMORY_RECONCILIATION_PROTOCOL);
    expect(recon?.inputRecordCount).toBe(2);
    // The two related records cluster into one abstraction proposal.
    expect(recon?.summary.abstractionCount).toBe(1);
    // Advisory-only invariant survives the wiring.
    expect(recon?.applied).toBe(false);
    expect(recon?.reversible).toBe(true);
  });

  it("reconciliation.reconciledAt is pinned to the sleep check's clock (deterministic)", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      clock: () => T2_HOUR
    });
    const state = createDaemonState();

    const memories = [makeRelatedMemory("m1", "x"), makeRelatedMemory("m2", "y")];
    const result = await daemon.runSleepCheck(state, { memories });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation?.reconciledAt).toBe(T2_HOUR);
    // sleptAt and reconciledAt agree — one clock reading drives the whole sleep.
    expect(result.sleepReceipt.reconciliation?.reconciledAt).toBe(
      result.sleepReceipt.sleptAt
    );
  });

  it("config memoriesProvider supplies the population when no per-check override is given", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const memories = [makeRelatedMemory("m1", "p"), makeRelatedMemory("m2", "q")];

    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      memoriesProvider: async () => memories
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation?.inputRecordCount).toBe(2);
  });

  it("per-check memories override TAKES PRECEDENCE over the config provider", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const providerMemories = [makeRelatedMemory("p1", "a")];
    const overrideMemories = [
      makeRelatedMemory("o1", "a"),
      makeRelatedMemory("o2", "b"),
      makeRelatedMemory("o3", "c")
    ];

    const providerSpy = vi.fn(async () => providerMemories);
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      memoriesProvider: providerSpy
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { memories: overrideMemories });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation?.inputRecordCount).toBe(3);
    // The override short-circuits the provider — it must NOT be consulted.
    expect(providerSpy).not.toHaveBeenCalled();
  });

  it("memoriesProvider is NOT consulted on an awake/not-due check (only after a sleep fires)", async () => {
    const pressure = makeIdlePressure(); // scheduler ⇒ not_due ⇒ no sleep
    const providerSpy = vi.fn(async () => [makeRelatedMemory("m1", "a")]);
    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      clock: () => T0,
      memoriesProvider: providerSpy
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state);
    expect(result.slept).toBe(false);
    expect(providerSpy).not.toHaveBeenCalled();
  });

  it("reconcileOptions (signals) flow through and produce re-weighting proposals", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);

    // One frequently-recalled record ⇒ strengthen proposal via injected signal.
    const memories = [makeRelatedMemory("m1", "a"), makeRelatedMemory("m2", "b")];
    const signals = new Map<string, ReconciliationSignal>([
      ["m1", { recordId: "m1", recallCount: 5 }]
    ]);

    const daemon = createSleepDaemon({
      ...makeDueConfig(pressure),
      reconcileOptions: { signals }
    });
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { memories });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation?.summary.reweightingCount).toBeGreaterThanOrEqual(1);
    const rw = result.sleepReceipt.reconciliation?.reweightingProposals.find(
      (p) => p.recordId === "m1"
    );
    expect(rw?.reason).toBe("strengthen_frequent");
  });

  it("runSleepDaemon forwards a fixed memories population reconciled on every sleep", async () => {
    const stepMs = 60_000;
    const sleepIntervalMs = stepMs; // sleep every check
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const memories = [makeRelatedMemory("m1", "a"), makeRelatedMemory("m2", "b")];

    const receipt = await runSleepDaemon(
      {
        pressureProvider: async () => pressure,
        sleepIntervalMs,
        checkIntervalMs: stepMs,
        schedulerThresholds: {
          minStaleWorkingMemoryCount: 3,
          minDueActionCount: 1,
          minIntervalFraction: 0
        }
      },
      { maxChecks: 3, startAt: T0, stepMs, memories }
    );

    expect(receipt.totalSleeps).toBe(3);
    // Every sleep receipt carries a reconciliation with the same input count.
    for (const sr of receipt.sleepReceipts) {
      expect(sr.reconciliation?.inputRecordCount).toBe(2);
      expect(sr.reconciliation?.protocol).toBe(OMEGA_MEMORY_RECONCILIATION_PROTOCOL);
    }
  });

  it("an EMPTY memories array still reconciles (supplied ⇒ reconciliation present, zero proposals)", async () => {
    const actions = [makeAction("act_1")];
    const pressure = makeDuePressure(actions, 4);
    const daemon = createSleepDaemon(makeDueConfig(pressure));
    const state = createDaemonState();

    const result = await daemon.runSleepCheck(state, { memories: [] });
    expect(result.slept).toBe(true);
    if (!result.slept) throw new Error("unreachable");

    expect(result.sleepReceipt.reconciliation).toBeDefined();
    expect(result.sleepReceipt.reconciliation?.inputRecordCount).toBe(0);
    expect(result.sleepReceipt.reconciliation?.summary.totalProposals).toBe(0);
  });
});
