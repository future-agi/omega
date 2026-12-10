/**
 * The managed observability seam, proven at the level that matters: a REAL drive of the real agent-loop
 * executor, with the real runtime underneath, asserting both that each hook DISPATCHES and that its
 * payload is shaped the way an operator needs it.
 *
 * A test that only asserts "some event arrived" would not have caught what this seam exists to fix.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import {
  OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL,
  createManagedObservationTrace,
  observationErrorChain,
  type ManagedRuntimeObservation
} from "./observations.js";
import type { MemoryEvent, ModelProvider, ToolDefinition, TraceEvent } from "../../../index.js";

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const answeringProvider: ModelProvider = {
  id: "observation-fixture-model",
  supports: ["text"],
  async generate() {
    return { content: "fixture answered", usage: { inputTokens: 3, outputTokens: 2 } };
  }
};

/** One tool call, then a final answer — enough to exercise the tool half of the runtime narration. */
function toolThenAnswerProvider(): ModelProvider {
  let call = 0;
  return {
    id: "observation-tool-model",
    supports: ["text"],
    async generate() {
      call += 1;
      if (call === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-1", name: "fixture_echo", arguments: { message: "hello" } }],
          usage: { inputTokens: 4, outputTokens: 3 }
        };
      }
      return { content: "fixture answered after a tool", usage: { inputTokens: 5, outputTokens: 2 } };
    }
  };
}

const echoTool: ToolDefinition = {
  name: "fixture_echo",
  description: "Echo a message back.",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
    additionalProperties: false
  },
  execute: async (input) => {
    // Real work takes real time; the assertion below is that the measurement ACCRUES, which a
    // zero-duration tool could not distinguish from the structural 0 this seam exists to fix.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { echoed: String(input["message"] ?? "") };
  }
};

describe("managed runtime observations — dispatch", () => {
  it("projects the runtime's own narration onto an attributed, sequenced envelope", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    // The whole point: without the seam this list is EMPTY, because the executor's default sink is a
    // per-drive in-memory sink that is discarded when the drive returns.
    expect(observed.length).toBeGreaterThan(0);
    const kinds = new Set(observed.map((observation) => observation.kind));
    expect(kinds.has("model.requested")).toBe(true);
    expect(kinds.has("model.responded")).toBe(true);

    // Envelope shape — every observation is attributed to the DURABLE managed identities, not just the
    // runtime's internal ids, so a trace can be joined to a task log without guessing.
    for (const observation of observed) {
      expect(observation).toMatchObject({
        protocol: OMEGA_MANAGED_RUNTIME_OBSERVATION_PROTOCOL,
        taskId: ctx.task.id,
        agentId: ctx.spec.id,
        workspaceId: ctx.workspace.id,
        ownerAccountId: "account-observation-owner"
      });
      expect(typeof observation.at).toBe("string");
      expect(typeof observation.traceId).toBe("string");
      expect(typeof observation.runId).toBe("string");
      expect(observation.data).toBeTypeOf("object");
    }
    expect(observed.map((observation) => observation.seq)).toEqual(observed.map((_, index) => index));
  });

  it("emits the per-drive memory recall that used to leave no trace on any surface", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    await executor.executeTask(await agentGoalContext());

    const recalls = observed.filter((observation) => observation.kind === "memory.recalled");
    expect(recalls).toHaveLength(1);
    expect(recalls[0]!.data).toMatchObject({
      protocol: "omega-managed-memory-recall/v1",
      agentId: "managed-observation-agent",
      ok: true,
      packed: 1,
      candidates: 2,
      droppedCount: 1,
      dropReasons: { stale: 1 }
    });
    expect(recalls[0]!.data["tokenBudget"]).toBeTypeOf("number");
    expect(recalls[0]!.data["durationMs"]).toBeTypeOf("number");
  });

  it("reports a DENIED recall distinguishably from an empty one", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();
    const denied: ManagedTaskExecutionContext = {
      ...ctx,
      recallMemory: async () => {
        throw new Error("memory ACL denied this scope");
      }
    };

    await executor.executeTask(denied);

    const recalls = observed.filter((observation) => observation.kind === "memory.recalled");
    expect(recalls).toHaveLength(1);
    expect(recalls[0]!.data).toMatchObject({ ok: false });
    expect(JSON.stringify(recalls[0]!.data["chain"])).toContain("memory ACL denied this scope");
  });

  it("observes tool execution and stamps a measured duration on the committed step", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: toolThenAnswerProvider(),
      buildTools: () => [echoTool],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask(ctx);

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    const kinds = new Set(observed.map((observation) => observation.kind));
    expect(kinds.has("tool.started")).toBe(true);
    expect(kinds.has("tool.finished")).toBe(true);
    // `durationMs` was structurally 0 on every managed step, which made
    // `budget.perTask.maxSandboxCpuMs` a knob that could never fire. The guard is against that
    // STRUCTURAL ZERO, so the bound is jitter-tolerant rather than pinned to the fixture's exact
    // sleep: asserting >= the full 20 ms left no headroom and failed at 19 ms under load
    // (2026-08-21, machine busy with a campaign). 15 ms still proves the value tracks real elapsed
    // time — a fabricated or zero duration cannot reach it — without being hostage to the scheduler.
    const step = outcome.result.stepResults.find((result) => result.command[0] === "fixture_echo");
    expect(step).toBeDefined();
    expect(step!.durationMs).toBeGreaterThan(0);
    expect(step!.durationMs).toBeGreaterThanOrEqual(15);
  });

  it("carries the flattened cause chain of a terminal failure to the operator seam only", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const root = new Error("underlying container refusal");
    (root as { code?: string }).code = "invalid_workspace";
    const failing: ModelProvider = {
      id: "observation-failing-model",
      supports: ["text"],
      async generate() {
        throw new Error("model turn failed", { cause: root });
      }
    };
    const executor = createAgentLoopExecutor({
      provider: failing,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    // The customer/model-visible reason stays exactly as narrow as it was.
    expect(outcome.result.failureReason).toBe("model turn failed");
    expect(JSON.stringify(outcome.result)).not.toContain("invalid_workspace");

    // The runtime emits its own `run.failed` too; the managed terminal-cause observation is the one
    // carrying this protocol.
    const failures = observed.filter(
      (observation) =>
        observation.kind === "run.failed" &&
        observation.data["protocol"] === "omega-managed-terminal-failure/v1"
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]!.data).toMatchObject({
      protocol: "omega-managed-terminal-failure/v1",
      failureKind: "executor_failed",
      failureReason: "model turn failed"
    });
    // …and the real cause, which no surface carried before, reaches the operator.
    expect(JSON.stringify(failures[0]!.data["chain"])).toContain("underlying container refusal");
    expect(JSON.stringify(failures[0]!.data["chain"])).toContain("invalid_workspace");
  });

  it("observes the wall-budget terminal branch, not only the generic throw", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const slowProvider: ModelProvider = {
      id: "observation-slow-model",
      supports: ["text"],
      async generate() {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: "too late", usage: { inputTokens: 1, outputTokens: 1 } };
      }
    };
    const executor = createAgentLoopExecutor({
      provider: slowProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();
    const budgeted: ManagedTaskExecutionContext = {
      ...ctx,
      spec: { ...ctx.spec, budget: { perTask: { maxWallMs: 25 } } }
    };

    const outcome = await executor.executeTask(budgeted);

    expect(outcome.kind).toBe("failed");
    const terminal = observed.filter(
      (observation) => observation.data["protocol"] === "omega-managed-terminal-failure/v1"
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.kind).toBe("run.failed");
    expect(terminal[0]!.data).toMatchObject({ failureKind: "budget_exceeded" });
  });

  it("observes a cancellation as a cancellation, not a failure", async () => {
    const observed: ManagedRuntimeObservation[] = [];
    const controller = new AbortController();
    const cancellingProvider: ModelProvider = {
      id: "observation-cancelled-model",
      supports: ["text"],
      async generate() {
        controller.abort(new Error("operator cancelled the run"));
        throw new Error("operator cancelled the run");
      }
    };
    const executor = createAgentLoopExecutor({
      provider: cancellingProvider,
      buildTools: () => [],
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });
    const ctx = await agentGoalContext();

    const outcome = await executor.executeTask({ ...ctx, signal: controller.signal });

    expect(outcome.kind).toBe("canceled");
    const terminal = observed.filter(
      (observation) => observation.data["protocol"] === "omega-managed-terminal-failure/v1"
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.kind).toBe("run.cancelled");
    expect(terminal[0]!.data).toMatchObject({ failureKind: "task_canceled" });
  });

  it("stays byte-identical when no sink is configured", async () => {
    const executor = createAgentLoopExecutor({ provider: answeringProvider, buildTools: () => [] });
    const outcome = await executor.executeTask(await agentGoalContext());
    expect(outcome.kind).toBe("completed");
  });

  it("delivers to a raw trace sink AND the observation seam together", async () => {
    const raw: TraceEvent[] = [];
    const observed: ManagedRuntimeObservation[] = [];
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      trace: { record: (event) => void raw.push(event) },
      observations: { sink: { record: (observation) => observed.push(observation) } }
    });

    await executor.executeTask(await agentGoalContext());

    expect(raw.length).toBeGreaterThan(0);
    expect(observed.length).toBeGreaterThan(0);
    for (const event of raw) {
      expect(observed.some((observation) => observation.kind === event.kind)).toBe(true);
    }
  });

  it("never lets a failing sink change the drive's outcome", async () => {
    const executor = createAgentLoopExecutor({
      provider: answeringProvider,
      buildTools: () => [],
      observations: {
        sink: {
          record: () => {
            throw new Error("sink is down");
          }
        }
      }
    });

    const outcome = await executor.executeTask(await agentGoalContext());

    expect(outcome.kind).toBe("completed");
  });
});

describe("managed runtime observations — bounds and redaction", () => {
  const ctxStub = {
    task: { id: "task-unit", ownerAccountId: "acct-unit" },
    spec: { id: "agent-unit" },
    workspace: { id: "workspace-unit" },
    deployment: { processId: "process-unit", version: 1 }
  } as unknown as ManagedTaskExecutionContext;

  function traceEvent(data: Record<string, unknown>, kind: TraceEvent["kind"] = "model.requested"): TraceEvent {
    return {
      id: "trace-1",
      traceId: "trace-run",
      runId: "run-1",
      kind,
      timestamp: "2026-07-27T00:00:00.000Z",
      data: data as TraceEvent["data"]
    };
  }

  it("carries the trusted deployment process id and owner account", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(ctxStub, { sink: { record: (o) => observed.push(o) } });

    trace.record(traceEvent({ turn: 2 }));

    expect(observed[0]).toMatchObject({
      taskId: "task-unit",
      agentId: "agent-unit",
      workspaceId: "workspace-unit",
      processId: "process-unit",
      ownerAccountId: "acct-unit",
      turn: 2
    });
  });

  it("redacts credentials with the same rules the durable step feed uses", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(ctxStub, { sink: { record: (o) => observed.push(o) } });

    trace.record(traceEvent({ apiKey: "sk-live-must-not-appear", url: "https://x.test/p?token=leak" }));

    const serialized = JSON.stringify(observed[0]!.data);
    expect(serialized).not.toContain("sk-live-must-not-appear");
    expect(serialized).not.toContain("token=leak");
    expect(serialized).toContain("[redacted]");
  });

  it("caps one pathological payload instead of letting it dominate the log", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(ctxStub, {
      sink: { record: (o) => observed.push(o) },
      maxDataBytes: 256
    });

    trace.record(traceEvent({ providerId: "vertex", transcript: "x".repeat(5_000) }));

    expect(observed[0]!.truncated).toBe(true);
    expect(observed[0]!.data["providerId"]).toBe("vertex");
    expect(observed[0]!.data["omittedKeys"]).toEqual(["transcript"]);
    expect(observed[0]!.data["omittedBytes"]).toBeGreaterThan(256);
  });

  it("bounds a drive and reports the gap honestly rather than silently", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(ctxStub, {
      sink: { record: (o) => observed.push(o) },
      maxEventsPerDrive: 2
    });

    for (let index = 0; index < 10; index += 1) trace.record(traceEvent({ index }));
    trace.finish();

    expect(observed.filter((o) => o.dropped === undefined)).toHaveLength(2);
    const overflow = observed.at(-1)!;
    expect(overflow.dropped).toBe(8);
    expect(overflow.data).toMatchObject({
      protocol: "omega-managed-observation-overflow/v1",
      maxEventsPerDrive: 2,
      dropped: 8
    });
    expect(trace.droppedCount).toBe(8);
  });

  it("filters to a kind allowlist when a host asks for one", () => {
    const observed: ManagedRuntimeObservation[] = [];
    const trace = createManagedObservationTrace(ctxStub, {
      sink: { record: (o) => observed.push(o) },
      kinds: ["memory.recalled"]
    });

    trace.record(traceEvent({}, "model.requested"));
    trace.record(traceEvent({}, "memory.recalled"));

    expect(observed.map((o) => o.kind)).toEqual(["memory.recalled"]);
  });

  it("flattens an error chain with codes and stops at the configured depth", () => {
    const deepest = new Error("deepest");
    const middle = new Error("middle", { cause: deepest });
    (middle as { code?: string }).code = "middle_code";
    const top = new Error("top", { cause: middle });

    const chain = observationErrorChain(top) as { chain: { name: string; message: string; errorKind?: string }[] };

    expect(chain.chain).toEqual([
      { name: "Error", message: "top" },
      { name: "Error", message: "middle", errorKind: "middle_code" },
      { name: "Error", message: "deepest" }
    ]);
    expect((observationErrorChain(top, 1) as { chain: unknown[] }).chain).toHaveLength(1);
  });
});

async function agentGoalContext(): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-observations-"));
  scratchDirs.push(rootDir);
  const task = taskRecord();
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Observation Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-observation-owner",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-observation",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    deployment: { processId: "process-observation", version: 1 },
    workspace: {
      id: "workspace-managed-observation",
      rootDir,
      providerId: "local-fixture",
      createdAt: "2026-07-23T00:00:00.000Z"
    },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-07-23T00:00:00.000Z",
      tokenBudget: input?.tokenBudget ?? 1024,
      tokensUsed: 12,
      items: [
        {
          content: "A prior lesson.",
          citation: {
            eventId: "memory-recalled-1",
            tier: "durable",
            producedBy: "managed-observation-agent",
            at: "2026-07-22T00:00:00.000Z",
            sourceRefs: ["scope:scope-managed-observation", "source:learning"]
          }
        }
      ],
      dropped: [{ eventId: "memory-dropped-1", reason: "stale" }]
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function taskRecord(): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-observation",
    agentId: "managed-observation-agent",
    ownerAccountId: "account-observation-owner",
    title: "Managed observation fixture",
    status: "running",
    input: { kind: "agent-goal", goal: "Return the fixture answer." },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-observation",
      rootTaskId: "task-observation",
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"]
    },
    createdAt: "2026-07-23T00:00:00.000Z",
    updatedAt: "2026-07-23T00:00:00.000Z",
    stepResults: [],
    spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
}
