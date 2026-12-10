import { describe, expect, it, vi } from "vitest";
import {
  DurableRunController,
  DurableRunRecoveryActionScheduler,
  EchoModelProvider,
  InMemoryDurableRunStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskRecoveryActionStore,
  InMemoryMemoryStore,
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  applyOmegaDurableTaskRecoveryPlan,
  compensateOmegaDurableTaskEpoch,
  createOmegaDurableTaskRecoveryPlan,
  createOmegaDurableTaskMemoryWriteCompensator,
  createOmegaDurableTaskMemoryWriteStep,
  isOmegaDurableTaskSchedulePlan,
  isOmegaDurableTaskRecoveryExecution,
  omegaDurableTaskRecoveryActionKey,
  omegaDurableTaskDueRunReceiptToJson,
  omegaDurableTaskScheduleDueState,
  omegaDurableTaskSchedulePlanToJson,
  omegaDurableTaskScheduleRunKey,
  omegaDurableTaskStepIdempotencyKey,
  OmegaRuntime,
  parseOmegaDurableTaskDueRunReceipt,
  parseOmegaDurableTaskSchedulePlan,
  parseOmegaDurableTaskRecoveryExecution,
  planOmegaDurableTaskSchedule,
  planOmegaDurableTaskRecovery,
  ProviderRegistry,
  replayOmegaDurableTaskEpoch,
  runDueOmegaDurableTaskSchedules,
  runOmegaDurableTaskEpoch,
  type ContextLease,
  type JsonObject,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskRecoveryPlan,
  type OmegaDurableTaskStepDefinition
} from "./index.js";

const AT = "2026-06-09T00:00:00.000Z";

describe("Omega durable task executor", () => {
  it("runs compute steps, journals activity results, and replays activities without re-firing side effects", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let computeCalls = 0;
    let activityCalls = 0;
    const steps: readonly OmegaDurableTaskStepDefinition[] = [
      {
        stepId: "derive-request",
        stepKind: "compute",
        input: { value: 2 },
        handler: () => {
          computeCalls += 1;
          return { result: { doubled: 4 } };
        }
      },
      {
        stepId: "call-provider",
        stepKind: "activity",
        input: { endpoint: "provider" },
        handler: ({ priorResults }) => {
          activityCalls += 1;
          return { result: { providerValue: (priorResults["derive-request"] as { doubled: number }).doubled + 1 } };
        }
      }
    ];

    const first = await runOmegaDurableTaskEpoch({ taskId: "task-a", epochId: "epoch-1", steps, journal, at: AT });
    const second = await runOmegaDurableTaskEpoch({ taskId: "task-a", epochId: "epoch-1", steps, journal, at: "2030-01-01T00:00:00.000Z" });

    expect(first.status).toBe("succeeded");
    expect(first.counts).toMatchObject({ total: 2, succeeded: 2, replayed: 0, journaled: 2 });
    expect(second.status).toBe("succeeded");
    expect(second.steps[1]?.replayed).toBe(true);
    expect(computeCalls).toBe(2);
    expect(activityCalls).toBe(1);
    expect(second.steps[1]?.result).toEqual({ providerValue: 5 });
  });

  it("replays a journaled epoch without handlers and preserves the epoch fingerprint", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: "task-replay",
      epochId: "epoch-1",
      journal,
      at: AT,
      steps: [{
        stepId: "external-call",
        stepKind: "activity",
        handler: () => ({ result: { ok: true } })
      }]
    });

    const replay = await replayOmegaDurableTaskEpoch({
      taskId: "task-replay",
      epochId: "epoch-1",
      journal,
      expectedStepIds: ["external-call"],
      at: "2030-01-01T00:00:00.000Z"
    });

    expect(replay.status).toBe("succeeded");
    expect(replay.steps).toHaveLength(1);
    expect(replay.steps[0]?.replayed).toBe(true);
    expect(replay.fingerprint).toBe(receipt.fingerprint);
  });

  it("plans durable-task schedules with deterministic due state and epoch identity", () => {
    const plan = planOmegaDurableTaskSchedule({
      scheduleId: "nightly-durable-task",
      taskId: "task-scheduled",
      cadence: "daily",
      lastRunAt: "2026-06-07T23:59:00.000Z",
      now: "2026-06-09T00:00:00.000Z",
      epochPrefix: "task-scheduled-epoch",
      expectedStepIds: ["fetch", "score", "promote"],
      metadata: { source: "unit-test" }
    });
    const same = planOmegaDurableTaskSchedule({
      scheduleId: "nightly-durable-task",
      taskId: "task-scheduled",
      cadence: "daily",
      lastRunAt: "2026-06-07T23:59:00.000Z",
      now: "2026-06-09T00:00:00.000Z",
      epochPrefix: "task-scheduled-epoch",
      expectedStepIds: ["fetch", "score", "promote"],
      metadata: { source: "unit-test" }
    });

    expect(plan).toMatchObject({
      protocol: "omega-durable-task-schedule/v0",
      scheduleId: "nightly-durable-task",
      taskId: "task-scheduled",
      cadence: "daily",
      due: true,
      dueReason: "interval_elapsed",
      nextEpochId: "task-scheduled-epoch-20260608T235900Z",
      expectedStepIds: ["fetch", "score", "promote"]
    });
    expect(plan.dueState).toMatchObject({
      due: true,
      reason: "interval_elapsed",
      intervalMs: 86_400_000,
      elapsedMs: 86_460_000,
      nextRunAt: "2026-06-08T23:59:00.000Z"
    });
    expect(plan.fingerprint).toBe(same.fingerprint);
    expect(plan.planId).toBe(same.planId);
    expect(isOmegaDurableTaskSchedulePlan(plan)).toBe(true);
    expect(parseOmegaDurableTaskSchedulePlan(omegaDurableTaskSchedulePlanToJson(plan))).toMatchObject({
      planId: plan.planId,
      fingerprint: plan.fingerprint
    });
  });

  it("keeps not-due, manual, and release schedules distinct while allowing forced runs", () => {
    const notDue = planOmegaDurableTaskSchedule({
      scheduleId: "hourly-durable-task",
      taskId: "task-hourly",
      cadence: "hourly",
      lastRunAt: "2026-06-09T00:30:00.000Z",
      now: "2026-06-09T01:00:00.000Z"
    });
    const manual = planOmegaDurableTaskSchedule({
      scheduleId: "manual-durable-task",
      taskId: "task-manual",
      cadence: "manual",
      now: "2026-06-09T01:00:00.000Z"
    });
    const release = planOmegaDurableTaskSchedule({
      scheduleId: "release-durable-task",
      taskId: "task-release",
      cadence: "release",
      now: "2026-06-09T01:00:00.000Z"
    });
    const forced = planOmegaDurableTaskSchedule({
      scheduleId: "manual-durable-task",
      taskId: "task-manual",
      cadence: "manual",
      force: true,
      now: "2026-06-09T01:00:00.000Z"
    });

    expect(notDue.dueState).toMatchObject({
      due: false,
      reason: "not_due",
      nextRunAt: "2026-06-09T01:30:00.000Z",
      intervalMs: 3_600_000
    });
    expect(manual.dueState).toMatchObject({ due: false, reason: "manual" });
    expect(release.dueState).toMatchObject({ due: false, reason: "release_event" });
    expect(forced.dueState).toMatchObject({ due: true, reason: "forced" });
  });

  it("fails closed for invalid durable-task schedule inputs", () => {
    expect(() => planOmegaDurableTaskSchedule({
      scheduleId: "bad-now",
      taskId: "task-bad-now",
      cadence: "daily",
      now: "not-a-date"
    })).toThrow("now must be a valid ISO timestamp");
    expect(() => planOmegaDurableTaskSchedule({
      scheduleId: "bad-last-run",
      taskId: "task-bad-last-run",
      cadence: "daily",
      now: AT,
      lastRunAt: "not-a-date"
    })).toThrow("lastRunAt must be a valid ISO timestamp");
    expect(() => planOmegaDurableTaskSchedule({
      scheduleId: "bad-interval",
      taskId: "task-bad-interval",
      cadence: "interval",
      now: AT
    })).toThrow("interval schedules require a positive intervalMs");
    expect(() => omegaDurableTaskScheduleDueState({
      scheduleId: "bad-interval-ms",
      taskId: "task-bad-interval-ms",
      cadence: "interval",
      intervalMs: 0
    }, AT)).toThrow("intervalMs must be a positive number");
    expect(() => parseOmegaDurableTaskSchedulePlan({ protocol: "wrong" })).toThrow("omega-durable-task-schedule/v0");
  });

  it("drains due durable-task schedules through an injected idempotent queue port", async () => {
    const queuedKeys = new Set<string>();
    const first = await runDueOmegaDurableTaskSchedules({
      now: "2026-06-09T00:00:00.000Z",
      schedules: [
        {
          scheduleId: "daily-due",
          taskId: "task-due",
          cadence: "daily",
          lastRunAt: "2026-06-07T23:59:00.000Z",
          expectedStepIds: ["fetch", "score"]
        },
        {
          scheduleId: "daily-not-due",
          taskId: "task-not-due",
          cadence: "daily",
          lastRunAt: "2026-06-08T23:59:00.000Z"
        }
      ],
      queue: {
        async queueDueTask(plan, context) {
          expect(context.scheduleRunKey).toBe(omegaDurableTaskScheduleRunKey(plan));
          const fresh = !queuedKeys.has(context.scheduleRunKey);
          queuedKeys.add(context.scheduleRunKey);
          return fresh;
        }
      }
    });
    const second = await runDueOmegaDurableTaskSchedules({
      now: "2026-06-09T00:00:00.000Z",
      schedules: [{
        scheduleId: "daily-due",
        taskId: "task-due",
        cadence: "daily",
        lastRunAt: "2026-06-07T23:59:00.000Z",
        expectedStepIds: ["fetch", "score"]
      }],
      queue: {
        async queueDueTask(_plan, context) {
          const fresh = !queuedKeys.has(context.scheduleRunKey);
          queuedKeys.add(context.scheduleRunKey);
          return fresh;
        }
      }
    });

    expect(first.counts).toMatchObject({ schedules: 2, due: 1, skipped: 1, queued: 1, alreadyQueued: 0 });
    expect(first.records[0]).toMatchObject({
      scheduleId: "daily-due",
      taskId: "task-due",
      due: true,
      queued: true,
      nextEpochId: "task-due-20260608T235900Z"
    });
    expect(first.records[1]).toMatchObject({
      scheduleId: "daily-not-due",
      due: false,
      dueReason: "not_due",
      queued: false
    });
    expect(second.counts).toMatchObject({ schedules: 1, due: 1, skipped: 0, queued: 0, alreadyQueued: 1 });
    expect(parseOmegaDurableTaskDueRunReceipt(omegaDurableTaskDueRunReceiptToJson(first))).toMatchObject({
      receiptId: first.receiptId,
      fingerprint: first.fingerprint
    });
  });

  it("records failed steps and stops the epoch before later steps run", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let skipped = false;
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: "task-failure",
      epochId: "epoch-1",
      journal,
      at: AT,
      steps: [
        {
          stepId: "boom",
          stepKind: "activity",
          handler: () => {
            throw new Error("provider unavailable");
          }
        },
        {
          stepId: "must-not-run",
          stepKind: "activity",
          handler: () => {
            skipped = true;
            return { result: "bad" };
          }
        }
      ]
    });

    expect(receipt.status).toBe("failed");
    expect(receipt.counts).toMatchObject({ total: 1, failed: 1 });
    expect(receipt.steps[0]?.error).toBe("provider unavailable");
    expect(skipped).toBe(false);
    await expect(journal.get(receipt.steps[0]!.idempotencyKey)).resolves.toMatchObject({ status: "failed" });
  });

  it("plans recovery at the first missing expected step and keeps the fingerprint stable for identical inputs", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await journal.save({
      taskId: "task-recovery-prefix",
      epochId: "epoch-1",
      stepId: "fetch",
      idempotencyKey: "recovery-fetch",
      stepKind: "activity",
      status: "succeeded",
      result: { ok: true },
      metadata: { sequence: 1 },
      createdAt: AT,
      updatedAt: AT
    });

    const first = await planOmegaDurableTaskRecovery({
      taskId: "task-recovery-prefix",
      epochId: "epoch-1",
      journal,
      expectedStepIds: ["fetch", "verify", "submit"],
      at: "2026-06-09T00:00:10.000Z"
    });
    const second = await planOmegaDurableTaskRecovery({
      taskId: "task-recovery-prefix",
      epochId: "epoch-1",
      journal,
      expectedStepIds: ["fetch", "verify", "submit"],
      at: "2026-06-09T00:00:10.000Z"
    });

    expect(first.decision).toBe("resume");
    expect(first.recoveryStatus).toBe("ready");
    expect(first.nextStepId).toBe("verify");
    expect(first.resumeFromSequence).toBe(2);
    expect(first.completedStepIds).toEqual(["fetch"]);
    expect(first.pendingStepIds).toEqual(["verify", "submit"]);
    expect(first.replayableStepIds).toEqual(["fetch"]);
    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it("applies durable-task recovery actions idempotently", async () => {
    const plan = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-recovery-execute",
      epochId: "epoch-1",
      expectedStepIds: ["fetch", "verify"],
      at: "2026-06-09T00:00:10.000Z",
      records: [{
        protocol: "omega-durable-task-journal-record/v0",
        taskId: "task-recovery-execute",
        epochId: "epoch-1",
        stepId: "fetch",
        idempotencyKey: "execute-fetch",
        stepKind: "activity",
        status: "succeeded",
        result: { ok: true },
        recordId: "dtjr-execute-fetch",
        identityFingerprint: "identity-execute-fetch",
        fingerprint: "fingerprint-execute-fetch",
        metadata: { sequence: 1 },
        createdAt: AT,
        updatedAt: AT
      }]
    });
    const actions = new InMemoryOmegaDurableTaskRecoveryActionStore();

    const first = await applyOmegaDurableTaskRecoveryPlan({ plan, actions });
    const second = await applyOmegaDurableTaskRecoveryPlan({ plan, actions });
    const stored = await actions.listActions();

    expect(first.action).toBe("queue_epoch");
    expect(first.decision).toBe("resume");
    expect(first.applied).toBe(true);
    expect(first.counts).toMatchObject({ queuedEpochs: 1, actionsApplied: 1, alreadyApplied: 0 });
    expect(second.applied).toBe(false);
    expect(second.counts).toMatchObject({ queuedEpochs: 1, actionsApplied: 0, alreadyApplied: 1 });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      taskId: "task-recovery-execute",
      epochId: "epoch-1",
      action: "queue_epoch",
      nextStepId: "verify",
      resumeFromSequence: 2,
      pendingStepIds: ["verify"]
    });
    expect(omegaDurableTaskRecoveryActionKey(stored[0]!)).toBe(`${plan.planId}::task-recovery-execute::epoch-1::queue_epoch`);
    expect(isOmegaDurableTaskRecoveryExecution(first)).toBe(true);
    expect(parseOmegaDurableTaskRecoveryExecution(first)).toBe(first);
    expect(() => parseOmegaDurableTaskRecoveryExecution({ protocol: "nope" })).toThrow();
  });

  it("maps compensation, review, and terminal recovery plans to explicit actions", async () => {
    const actions = new InMemoryOmegaDurableTaskRecoveryActionStore();
    const compensation = await applyOmegaDurableTaskRecoveryPlan({
      actions,
      plan: createOmegaDurableTaskRecoveryPlan({
        taskId: "task-recovery-action-compensate",
        epochId: "epoch-1",
        expectedStepIds: ["write", "submit"],
        at: "2026-06-09T00:00:10.000Z",
        records: [
          {
            protocol: "omega-durable-task-journal-record/v0",
            taskId: "task-recovery-action-compensate",
            epochId: "epoch-1",
            stepId: "write",
            idempotencyKey: "action-write",
            stepKind: "memory_write",
            status: "succeeded",
            rollbackRefs: { rollbackBundleId: "bundle", rollbackSnapshotId: "snapshot" },
            recordId: "dtjr-action-write",
            identityFingerprint: "identity-action-write",
            fingerprint: "fingerprint-action-write",
            metadata: { sequence: 1 },
            createdAt: AT,
            updatedAt: AT
          },
          {
            protocol: "omega-durable-task-journal-record/v0",
            taskId: "task-recovery-action-compensate",
            epochId: "epoch-1",
            stepId: "submit",
            idempotencyKey: "action-submit",
            stepKind: "activity",
            status: "failed",
            error: "failed",
            recordId: "dtjr-action-submit",
            identityFingerprint: "identity-action-submit",
            fingerprint: "fingerprint-action-submit",
            metadata: { sequence: 2 },
            createdAt: AT,
            updatedAt: AT
          }
        ]
      })
    });
    const review = await applyOmegaDurableTaskRecoveryPlan({
      actions,
      plan: createOmegaDurableTaskRecoveryPlan({
        taskId: "task-recovery-action-review",
        epochId: "epoch-1",
        expectedStepIds: ["call-provider"],
        at: "2026-06-09T00:10:00.000Z",
        staleAfterMs: 1_000,
        records: [{
          protocol: "omega-durable-task-journal-record/v0",
          taskId: "task-recovery-action-review",
          epochId: "epoch-1",
          stepId: "call-provider",
          idempotencyKey: "action-provider",
          stepKind: "activity",
          status: "started",
          recordId: "dtjr-action-provider",
          identityFingerprint: "identity-action-provider",
          fingerprint: "fingerprint-action-provider",
          metadata: { sequence: 1 },
          createdAt: AT,
          updatedAt: AT
        }]
      })
    });
    const terminal = await applyOmegaDurableTaskRecoveryPlan({
      actions,
      plan: createOmegaDurableTaskRecoveryPlan({
        taskId: "task-recovery-action-terminal",
        epochId: "epoch-1",
        expectedStepIds: ["done"],
        at: "2026-06-09T00:00:10.000Z",
        records: [{
          protocol: "omega-durable-task-journal-record/v0",
          taskId: "task-recovery-action-terminal",
          epochId: "epoch-1",
          stepId: "done",
          idempotencyKey: "action-done",
          stepKind: "compute",
          status: "succeeded",
          recordId: "dtjr-action-done",
          identityFingerprint: "identity-action-done",
          fingerprint: "fingerprint-action-done",
          metadata: { sequence: 1 },
          createdAt: AT,
          updatedAt: AT
        }]
      })
    });

    expect(compensation.action).toBe("request_compensation");
    expect(compensation.counts).toMatchObject({ compensationRequests: 1 });
    expect(review.action).toBe("request_review");
    expect(review.counts).toMatchObject({ reviewRequests: 1 });
    expect(terminal.action).toBe("mark_terminal");
    expect(terminal.counts).toMatchObject({ terminalMarks: 1 });
    await expect(actions.listActions()).resolves.toHaveLength(3);
  });

  it("plans failed rollback-backed epochs for compensation", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await journal.save({
      taskId: "task-recovery-compensate",
      epochId: "epoch-1",
      stepId: "write-memory",
      idempotencyKey: "recovery-write-memory",
      stepKind: "memory_write",
      status: "succeeded",
      result: { memoryRecordId: "mem-a" },
      rollbackRefs: { rollbackBundleId: "bundle-a", rollbackSnapshotId: "snapshot-a", memoryRecordIds: ["mem-a"] },
      metadata: { sequence: 1, tenancy: { agentId: "agent-a" } }, // no record in it: the epoch's tenancy names its tenant
      createdAt: AT,
      updatedAt: AT
    });
    await journal.save({
      taskId: "task-recovery-compensate",
      epochId: "epoch-1",
      stepId: "submit",
      idempotencyKey: "recovery-submit",
      stepKind: "activity",
      status: "failed",
      error: "provider failed",
      metadata: { sequence: 2 },
      createdAt: AT,
      updatedAt: AT
    });

    const plan = await planOmegaDurableTaskRecovery({
      taskId: "task-recovery-compensate",
      epochId: "epoch-1",
      journal,
      expectedStepIds: ["write-memory", "submit"],
      at: "2026-06-09T00:00:10.000Z"
    });

    expect(plan.decision).toBe("needs_compensation");
    expect(plan.recoveryStatus).toBe("degraded");
    expect(plan.failedStepIds).toEqual(["submit"]);
    expect(plan.rollbackStepIds).toEqual(["write-memory"]);
    expect(plan.replayableStepIds).toEqual(["write-memory"]);
  });

  it("restarts stale compute steps but blocks stale side-effect steps for review", () => {
    const compute = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-recovery-stale-compute",
      epochId: "epoch-1",
      expectedStepIds: ["derive"],
      at: "2026-06-09T00:10:00.000Z",
      staleAfterMs: 1_000,
      records: [{
        protocol: "omega-durable-task-journal-record/v0",
        taskId: "task-recovery-stale-compute",
        epochId: "epoch-1",
        stepId: "derive",
        idempotencyKey: "recovery-derive",
        stepKind: "compute",
        status: "started",
        recordId: "dtjr-recovery-derive",
        identityFingerprint: "identity-compute",
        fingerprint: "fingerprint-compute",
        metadata: { sequence: 1 },
        createdAt: AT,
        updatedAt: AT
      }]
    });
    const activity = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-recovery-stale-activity",
      epochId: "epoch-1",
      expectedStepIds: ["external-call"],
      at: "2026-06-09T00:10:00.000Z",
      staleAfterMs: 1_000,
      records: [{
        protocol: "omega-durable-task-journal-record/v0",
        taskId: "task-recovery-stale-activity",
        epochId: "epoch-1",
        stepId: "external-call",
        idempotencyKey: "recovery-external-call",
        stepKind: "activity",
        status: "started",
        recordId: "dtjr-recovery-external-call",
        identityFingerprint: "identity-activity",
        fingerprint: "fingerprint-activity",
        metadata: { sequence: 1 },
        createdAt: AT,
        updatedAt: AT
      }]
    });

    expect(compute.decision).toBe("restart");
    expect(compute.nextStepId).toBe("derive");
    expect(compute.recoveryStatus).toBe("degraded");
    expect(activity.decision).toBe("needs_review");
    expect(activity.recoveryStatus).toBe("blocked");
    expect(activity.unsafeStartedStepIds).toEqual(["external-call"]);
  });

  it("applies memory_write through a write_back lease, replays it exactly once, and compensates from the rollback bundle", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const block = await memory.createBlock({
      label: "agent scratch",
      content: "",
      scope: "agent",
      agentIds: ["agent-a"]
    });
    const lease: ContextLease = {
      id: "lease-write",
      issuer: { id: "lead" },
      holder: { id: "agent-a", agentId: "agent-a" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["write_back"],
      createdAt: AT
    };
    const steps = [createOmegaDurableTaskMemoryWriteStep({
      stepId: "remember-provider-fix",
      memory,
      rollbackStore,
      lease,
      actorAgentId: "agent-a",
      record: {
        scope: "agent",
        agentId: "agent-a",
        kind: "semantic",
        content: "Provider retries should verify exact deliverable files before resubmission.",
        tags: ["terminal-bench", "retry"],
        importance: 0.9
      }
    })];

    const first = await runOmegaDurableTaskEpoch({ taskId: "task-memory", epochId: "epoch-1", journal, steps, at: AT });
    const second = await runOmegaDurableTaskEpoch({ taskId: "task-memory", epochId: "epoch-1", journal, steps, at: "2030-01-01T00:00:00.000Z" });
    const recordsAfterReplay = await memory.list("agent");

    expect(first.status).toBe("succeeded");
    expect(first.steps[0]?.stepKind).toBe("memory_write");
    expect(first.steps[0]?.rollbackRefs?.rollbackBundleId).toBeDefined();
    expect(second.steps[0]?.replayed).toBe(true);
    expect(recordsAfterReplay).toHaveLength(1);
    expect(recordsAfterReplay[0]?.metadata?.omegaDurableTask).toMatchObject({
      taskId: "task-memory",
      epochId: "epoch-1",
      stepId: "remember-provider-fix",
      leaseId: "lease-write"
    });

    const compensation = await compensateOmegaDurableTaskEpoch({
      taskId: "task-memory",
      epochId: "epoch-1",
      journal,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({
        memory,
        rollbackStore,
        actorAgentId: "agent-a"
      })
    });

    expect(compensation.compensated).toBe(1);
    expect(compensation.steps[0]?.compensationResult).toMatchObject({
      protocol: "omega-durable-task-memory-rollback/v0",
      status: "applied"
    });
    await expect(memory.list("agent")).resolves.toHaveLength(0);
    await expect(journal.list({ taskId: "task-memory", epochId: "epoch-1", status: "compensated" })).resolves.toHaveLength(1);
  });

  it("routes memory_write through a consolidation receipt, replays it exactly once, and compensates from the receipt rollback bundle", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const receiptStore = new InMemoryMemoryConsolidationReceiptStore();
    const block = await memory.createBlock({
      label: "agent scratch",
      content: "",
      scope: "agent",
      agentIds: ["agent-a"]
    });
    const lease: ContextLease = {
      id: "lease-consolidated-write",
      issuer: { id: "lead" },
      holder: { id: "agent-a", agentId: "agent-a" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["write_back"],
      createdAt: AT
    };
    const steps = [createOmegaDurableTaskMemoryWriteStep({
      stepId: "remember-consolidation-path",
      memory,
      rollbackStore,
      lease,
      actorAgentId: "agent-a",
      consolidation: {
        receiptStore,
        reviewerId: "lead",
        reviewEvidenceRefs: ["lease-review:lead-approved"]
      },
      record: {
        scope: "agent",
        agentId: "agent-a",
        kind: "semantic",
        content: "Durable memory writes should use consolidation receipts before mutation.",
        tags: ["memory", "governance"],
        importance: 0.95
      }
    })];

    const first = await runOmegaDurableTaskEpoch({ taskId: "task-memory-consolidated", epochId: "epoch-1", journal, steps, at: AT });
    const second = await runOmegaDurableTaskEpoch({
      taskId: "task-memory-consolidated",
      epochId: "epoch-1",
      journal,
      steps,
      at: "2030-01-01T00:00:00.000Z"
    });
    const recordsAfterReplay = await memory.list("agent");
    const stepResult = first.steps[0]?.result as JsonObject;
    const memoryConsolidation = recordsAfterReplay[0]?.metadata?.memoryConsolidation as JsonObject | undefined;

    expect(first.status).toBe("succeeded");
    expect(stepResult).toMatchObject({
      status: "succeeded",
      consolidation: {
        receipt: {
          status: "ready",
          applyDecision: "apply"
        },
        rehearsal: {
          status: "ready",
          applyDecision: "apply"
        },
        applyResult: {
          status: "applied",
          applied: true
        }
      }
    });
    expect(second.steps[0]?.replayed).toBe(true);
    expect(recordsAfterReplay).toHaveLength(1);
    expect(recordsAfterReplay[0]?.id).toMatch(/^mem_durable_/);
    expect(recordsAfterReplay[0]?.metadata?.omegaDurableTask).toMatchObject({
      taskId: "task-memory-consolidated",
      epochId: "epoch-1",
      stepId: "remember-consolidation-path",
      writeMode: "memory_consolidation_receipt"
    });
    expect(memoryConsolidation).toMatchObject({
      mutationKind: "add_record",
      currentKind: "semantic"
    });
    await expect(receiptStore.list()).resolves.toHaveLength(1);

    const compensation = await compensateOmegaDurableTaskEpoch({
      taskId: "task-memory-consolidated",
      epochId: "epoch-1",
      journal,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({
        memory,
        rollbackStore,
        actorAgentId: "agent-a"
      })
    });

    expect(compensation.compensated).toBe(1);
    await expect(memory.list("agent")).resolves.toHaveLength(0);
  });

  it("fails consolidation-backed memory_write closed when receipt evidence gates are not satisfied", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
    const block = await memory.createBlock({
      label: "agent scratch",
      content: "",
      scope: "agent",
      agentIds: ["agent-a"]
    });
    const lease: ContextLease = {
      id: "lease-consolidation-gated-write",
      issuer: { id: "lead" },
      holder: { id: "agent-a", agentId: "agent-a" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["write_back"],
      createdAt: AT
    };

    const receipt = await runOmegaDurableTaskEpoch({
      taskId: "task-memory-consolidated-fail",
      epochId: "epoch-1",
      journal,
      at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({
        stepId: "missing-eval-evidence",
        memory,
        rollbackStore,
        lease,
        actorAgentId: "agent-a",
        consolidation: {
          reviewerId: "lead",
          requireEvalEvidence: true
        },
        record: {
          scope: "agent",
          agentId: "agent-a",
          kind: "semantic",
          content: "This write should remain blocked until eval evidence is present.",
          tags: ["memory", "governance"],
          importance: 0.9
        }
      })]
    });
    const stepResult = receipt.steps[0]?.result as JsonObject;

    expect(receipt.status).toBe("failed");
    expect(receipt.steps[0]?.error).toContain("consolidation apply did not persist");
    expect(stepResult).toMatchObject({
      status: "failed",
      consolidation: {
        receipt: {
          status: "held",
          applyDecision: "hold"
        },
        applyResult: {
          status: "blocked",
          applied: false
        }
      }
    });
    await expect(memory.list("agent")).resolves.toHaveLength(0);
    await expect(journal.list({ taskId: "task-memory-consolidated-fail", epochId: "epoch-1", status: "failed" })).resolves.toHaveLength(1);
  });

  it("fails memory_write closed when the lease lacks write_back permission", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const block = await memory.createBlock({
      label: "read-only-context",
      content: "",
      scope: "agent",
      agentIds: ["agent-a"]
    });
    const lease: ContextLease = {
      id: "lease-read",
      issuer: { id: "lead" },
      holder: { id: "agent-a", agentId: "agent-a" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["read"],
      createdAt: AT
    };

    const receipt = await runOmegaDurableTaskEpoch({
      taskId: "task-memory-fail",
      epochId: "epoch-1",
      journal,
      at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({
        stepId: "unauthorized-write",
        memory,
        lease,
        actorAgentId: "agent-a",
        record: {
          scope: "agent",
          agentId: "agent-a",
          kind: "semantic",
          content: "This write should not persist.",
          tags: [],
          importance: 0.5
        }
      })]
    });

    expect(receipt.status).toBe("failed");
    expect(receipt.steps[0]?.error).toContain("Shared-memory lease failed");
    await expect(memory.list("agent")).resolves.toHaveLength(0);
    await expect(journal.list({ taskId: "task-memory-fail", epochId: "epoch-1", status: "failed" })).resolves.toHaveLength(1);
  });

  it("keeps memory_write compensation retryable when the rollback bundle is unavailable", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const memory = new InMemoryMemoryStore();
    const block = await memory.createBlock({
      label: "agent scratch",
      content: "",
      scope: "agent",
      agentIds: ["agent-a"]
    });
    const lease: ContextLease = {
      id: "lease-write-missing-bundle",
      issuer: { id: "lead" },
      holder: { id: "agent-a", agentId: "agent-a" },
      refs: [{ kind: "memory", id: block.id }],
      permissions: ["write_back"],
      createdAt: AT
    };
    await runOmegaDurableTaskEpoch({
      taskId: "task-memory-missing-rollback",
      epochId: "epoch-1",
      journal,
      at: AT,
      steps: [createOmegaDurableTaskMemoryWriteStep({
        stepId: "remember-without-store",
        memory,
        lease,
        actorAgentId: "agent-a",
        record: {
          scope: "agent",
          agentId: "agent-a",
          kind: "semantic",
          content: "This write should remain retryable if rollback evidence is missing.",
          tags: [],
          importance: 0.6
        }
      })]
    });

    await expect(compensateOmegaDurableTaskEpoch({
      taskId: "task-memory-missing-rollback",
      epochId: "epoch-1",
      journal,
      compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory, actorAgentId: "agent-a" })
    })).rejects.toThrow("was not available");
    await expect(memory.list("agent")).resolves.toHaveLength(1);
    await expect(journal.list({ taskId: "task-memory-missing-rollback", epochId: "epoch-1", status: "succeeded" })).resolves.toHaveLength(1);
    await expect(journal.list({ taskId: "task-memory-missing-rollback", epochId: "epoch-1", status: "compensated" })).resolves.toHaveLength(0);
  });

  it("compensates rollback-backed steps in reverse order and is idempotent", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runOmegaDurableTaskEpoch({
      taskId: "task-compensate",
      epochId: "epoch-1",
      journal,
      at: AT,
      tenancy: { agentId: "agent-a" }, // its memory_write handlers journal no record, so the epoch names its tenant
      steps: [
        {
          stepId: "write-a",
          stepKind: "memory_write",
          handler: () => ({
            result: { memoryRecordId: "mem-a" },
            rollbackRefs: { rollbackBundleId: "bundle-a", rollbackSnapshotId: "snapshot-a", memoryRecordIds: ["mem-a"] }
          })
        },
        {
          stepId: "write-b",
          stepKind: "memory_write",
          handler: () => ({
            result: { memoryRecordId: "mem-b" },
            rollbackRefs: { rollbackBundleId: "bundle-b", rollbackSnapshotId: "snapshot-b", memoryRecordIds: ["mem-b"] }
          })
        }
      ]
    });
    const compensatedIds: string[] = [];

    const first = await compensateOmegaDurableTaskEpoch({
      taskId: "task-compensate",
      epochId: "epoch-1",
      journal,
      at: "2026-06-09T00:00:02.000Z",
      compensate: (record) => {
        compensatedIds.push(record.stepId);
        return { rolledBack: record.rollbackRefs.rollbackBundleId };
      }
    });
    const second = await compensateOmegaDurableTaskEpoch({
      taskId: "task-compensate",
      epochId: "epoch-1",
      journal,
      compensate: () => {
        throw new Error("should not run twice");
      }
    });

    expect(compensatedIds).toEqual(["write-b", "write-a"]);
    expect(first.compensated).toBe(2);
    expect(first.steps.map((step) => step.compensationResult)).toEqual([
      { rolledBack: "bundle-b" },
      { rolledBack: "bundle-a" }
    ]);
    expect(second.compensated).toBe(0);
    await expect(journal.list({ taskId: "task-compensate", epochId: "epoch-1", status: "compensated" })).resolves.toHaveLength(2);
  });
});

describe("Omega durable task: re-plan, re-run, clock and replay contracts", () => {
  const startedRecord = (taskId: string, stepId: string, updatedAt: string): OmegaDurableTaskJournalRecord => ({
    protocol: "omega-durable-task-journal-record/v0",
    taskId,
    epochId: "epoch-1",
    stepId,
    idempotencyKey: `${taskId}-${stepId}`,
    stepKind: "activity",
    status: "started",
    recordId: `dtjr-${taskId}-${stepId}`,
    identityFingerprint: `identity-${stepId}`,
    fingerprint: `fingerprint-${stepId}`,
    metadata: { sequence: 1 },
    createdAt: updatedAt,
    updatedAt
  });

  it("derives the default recovery planId from the journal, not the planning clock, so re-planning submits one recovery run", async () => {
    const records = [startedRecord("task-replan", "ship", AT)];
    const first = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-replan",
      epochId: "epoch-1",
      records,
      staleAfterMs: 0,
      at: "2026-06-09T00:00:05.000Z"
    });
    const second = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-replan",
      epochId: "epoch-1",
      records,
      staleAfterMs: 0,
      at: "2026-06-09T00:00:15.000Z"
    });

    // The planning clock moved (idleMs differs) but the journal did not.
    expect(first.steps[0]?.idleMs).toBe(5_000);
    expect(second.steps[0]?.idleMs).toBe(15_000);
    expect(second.decision).toBe(first.decision);
    expect(second.planId).toBe(first.planId);

    const store = new InMemoryDurableRunStore();
    const scheduler = new DurableRunRecoveryActionScheduler({
      controller: new DurableRunController({
        store,
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) })
      }),
      resolveRun: (action) => ({
        agent: { id: "ops", name: "Ops", instructions: "Review the stuck step.", model: "echo" },
        input: { input: `review ${action.taskId}/${action.epochId}` }
      })
    });
    const e1 = await applyOmegaDurableTaskRecoveryPlan({ plan: first, actions: scheduler });
    const e2 = await applyOmegaDurableTaskRecoveryPlan({ plan: second, actions: scheduler });

    expect([e1.applied, e2.applied]).toEqual([true, false]);
    expect(e2.actionKey).toBe(e1.actionKey);
    await expect(store.list()).resolves.toHaveLength(1);

    // An explicit planId still wins over the derived one.
    const pinned = createOmegaDurableTaskRecoveryPlan({ taskId: "task-replan", epochId: "epoch-1", records, planId: "pinned-plan" });
    expect(pinned.planId).toBe("pinned-plan");
  });

  it("rejects a non-deterministic compute re-run with the journal's own result conflict, not 'cannot replace succeeded with failed'", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let counter = 0;
    const steps: readonly OmegaDurableTaskStepDefinition[] = [{
      stepId: "count",
      stepKind: "compute",
      handler: () => ({ result: { counter: (counter += 1) } })
    }];
    await runOmegaDurableTaskEpoch({ taskId: "task-nondeterministic", epochId: "epoch-1", steps, journal, at: AT });

    const error = await runOmegaDurableTaskEpoch({ taskId: "task-nondeterministic", epochId: "epoch-1", steps, journal, at: AT })
      .then(() => undefined, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/journal transition conflict for dtsk-[0-9a-f]+: cannot replace succeeded with succeeded/);
    expect((error as Error).message).not.toMatch(/succeeded with failed/);
    const key = omegaDurableTaskStepIdempotencyKey({ taskId: "task-nondeterministic", epochId: "epoch-1", stepId: "count" });
    await expect(journal.get(key)).resolves.toMatchObject({ status: "succeeded", result: { counter: 1 } });
  });

  it("surfaces a re-run handler's own error when the step already succeeded in the journal", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let calls = 0;
    const steps: readonly OmegaDurableTaskStepDefinition[] = [{
      stepId: "derive",
      stepKind: "compute",
      handler: () => {
        calls += 1;
        if (calls > 1) throw new Error("upstream config missing on re-run");
        return { result: { ok: true } };
      }
    }];
    await runOmegaDurableTaskEpoch({ taskId: "task-rerun-throws", epochId: "epoch-1", steps, journal, at: AT });

    await expect(runOmegaDurableTaskEpoch({ taskId: "task-rerun-throws", epochId: "epoch-1", steps, journal, at: AT }))
      .rejects.toThrow("upstream config missing on re-run");
  });

  it("stamps each journal save with its own time when no `at` is given, so a fresh step is not reported stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(AT));
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      let midEpochPlan: OmegaDurableTaskRecoveryPlan | undefined;
      const receipt = await runOmegaDurableTaskEpoch({
        taskId: "task-clock",
        epochId: "epoch-1",
        journal,
        steps: [
          {
            stepId: "slow",
            stepKind: "activity",
            handler: () => {
              vi.setSystemTime(new Date(Date.now() + 1_100)); // a 1.1 s step
              return { result: 1 };
            }
          },
          {
            stepId: "fresh",
            stepKind: "activity",
            handler: async () => {
              // Plan while "fresh" is in flight: its journal record is `started`.
              midEpochPlan = await planOmegaDurableTaskRecovery({ taskId: "task-clock", epochId: "epoch-1", journal, staleAfterMs: 1_000 });
              return { result: 2 };
            }
          }
        ]
      });

      expect(receipt.status).toBe("succeeded");
      const records = await journal.list({ taskId: "task-clock", epochId: "epoch-1" });
      const slow = records.find((record) => record.stepId === "slow")!;
      const fresh = records.find((record) => record.stepId === "fresh")!;
      expect(Date.parse(fresh.createdAt)).toBeGreaterThan(Date.parse(slow.createdAt));
      expect(midEpochPlan?.steps.find((step) => step.stepId === "fresh")).toMatchObject({ status: "started", idleMs: 0, stale: false });
      expect(midEpochPlan?.decision).toBe("resume");

      // A caller-supplied `at` still stamps every record with that one time (deterministic tests).
      const pinnedJournal = new InMemoryOmegaDurableTaskJournalStore();
      await runOmegaDurableTaskEpoch({
        taskId: "task-clock-pinned",
        epochId: "epoch-1",
        journal: pinnedJournal,
        at: AT,
        steps: [
          { stepId: "slow", stepKind: "activity", handler: () => { vi.setSystemTime(new Date(Date.now() + 1_100)); return { result: 1 }; } },
          { stepId: "fresh", stepKind: "activity", handler: () => ({ result: 2 }) }
        ]
      });
      const pinned = await pinnedJournal.list({ taskId: "task-clock-pinned", epochId: "epoch-1" });
      expect(pinned.map((record) => [record.createdAt, record.updatedAt])).toEqual([[AT, AT], [AT, AT]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays an epoch that crashed mid-step as failed, even without expectedStepIds", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const base = { taskId: "task-crashed", epochId: "epoch-1", stepKind: "activity" as const, createdAt: AT, updatedAt: AT };
    await journal.save({ ...base, stepId: "a", idempotencyKey: "crashed-a", status: "started", metadata: { sequence: 1 } });
    await journal.save({ ...base, stepId: "a", idempotencyKey: "crashed-a", status: "succeeded", result: { ok: true }, metadata: { sequence: 1 } });
    await journal.save({ ...base, stepId: "b", idempotencyKey: "crashed-b", status: "started", metadata: { sequence: 2 } });

    const replay = await replayOmegaDurableTaskEpoch({ taskId: "task-crashed", epochId: "epoch-1", journal, at: AT });

    expect(replay.status).toBe("failed");
    expect(replay.steps.map((step) => [step.stepId, step.status])).toEqual([["a", "succeeded"], ["b", "failed"]]);
    expect(replay.steps[1]).toMatchObject({
      sequence: 2,
      replayed: true,
      error: "Step b started but has no terminal journal record (interrupted)."
    });
    expect(replay.steps[1]?.journalRecordId).toBeDefined();
    expect(replay.counts).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
  });
});
