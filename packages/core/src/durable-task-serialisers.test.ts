import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  compensateOmegaDurableTaskEpoch,
  createOmegaDurableTaskCompensationNoop,
  createOmegaDurableTaskMemoryWriteCompensator,
  createOmegaDurableTaskMemoryWriteStep,
  createOmegaDurableTaskRecoveryPlan,
  isOmegaDurableTaskDueRunReceipt,
  omegaDurableTaskCompensationReceiptToJson,
  omegaDurableTaskEpochReceiptToJson,
  omegaDurableTaskMemoryWriteReceiptToJson,
  omegaDurableTaskRecoveryPlanToJson,
  omegaDurableTaskScheduleDueState,
  parseOmegaDurableTaskDueRunReceipt,
  planOmegaDurableTaskSchedule,
  runDueOmegaDurableTaskSchedules,
  runOmegaDurableTaskEpoch,
  type ContextLease
} from "./index.js";

const AT = "2026-06-09T00:00:00.000Z";
const noUndefined = (v: unknown): boolean => JSON.stringify(v) === JSON.stringify(JSON.parse(JSON.stringify(v)));

describe("durable-task JSON serialisers carry the real receipts (journal replay, compensation)", () => {
  it("epoch + memory-write + compensation receipts survive a JSON round trip, and replay returns the same step result", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const block = await memory.createBlock({ label: "scratch", content: "", scope: "agent", agentIds: ["a"] });
    const lease: ContextLease = { id: "l1", issuer: { id: "lead" }, holder: { id: "a", agentId: "a" }, refs: [{ kind: "memory", id: block.id }], permissions: ["write_back"], createdAt: AT };
    const steps = [createOmegaDurableTaskMemoryWriteStep({ stepId: "w", memory, rollbackStore, lease, actorAgentId: "a", record: { scope: "agent", agentId: "a", kind: "semantic", content: "remember me", tags: [], importance: 0.5 } })];
    const first = await runOmegaDurableTaskEpoch({ taskId: "t", epochId: "e1", journal, steps, at: AT });
    const replay = await runOmegaDurableTaskEpoch({ taskId: "t", epochId: "e1", journal, steps, at: "2031-01-01T00:00:00.000Z" });
    expect(replay.steps[0]?.replayed).toBe(true);
    expect(replay.steps[0]?.result).toEqual(first.steps[0]?.result);
    expect(await memory.list("agent")).toHaveLength(1); // the side effect ran exactly once

    const epochJson = omegaDurableTaskEpochReceiptToJson(first);
    expect(noUndefined(epochJson)).toBe(true);
    expect(epochJson).toMatchObject({ taskId: "t", epochId: "e1", status: "succeeded" });
    const writeReceipt = first.steps[0]!.result as never;
    expect(omegaDurableTaskMemoryWriteReceiptToJson(writeReceipt)).toEqual(JSON.parse(JSON.stringify(writeReceipt)));

    const compensation = await compensateOmegaDurableTaskEpoch({ taskId: "t", epochId: "e1", journal, compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory, rollbackStore, actorAgentId: "a" }) });
    expect(compensation.compensated).toBe(1);
    expect(await memory.list("agent")).toHaveLength(0);
    expect(omegaDurableTaskCompensationReceiptToJson(compensation)).toMatchObject({ taskId: "t", compensated: 1 });
  });

  it("recovery plan serialises, and an interrupted activity blocks for review instead of replaying", () => {
    const plan = createOmegaDurableTaskRecoveryPlan({
      taskId: "t2", epochId: "e", expectedStepIds: ["call"], at: "2026-06-09T00:10:00.000Z", staleAfterMs: 1_000,
      records: [{ protocol: "omega-durable-task-journal-record/v0", taskId: "t2", epochId: "e", stepId: "call", stepKind: "activity", status: "started", idempotencyKey: "k", recordId: "r1", identityFingerprint: "i", fingerprint: "f", metadata: { sequence: 0 }, createdAt: AT, updatedAt: AT } as never]
    });
    expect(plan.decision).toBe("needs_review");
    expect(omegaDurableTaskRecoveryPlanToJson(plan)).toMatchObject({ decision: "needs_review", taskId: "t2" });
  });
});

describe("due-run drain", () => {
  it("a manual and a release schedule are never queued; an invalid cadence is rejected before any queueing", async () => {
    const queued: string[] = [];
    const receipt = await runDueOmegaDurableTaskSchedules({
      now: AT,
      schedules: [
        { scheduleId: "m", taskId: "tm", cadence: "manual" },
        { scheduleId: "r", taskId: "tr", cadence: "release" },
        { scheduleId: "d", taskId: "td", cadence: "hourly", lastRunAt: "2026-06-08T00:00:00.000Z" }
      ],
      queue: { async queueDueTask(plan) { queued.push(plan.scheduleId); return true; } }
    });
    expect(queued).toEqual(["d"]);
    expect(receipt.counts).toMatchObject({ schedules: 3, due: 1, skipped: 2, queued: 1 });
    expect(isOmegaDurableTaskDueRunReceipt(receipt)).toBe(true);
    expect(parseOmegaDurableTaskDueRunReceipt(JSON.parse(JSON.stringify(receipt)))).toMatchObject({ receiptId: receipt.receiptId });
    expect(isOmegaDurableTaskDueRunReceipt({ protocol: "x" })).toBe(false);
    expect(() => planOmegaDurableTaskSchedule({ taskId: "x", cadence: "interval" })).toThrow(/intervalMs/);
    expect(() => planOmegaDurableTaskSchedule({ taskId: "x", cadence: "daily", intervalMs: -5 })).toThrow(/positive/);
    expect(() => omegaDurableTaskScheduleDueState({ protocol: "omega-durable-task-schedule/v0", scheduleId: "s", taskId: "t", cadence: "daily", lastRunAt: "bogus", expectedStepIds: [] }, AT)).toThrow(/lastRunAt/);
  });
});
