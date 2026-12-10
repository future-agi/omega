import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DurableRunClaimError,
  DurableRunController,
  DurableRunDueTaskScheduler,
  DurableRunRecoveryActionScheduler,
  DurableRunWorker,
  EchoModelProvider,
  FileDurableRunStore,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY,
  OmegaRuntime,
  ProviderRegistry,
  applyOmegaDurableTaskRecoveryPlan,
  createOmegaDurableTaskRecoveryPlan,
  runDueOmegaDurableTaskSchedules,
  secretsCheck,
  summarizeDurableRun,
  type AgentSpec,
  type DurableRunRecord,
  type RunOutput
} from "./index.js";
import { readStoreJson } from "../../../scripts/lib/store-text.mjs";

const agent: AgentSpec = {
  id: "durable-agent",
  name: "Durable Agent",
  instructions: "Complete durable work.",
  model: "echo",
  memory: {
    enabled: true,
    scopes: ["session"],
    writeUserMessages: true,
    writeAssistantMessages: true
  }
};

const recoveryAgent: AgentSpec = {
  id: "durable-recovery-agent",
  name: "Durable Recovery Agent",
  instructions: "Recover durable task epochs.",
  model: "echo"
};

const AT = "2026-06-09T00:00:00.000Z";

function outputFor(record: { readonly id: string; readonly agent: AgentSpec; readonly sessionId: string }): RunOutput {
  return {
    id: `runtime-${record.id}`,
    agentId: record.agent.id,
    sessionId: record.sessionId,
    content: "completed remotely",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: `trace-${record.id}`
  };
}

/**
 * A runtime whose run() calls each block until released: lets a test act on the
 * durable record (cancel, recover) while a model call is still in flight.
 */
function gatedRuntime(): { runtime: OmegaRuntime; started(count: number): Promise<void>; release(call: number): void } {
  const gates: Array<() => void> = [];
  const runtime = {
    run: async (agentSpec: AgentSpec, input: { sessionId?: string }) => {
      const call = gates.length + 1;
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      return outputFor({ id: `gated-${call}`, agent: agentSpec, sessionId: input.sessionId ?? "s" });
    }
  } as unknown as OmegaRuntime;
  return {
    runtime,
    async started(count: number) {
      while (gates.length < count) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    },
    release: (call: number) => gates[call - 1]?.()
  };
}

function controller(trace = new InMemoryTraceSink()): DurableRunController {
  return new DurableRunController({
    trace,
    store: new InMemoryDurableRunStore(),
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      memory: new InMemoryMemoryStore()
    })
  });
}

describe("DurableRunController", () => {
  it("persists a durable run through queued, running, and succeeded states", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);

    const record = await runs.start(agent, { input: "ship it", sessionId: "session-a" });
    const summary = summarizeDurableRun(record);

    expect(record.status).toBe("succeeded");
    expect(record.output?.content).toBe("Echo: ship it");
    expect(record.runtimeRunId).toBe(record.output?.id);
    expect(summary.status).toBe("succeeded");
    expect(trace.events.map((event) => event.kind)).toContain("run.queued");
    expect(trace.events.map((event) => event.kind)).toContain("run.dispatching");
  });

  it("reports a guardrail block in the summary and the run.finished event", async () => {
    const trace = new InMemoryTraceSink();
    const runs = new DurableRunController({
      trace,
      store: new InMemoryDurableRunStore(),
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider()),
        memory: new InMemoryMemoryStore(),
        guardrailChecks: [{ id: "no-secrets", check: secretsCheck(), stages: ["input"] }]
      })
    });
    const guarded: AgentSpec = { ...agent, guardrails: [{ id: "no-secrets", description: "No credentials.", severity: "block" }] };
    const key = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";

    const record = await runs.start(guarded, { input: `my key ${key}`, sessionId: "session-g" });
    const summary = summarizeDurableRun(record);

    const outcome = { guardrailId: "no-secrets", stage: "input", severity: "block", action: "blocked" };
    expect(record.output?.content).toBe('The "no-secrets" guardrail blocked this request.');
    expect(summary.output).toMatchObject({ guardrails: [outcome] });
    expect(trace.events.find((event) => event.kind === "run.finished" && event.runId === record.id)?.data).toMatchObject({ guardrails: [outcome] });
    expect(JSON.stringify(summary)).not.toContain(key);
  });

  it("supports pause and resume without losing the submitted input", async () => {
    const trace = new InMemoryTraceSink();
    const runs = controller(trace);

    const submitted = await runs.submit(agent, { input: "resume me", sessionId: "session-b" }, { paused: true, reason: "Needs review" });
    expect(submitted.status).toBe("paused");

    const resumed = await runs.resume(submitted.id);

    expect(resumed.status).toBe("succeeded");
    expect(resumed.output?.content).toBe("Echo: resume me");
    expect(resumed.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["paused", "queued"]);
    expect(trace.events.map((event) => event.kind)).toContain("run.resumed");
  });

  it("cancels queued work before dispatch", async () => {
    const runs = controller();
    const queued = await runs.submit(agent, { input: "cancel me" });
    const cancelled = await runs.cancel(queued.id, "Superseded by a newer task");

    expect(cancelled.status).toBe("cancelled");
    await expect(runs.dispatch(queued.id)).rejects.toThrow("cancelled");
  });

  it("resolves dispatch() to the cancelled record when the run is cancelled while the runtime is still running", async () => {
    const gate = gatedRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: gate.runtime });
    const queued = await runs.submit(agent, { input: "cancel while running" });

    const dispatched = runs.dispatch(queued.id);
    await gate.started(1);
    const cancelled = await runs.cancel(queued.id, "Operator cancelled mid-run");
    gate.release(1);

    const record = await dispatched;
    expect(cancelled.status).toBe("cancelled");
    expect(record.status).toBe("cancelled");
    expect(record.output).toBeUndefined();
  });

  it("records a pause request and refuses waitForInput() on a running run instead of failing it (W-008)", async () => {
    const gate = gatedRuntime();
    const runs = new DurableRunController({ store: new InMemoryDurableRunStore(), runtime: gate.runtime });
    const queued = await runs.submit(agent, { input: "pause while running" });

    const dispatched = runs.dispatch(queued.id);
    await gate.started(1);
    // pause() leaves a running run running, with a request for its next journaled step; this runtime
    // call drives no epoch, so the request goes unused and the run still succeeds.
    const requested = await runs.pause(queued.id);
    expect(requested.status).toBe("running");
    expect(requested.metadata).toMatchObject({ pauseRequest: { reason: "Paused by operator.", runStartedAt: requested.startedAt } });
    const refusal = `Durable run ${queued.id} is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.`;
    await expect(runs.waitForInput(queued.id)).rejects.toThrow(refusal);
    gate.release(1);

    // Before, pause() resolved, the in-flight completion then threw "is paused and cannot be
    // completed", and the run ended failed with no way to resume it.
    const record = await dispatched;
    expect(record.status).toBe("succeeded");
    expect(record.output?.content).toBe("completed remotely");
    expect(record.checkpoints.map((checkpoint) => checkpoint.status)).toEqual([]);

    // A queued run can still be paused, and resumed.
    const second = await runs.submit(agent, { input: "pause while queued" });
    expect((await runs.pause(second.id)).status).toBe("paused");
    const resumed = runs.resume(second.id);
    await gate.started(2);
    gate.release(2);
    expect((await resumed).status).toBe("succeeded");
  });

  it("a superseded first worker's late result does not finish the run the second worker re-claimed", async () => {
    const gate = gatedRuntime();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({ store, runtime: gate.runtime });
    const queued = await runs.submit(agent, { input: "stolen run" });

    const first = runs.dispatch(queued.id, { workerId: "worker-a" });
    await gate.started(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = new DurableRunWorker({ controller: runs, workerId: "worker-b", recoverStaleAfterMs: 1 }).runOnce();
    await gate.started(2);
    gate.release(1);
    const firstRecord = await first;
    gate.release(2);
    const secondRecord = await second;

    const stored = await store.get(queued.id);
    // Worker A's claim was superseded by B's: A writes nothing and gets B's running record back.
    expect(firstRecord.status).toBe("running");
    expect(firstRecord.runtimeRunId).toBeUndefined();
    // B's own result is the one that stands.
    expect(secondRecord?.status).toBe("succeeded");
    expect(secondRecord?.runtimeRunId).toBe("runtime-gated-2");
    expect(stored?.status).toBe("succeeded");
    expect(stored?.runtimeRunId).toBe("runtime-gated-2");
  });

  it("claims and completes queued work without executing it in the controller", async () => {
    const runs = controller();
    const queued = await runs.submit(agent, { input: "remote work" });
    const claimed = await runs.claimNext({ workerId: "remote-worker" });
    const completed = await runs.complete(claimed!.id, outputFor(claimed!), {
      metadata: { completedByWorkerId: "remote-worker" }
    });

    expect(queued.status).toBe("queued");
    expect(claimed?.status).toBe("running");
    expect(claimed?.metadata?.assignedWorkerId).toBe("remote-worker");
    expect(completed.status).toBe("succeeded");
    expect(completed.output?.content).toBe("completed remotely");
    expect(completed.metadata?.completedByWorkerId).toBe("remote-worker");
  });

  it("lets only one in-memory worker claim a queued run under concurrent claimNext calls", async () => {
    const runs = controller();
    await runs.submit(agent, { input: "single winner" });

    const results = await Promise.allSettled([
      runs.claimNext({ workerId: "worker-a" }),
      runs.claimNext({ workerId: "worker-b" })
    ]);

    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    const values = results.map((result) => (result.status === "fulfilled" ? result.value : undefined));
    const claimed = values.filter((record) => record !== undefined);
    expect(claimed).toHaveLength(1);
    expect(values.filter((record) => record === undefined)).toHaveLength(1);
    expect(claimed[0]?.status).toBe("running");
  });

  it("stores durable run records on disk", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-"));
    const filePath = path.join(dir, "runs.json");
    try {
      const store = new FileDurableRunStore(filePath);
      const runs = new DurableRunController({
        store,
        runtime: new OmegaRuntime({
          providers: new ProviderRegistry().register(new EchoModelProvider())
        })
      });

      const record = await runs.start(agent, { input: "persist me" });
      const raw = await readStoreJson(filePath) as unknown;
      const reloaded = await new FileDurableRunStore(filePath).get(record.id);

      expect(Array.isArray(raw)).toBe(true);
      expect(reloaded?.status).toBe("succeeded");
      expect(reloaded?.output?.content).toBe("Echo: persist me");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes the durable run store owner-only (transcripts must not be world-readable)", async () => {
    if (process.platform === "win32") {
      return; // POSIX file modes are not meaningful on Windows.
    }
    const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-"));
    const filePath = path.join(dir, ".omega", "chat-sessions.json");
    try {
      const store = new FileDurableRunStore(filePath);
      const runs = new DurableRunController({
        store,
        runtime: new OmegaRuntime({
          providers: new ProviderRegistry().register(new EchoModelProvider())
        })
      });

      await runs.start(agent, { input: "secret transcript" });

      const fileMode = (await stat(filePath)).mode & 0o777;
      expect(fileMode).toBe(0o600);
      const dirMode = (await stat(path.dirname(filePath))).mode & 0o777;
      expect(dirMode).toBe(0o700);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reloads and locks file-backed claims so stale worker snapshots cannot both claim one run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-runs-"));
    const filePath = path.join(dir, "runs.json");
    try {
      const storeA = new FileDurableRunStore(filePath);
      const storeB = new FileDurableRunStore(filePath);
      const runsA = new DurableRunController({
        store: storeA,
        runtime: new OmegaRuntime({
          providers: new ProviderRegistry().register(new EchoModelProvider())
        })
      });
      const runsB = new DurableRunController({
        store: storeB,
        runtime: new OmegaRuntime({
          providers: new ProviderRegistry().register(new EchoModelProvider())
        })
      });
      const queued = await runsA.submit(agent, { input: "file claim race" });

      // Prime both store instances with the queued snapshot. The second claim must still reload
      // under the file lock and see that the first worker already moved the run to running.
      expect(await storeA.list("queued")).toHaveLength(1);
      expect(await storeB.list("queued")).toHaveLength(1);

      const results = await Promise.allSettled([
        runsA.claim(queued.id, { workerId: "worker-a" }),
        runsB.claim(queued.id, { workerId: "worker-b" })
      ]);
      const successes = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof runsA.claim>>> =>
        result.status === "fulfilled"
      );
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      const reloaded = await new FileDurableRunStore(filePath).get(queued.id);

      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.reason).toBeInstanceOf(DurableRunClaimError);
      expect(reloaded?.status).toBe("running");
      expect(reloaded?.metadata?.assignedWorkerId).toBe(successes[0]?.value.metadata?.assignedWorkerId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("lets a worker drain queued durable runs with assignment metadata", async () => {
    const trace = new InMemoryTraceSink();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({
      trace,
      store,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      })
    });
    await runs.submit(agent, { input: "first" });
    await runs.submit(agent, { input: "second" });

    const result = await new DurableRunWorker({
      controller: runs,
      workerId: "worker-a",
      maxRuns: 2,
      pollIntervalMs: 50
    }).run();
    const records = await store.list();

    expect(result.dispatched).toBe(2);
    expect(result.stoppedReason).toBe("max-runs");
    expect(records.map((record) => record.status)).toEqual(["succeeded", "succeeded"]);
    expect(records.every((record) => record.metadata?.assignedWorkerId === "worker-a")).toBe(true);
    expect(trace.events.filter((event) => event.kind === "run.dispatching").map((event) => event.data.workerId)).toEqual([
      "worker-a",
      "worker-a"
    ]);
  });

  it("recovers stale running records before worker dispatch", async () => {
    const trace = new InMemoryTraceSink();
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({
      trace,
      store,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      })
    });
    const submitted = await runs.submit(agent, { input: "recover stale" });
    await store.update(submitted.id, {
      status: "running",
      startedAt: "2000-01-01T00:00:00.000Z"
    });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.

    const record = await new DurableRunWorker({
      controller: runs,
      workerId: "recovery-worker",
      recoverStaleAfterMs: 1
    }).runOnce();

    expect(record?.status).toBe("succeeded");
    expect(record?.output?.content).toBe("Echo: recover stale");
    expect(record?.checkpoints.map((checkpoint) => checkpoint.reason)).toContain("Recovered stale running job for redispatch.");
    expect(record?.metadata?.recoveredByWorkerId).toBe("recovery-worker");
  });

  it("queues due durable-task schedules as idempotent durable runs", async () => {
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({
      store,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      })
    });
    const scheduler = new DurableRunDueTaskScheduler({
      controller: runs,
      resolveRun: (plan, context) => ({
        agent: recoveryAgent,
        input: {
          input: `run durable schedule ${plan.scheduleId}`,
          sessionId: `session-${plan.taskId}`,
          metadata: { resolverScheduleRunKey: context.scheduleRunKey }
        },
        metadata: { resolver: "due-task-test" }
      })
    });

    const first = await runDueOmegaDurableTaskSchedules({
      now: "2026-06-09T00:00:00.000Z",
      schedules: [
        {
          scheduleId: "daily-run-binding",
          taskId: "task-due-binding",
          cadence: "daily",
          lastRunAt: "2026-06-07T23:59:00.000Z",
          expectedStepIds: ["fetch", "score"]
        },
        {
          scheduleId: "daily-run-binding-not-due",
          taskId: "task-not-due-binding",
          cadence: "daily",
          lastRunAt: "2026-06-08T23:59:00.000Z"
        }
      ],
      queue: scheduler
    });
    const second = await runDueOmegaDurableTaskSchedules({
      now: "2026-06-09T00:00:00.000Z",
      schedules: [{
        scheduleId: "daily-run-binding",
        taskId: "task-due-binding",
        cadence: "daily",
        lastRunAt: "2026-06-07T23:59:00.000Z",
        expectedStepIds: ["fetch", "score"]
      }],
      queue: scheduler
    });
    const records = await store.list();

    expect(first.counts).toMatchObject({ schedules: 2, due: 1, skipped: 1, queued: 1, alreadyQueued: 0 });
    expect(second.counts).toMatchObject({ schedules: 1, due: 1, skipped: 0, queued: 0, alreadyQueued: 1 });
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe("queued");
    expect(records[0]?.metadata).toMatchObject({
      scheduleBindingProtocol: "omega-durable-task-schedule-run-binding/v0",
      durableTaskScheduleRunKey: first.records[0]?.scheduleRunKey,
      durableTaskScheduleId: "daily-run-binding",
      durableTaskScheduleDueReason: "interval_elapsed",
      durableTaskId: "task-due-binding",
      durableTaskEpochId: "task-due-binding-20260608T235900Z",
      durableTaskExpectedStepIds: ["fetch", "score"],
      resolver: "due-task-test"
    });
    expect(records[0]?.input.metadata?.durableTaskScheduleRunKey).toBe(first.records[0]?.scheduleRunKey);
    expect(records[0]?.input.metadata?.resolverScheduleRunKey).toBe(first.records[0]?.scheduleRunKey);
  });

  it("binds durable-task recovery queue actions to durable run submissions idempotently", async () => {
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({
      store,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      })
    });
    const plan = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-run-binding",
      epochId: "epoch-1",
      expectedStepIds: ["fetch", "submit"],
      records: [],
      at: AT,
      planId: "plan-run-binding"
    });
    const scheduler = new DurableRunRecoveryActionScheduler({
      controller: runs,
      resolveRun: (action, context) => ({
        agent: recoveryAgent,
        input: {
          input: `recover ${action.taskId}/${action.epochId}`,
          sessionId: `session-${action.epochId}`,
          metadata: { resolverActionKey: context.actionKey }
        },
        metadata: { resolver: "test" }
      })
    });

    const first = await applyOmegaDurableTaskRecoveryPlan({ plan, actions: scheduler, at: AT });
    const second = await applyOmegaDurableTaskRecoveryPlan({ plan, actions: scheduler, at: AT });
    const records = await store.list();

    expect(first.applied).toBe(true);
    expect(first.action).toBe("queue_epoch");
    expect(second.applied).toBe(false);
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe("queued");
    expect(records[0]?.metadata).toMatchObject({
      recoveryBindingProtocol: "omega-durable-task-recovery-run-binding/v0",
      durableTaskRecoveryActionKey: first.actionKey,
      durableTaskRecoveryAction: "queue_epoch",
      durableTaskRecoveryDecision: "start",
      durableTaskId: "task-run-binding",
      durableTaskEpochId: "epoch-1",
      durableTaskNextStepId: "fetch",
      durableTaskResumeFromSequence: 1,
      resolver: "test"
    });
    expect(records[0]?.input.metadata?.durableTaskRecoveryActionKey).toBe(first.actionKey);
    expect(records[0]?.input.metadata?.resolverActionKey).toBe(first.actionKey);
  });

  // -------------------------------------------------------------------------
  // Recovered-boundary hint tests. The boundary is forwarded as metadata for a
  // caller-built epoch runner; dispatch itself re-runs the agent from scratch.
  // -------------------------------------------------------------------------

  it("recovered boundary: stale run WITH durable-task journal metadata forwards the boundary as runtime metadata for a caller-built epoch runner (dispatch re-runs from scratch)", async () => {
    const store = new InMemoryDurableRunStore();
    const dispatchedInputs: Array<{ metadata?: Record<string, unknown> }> = [];
    // Spy runtime that captures the input metadata passed to runtime.run.
    const spyRuntime = {
      run: async (agentSpec: AgentSpec, input: { metadata?: Record<string, unknown> }) => {
        dispatchedInputs.push({ metadata: input.metadata });
        return outputFor({ id: "spy-run", agent: agentSpec, sessionId: input.sessionId ?? "s" });
      }
    } as unknown as OmegaRuntime;

    const runs = new DurableRunController({
      store,
      runtime: spyRuntime
    });

    // Submit a run and move it to running, simulating a prior dispatch that
    // completed 2 steps. The metadata carries the durable-task journal state
    // (as written by DurableRunRecoveryActionScheduler).
    const submitted = await runs.submit(agent, { input: "resume boundary test" });
    await store.update(submitted.id, {
      status: "running",
      startedAt: "2000-01-01T00:00:00.000Z",
      metadata: {
        // These are the keys written by durableRunRecoveryActionMetadata:
        durableTaskResumeFromSequence: 3,
        durableTaskNextStepId: "step-c"
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.

    // Run the worker; recoverStaleRun will pick up the stale running record.
    const record = await new DurableRunWorker({
      controller: runs,
      workerId: "boundary-worker",
      recoverStaleAfterMs: 1
    }).runOnce();

    expect(record?.status).toBe("succeeded");
    // The dispatched input metadata carries the recoveredBoundary hint; the runtime ran once, from the start.
    expect(dispatchedInputs).toHaveLength(1);
    const injected = dispatchedInputs[0]?.metadata?.[OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY] as Record<string, unknown> | undefined;
    expect(injected).toBeDefined();
    expect(injected?.["resumeFromSequence"]).toBe(3);
    expect(injected?.["nextStepId"]).toBe("step-c");
    // The re-queued record should also carry the boundary in its metadata.
    expect(record?.metadata?.[OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY]).toBeDefined();
  });

  it("recovered boundary: stale run WITHOUT durable-task journal metadata re-dispatches with no boundary hint", async () => {
    const store = new InMemoryDurableRunStore();
    const dispatchedInputs: Array<{ metadata?: Record<string, unknown> }> = [];
    const spyRuntime = {
      run: async (agentSpec: AgentSpec, input: { metadata?: Record<string, unknown> }) => {
        dispatchedInputs.push({ metadata: input.metadata });
        return outputFor({ id: "spy-run-2", agent: agentSpec, sessionId: input.sessionId ?? "s" });
      }
    } as unknown as OmegaRuntime;

    const runs = new DurableRunController({ store, runtime: spyRuntime });

    const submitted = await runs.submit(agent, { input: "no boundary test" });
    // Stale running record with no durable-task journal fields in metadata.
    await store.update(submitted.id, {
      status: "running",
      startedAt: "2000-01-01T00:00:00.000Z"
      // No durableTaskResumeFromSequence.
    });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.

    const record = await new DurableRunWorker({
      controller: runs,
      workerId: "no-boundary-worker",
      recoverStaleAfterMs: 1
    }).runOnce();

    expect(record?.status).toBe("succeeded");
    expect(dispatchedInputs).toHaveLength(1);
    // No recoveredBoundary injected — full re-dispatch path.
    const injected = dispatchedInputs[0]?.metadata?.[OMEGA_DURABLE_RUN_RECOVERED_BOUNDARY_KEY];
    expect(injected).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Host-fenced lease tests
  // -------------------------------------------------------------------------

  it("host-fenced lease: a lease held by a DIFFERENT host that is NOT expired is NOT reclaimed (fail-closed)", async () => {
    const store = new InMemoryDurableRunStore();
    const leaseStore = new InMemoryDurableRunLeaseStore();

    const runs = new DurableRunController({
      store,
      leaseStore,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      }),
      leaseTtlMs: 60_000 // 1-minute TTL
    });

    const submitted = await runs.submit(agent, { input: "lease fenced run" });
    // Simulate a run that is "running" but was claimed by a DIFFERENT host.
    await store.update(submitted.id, {
      status: "running",
      startedAt: "2000-01-01T00:00:00.000Z" // original claim time
    });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.
    // Write a lease for a different host that is NOT expired (expires far in the future).
    await leaseStore.writeLease({
      runId: submitted.id,
      host: "remote-host-xyz",
      fenceToken: "fence-remote-1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), // 1 hour from now
      acquiredAt: new Date().toISOString()
    });

    // The worker should NOT reclaim this run because the lease is live on a different host.
    const record = await new DurableRunWorker({
      controller: runs,
      workerId: "local-worker",
      recoverStaleAfterMs: 1
    }).runOnce();

    // No run dispatched — the live remote lease blocked reclamation.
    expect(record).toBeUndefined();
    // The run must still be in "running" state (not re-queued).
    const state = await store.get(submitted.id);
    expect(state?.status).toBe("running");
  });

  it("host-fenced lease: an EXPIRED lease on a different host IS reclaimable", async () => {
    const store = new InMemoryDurableRunStore();
    const leaseStore = new InMemoryDurableRunLeaseStore();

    const runs = new DurableRunController({
      store,
      leaseStore,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      }),
      leaseTtlMs: 60_000
    });

    const submitted = await runs.submit(agent, { input: "expired lease run" });
    await store.update(submitted.id, {
      status: "running",
      startedAt: "2000-01-01T00:00:00.000Z"
    });
    await new Promise((resolve) => setTimeout(resolve, 5)); // Age updatedAt past the 1 ms threshold.
    // Write an EXPIRED lease (expiresAt is in the past).
    await leaseStore.writeLease({
      runId: submitted.id,
      host: "remote-host-xyz",
      fenceToken: "fence-remote-2",
      expiresAt: new Date(Date.now() - 1_000).toISOString(), // 1 second ago
      acquiredAt: new Date(Date.now() - 62_000).toISOString()
    });

    const record = await new DurableRunWorker({
      controller: runs,
      workerId: "local-worker",
      recoverStaleAfterMs: 1
    }).runOnce();

    // Expired lease — run should be reclaimed and dispatched.
    expect(record?.status).toBe("succeeded");
    expect(record?.output?.content).toBe("Echo: expired lease run");
  });

  it("routes compensation, review, and terminal recovery actions through durable run state", async () => {
    const store = new InMemoryDurableRunStore();
    const runs = new DurableRunController({
      store,
      runtime: new OmegaRuntime({
        providers: new ProviderRegistry().register(new EchoModelProvider())
      })
    });
    const scheduler = new DurableRunRecoveryActionScheduler({
      controller: runs,
      resolveRun: (action, context) => ({
        agent: recoveryAgent,
        input: {
          input: `durable-task recovery ${action.action}`,
          sessionId: `session-${action.taskId}`,
          metadata: { actionKey: context.actionKey }
        },
        metadata: { routedBy: "durable-run-controller" }
      })
    });
    const compensation = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-compensation-binding",
      epochId: "epoch-1",
      expectedStepIds: ["write", "submit"],
      at: "2026-06-09T00:00:10.000Z",
      records: [
        {
          protocol: "omega-durable-task-journal-record/v0",
          taskId: "task-compensation-binding",
          epochId: "epoch-1",
          stepId: "write",
          idempotencyKey: "binding-write",
          stepKind: "memory_write",
          status: "succeeded",
          recordId: "dtjr-binding-write",
          identityFingerprint: "identity-binding-write",
          fingerprint: "fingerprint-binding-write",
          result: { memoryRecordId: "mem-a" },
          rollbackRefs: { rollbackBundleId: "bundle-a", rollbackSnapshotId: "snapshot-a", memoryRecordIds: ["mem-a"] },
          metadata: { sequence: 1 },
          createdAt: AT,
          updatedAt: AT
        },
        {
          protocol: "omega-durable-task-journal-record/v0",
          taskId: "task-compensation-binding",
          epochId: "epoch-1",
          stepId: "submit",
          idempotencyKey: "binding-submit",
          stepKind: "activity",
          status: "failed",
          recordId: "dtjr-binding-submit",
          identityFingerprint: "identity-binding-submit",
          fingerprint: "fingerprint-binding-submit",
          error: "provider failed",
          metadata: { sequence: 2 },
          createdAt: AT,
          updatedAt: AT
        }
      ]
    });
    const review = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-review-binding",
      epochId: "epoch-1",
      expectedStepIds: ["external-call"],
      at: "2026-06-09T00:10:00.000Z",
      staleAfterMs: 1_000,
      records: [{
        protocol: "omega-durable-task-journal-record/v0",
        taskId: "task-review-binding",
        epochId: "epoch-1",
        stepId: "external-call",
        idempotencyKey: "binding-external-call",
        stepKind: "activity",
        status: "started",
        recordId: "dtjr-binding-external-call",
        identityFingerprint: "identity-binding-activity",
        fingerprint: "fingerprint-binding-activity",
        metadata: { sequence: 1 },
        createdAt: AT,
        updatedAt: AT
      }]
    });
    const terminal = createOmegaDurableTaskRecoveryPlan({
      taskId: "task-terminal-binding",
      epochId: "epoch-1",
      expectedStepIds: ["done"],
      at: "2026-06-09T00:00:20.000Z",
      records: [{
        protocol: "omega-durable-task-journal-record/v0",
        taskId: "task-terminal-binding",
        epochId: "epoch-1",
        stepId: "done",
        idempotencyKey: "binding-done",
        stepKind: "compute",
        status: "succeeded",
        recordId: "dtjr-binding-done",
        identityFingerprint: "identity-binding-done",
        fingerprint: "fingerprint-binding-done",
        metadata: { sequence: 1 },
        createdAt: AT,
        updatedAt: AT
      }]
    });

    await applyOmegaDurableTaskRecoveryPlan({ plan: compensation, actions: scheduler, at: AT });
    await applyOmegaDurableTaskRecoveryPlan({ plan: review, actions: scheduler, at: AT });
    await applyOmegaDurableTaskRecoveryPlan({ plan: terminal, actions: scheduler, at: AT });

    const records = await store.list();
    const compensationRun = recoveryRun(records, "request_compensation");
    const reviewRun = recoveryRun(records, "request_review");
    const terminalRun = recoveryRun(records, "mark_terminal");

    expect(compensationRun?.status).toBe("queued");
    expect(compensationRun?.metadata?.durableTaskRollbackStepIds).toEqual(["write"]);
    expect(reviewRun?.status).toBe("paused");
    expect(reviewRun?.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["paused"]);
    expect(reviewRun?.metadata?.durableTaskUnsafeStartedStepIds).toEqual(["external-call"]);
    expect(terminalRun?.status).toBe("cancelled");
    expect(terminalRun?.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["paused", "cancelled"]);
    expect(terminalRun?.metadata?.durableTaskRecoveryDecision).toBe("terminal");
  });
});

function recoveryRun(records: readonly DurableRunRecord[], action: string): DurableRunRecord | undefined {
  return records.find((record) => record.metadata?.durableTaskRecoveryAction === action);
}
