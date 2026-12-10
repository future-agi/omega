/**
 * The managed agent-loop executor, driven for real, asserting the event sequence an operator sees and the
 * accounting it commits: order and sequence numbers, tool call correlation, a failing tool, the call
 * limit, the options it refuses, and the caps on the observation seam. A model is scripted; nothing else is.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { OMEGA_AGENT_TASK_PROTOCOL, OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, type ManagedTaskExecutionContext, type ManagedTaskRecord } from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { ManagedAgentError } from "../errors.js";
import { MANAGED_FINALIZATION_ATTEMPT_HEADROOM, createAgentLoopExecutor } from "./executor.js";
import type { ManagedRuntimeObservation } from "./observations.js";
import type { MemoryEvent, ModelProvider, ModelResponse, ToolDefinition } from "../../../index.js";

const scratchDirs: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
/** A provider that plays `turns` in order and repeats the last one; `calls` counts physical calls. */
function playing(turns: ModelResponse[]) {
  const state = { calls: 0 };
  const provider: ModelProvider = {
    id: "executor-events-model",
    supports: ["text"],
    async generate() {
      const turn = turns[Math.min(state.calls, turns.length - 1)]!;
      state.calls += 1;
      return turn;
    }
  };
  return { provider, state };
}
const callTool = (id: string, name: string, args: Record<string, unknown> = {}): ModelResponse => ({
  content: "", toolCalls: [{ id, name, arguments: args as never }], usage
});
const answer = (content: string): ModelResponse => ({ content, usage });
const echo: ToolDefinition = {
  name: "echo", description: "Echoes.", inputSchema: { type: "object", properties: { m: { type: "string" } }, additionalProperties: false },
  execute: async (input) => ({ echoed: String(input["m"] ?? "") })
};
const broken: ToolDefinition = {
  name: "broken", description: "Always fails.", inputSchema: { type: "object", properties: {} },
  execute: async () => { throw new Error("disk on fire"); }
};

describe("managed agent-loop executor: events of a tool-using drive", () => {
  it("orders model request, tool start, tool finish and model response, with gap-free sequence numbers and a callId shared by start and finish", async () => {
    const { provider } = playing([callTool("call-A", "echo", { m: "hi" }), answer("all done")]);
    const observed: ManagedRuntimeObservation[] = [];
    const harness = await context();
    const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [echo], observations: { sink: { record: (o) => observed.push(o) } } }).executeTask(harness.ctx);

    expect(outcome.kind).toBe("completed");
    expect(observed.map((o) => o.seq)).toEqual(observed.map((_, i) => observed[0]!.seq + i));
    expect(new Set(observed.map((o) => o.driveId)).size).toBe(1);
    const kinds = observed.map((o) => o.kind);
    const index = (kind: string, from = 0) => kinds.indexOf(kind as never, from);
    const firstRequest = index("model.requested");
    const started = index("tool.started");
    const finished = index("tool.finished");
    const lastResponse = kinds.lastIndexOf("model.responded");
    expect(firstRequest).toBeGreaterThanOrEqual(0);
    expect(firstRequest).toBeLessThan(started);
    expect(started).toBeLessThan(finished);
    expect(finished).toBeLessThan(kinds.lastIndexOf("model.requested"));
    expect(kinds.lastIndexOf("model.requested")).toBeLessThan(lastResponse);
    expect(observed[started]!.callId).toBe("call-A");
    expect(observed[finished]!.callId).toBe("call-A");
    expect(observed.filter((o) => o.kind === "model.requested")).toHaveLength(2);
  });

  it("commits one model attempt and one usage record per physical model call, and the tool step once", async () => {
    const { provider, state } = playing([callTool("c1", "echo", { m: "x" }), answer("done")]);
    const harness = await context();
    const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [echo] }).executeTask(harness.ctx);
    expect(outcome.kind).toBe("completed");
    expect(state.calls).toBe(2);
    expect(harness.attempts).toBe(2);
    expect(harness.usages).toHaveLength(2);
    if (outcome.kind === "completed") {
      expect(outcome.result.stepResults.filter((s) => s.command[0] === "echo")).toHaveLength(1);
    }
  });

  it("a tool that throws is observed as a failed finish, the model sees the failure and the drive still completes", async () => {
    const { provider } = playing([callTool("c1", "broken"), answer("recovered")]);
    const observed: ManagedRuntimeObservation[] = [];
    const harness = await context();
    const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [broken], observations: { sink: { record: (o) => observed.push(o) } } }).executeTask(harness.ctx);
    expect(outcome.kind).toBe("completed");
    const finish = observed.find((o) => o.kind === "tool.finished")!;
    expect(finish.callId).toBe("c1");
    expect(finish.data).toMatchObject({ name: "broken", ok: false, error: "disk on fire" });
  });

  it("a model that never stops calling tools is bounded: at most maxTurns plus the finalization headroom of physical calls", async () => {
    const { provider, state } = playing([callTool("c1", "echo", { m: "again" })]);
    const harness = await context();
    const outcome = await createAgentLoopExecutor({ provider, maxTurns: 3, buildTools: () => [echo] }).executeTask(harness.ctx);
    expect(state.calls).toBeLessThanOrEqual(3 + MANAGED_FINALIZATION_ATTEMPT_HEADROOM);
    expect(state.calls).toBeGreaterThanOrEqual(3);
    expect(["completed", "failed"]).toContain(outcome.kind);
  });
});

describe("managed agent-loop executor: the seam's caps hold in a real drive", () => {
  it("a kind allowlist delivers only those kinds", async () => {
    const { provider } = playing([callTool("c1", "echo", { m: "x" }), answer("done")]);
    const observed: ManagedRuntimeObservation[] = [];
    const harness = await context();
    await createAgentLoopExecutor({ provider, buildTools: () => [echo], observations: { sink: { record: (o) => observed.push(o) }, kinds: ["tool.started", "tool.finished"] } }).executeTask(harness.ctx);
    expect(new Set(observed.map((o) => o.kind))).toEqual(new Set(["tool.started", "tool.finished"]));
    expect(observed).toHaveLength(2);
  });

  it("a one-event cap drops the rest and says how many, in a final overflow report", async () => {
    const { provider } = playing([callTool("c1", "echo", { m: "x" }), answer("done")]);
    const observed: ManagedRuntimeObservation[] = [];
    const harness = await context();
    const outcome = await createAgentLoopExecutor({ provider, buildTools: () => [echo], observations: { sink: { record: (o) => observed.push(o) }, maxEventsPerDrive: 1 } }).executeTask(harness.ctx);
    expect(outcome.kind).toBe("completed");
    const overflow = observed.at(-1)!;
    expect(overflow.dropped).toBeGreaterThan(0);
    expect(observed.filter((o) => o.dropped === undefined)).toHaveLength(1);
  });

  it("deferred dispatch delivers the same events in the same order as inline", async () => {
    const run = async (dispatch: "inline" | "deferred") => {
      const { provider } = playing([callTool("c1", "echo", { m: "x" }), answer("done")]);
      const seen: string[] = [];
      const harness = await context();
      await createAgentLoopExecutor({ provider, buildTools: () => [echo], observations: { sink: { record: (o) => seen.push(`${o.seq - 0}:${o.kind}`) }, dispatch } }).executeTask(harness.ctx);
      await new Promise((r) => setTimeout(r, 20));
      return seen.map((s) => s.split(":")[1]);
    };
    expect(await run("deferred")).toEqual(await run("inline"));
  });
});

describe("managed agent-loop executor: what it refuses", () => {
  const provider: ModelProvider = { id: "p", supports: ["text"], async generate() { return answer("x"); } };

  it.each([0, -1, 1.5, Number.NaN])("maxTurns %s is rejected when the executor is built", (maxTurns) => {
    expect(() => createAgentLoopExecutor({ provider, buildTools: () => [], maxTurns })).toThrow(/maxTurns/);
  });
  it("toolConcurrency must be a positive integer", () => {
    expect(() => createAgentLoopExecutor({ provider, buildTools: () => [], toolConcurrency: 0 })).toThrow(/toolConcurrency/);
  });
  it("an organ profile without an organs factory is rejected", () => {
    expect(() => createAgentLoopExecutor({ provider, buildTools: () => [], organProfile: {} as never })).toThrow(/organs factory/);
  });
  it("a task input of an unknown kind fails with invalid_task_input and never calls the model", async () => {
    const harness = await context();
    const ctx = { ...harness.ctx, task: { ...harness.ctx.task, input: { kind: "mystery" } } } as unknown as ManagedTaskExecutionContext;
    const error = await createAgentLoopExecutor({ provider, buildTools: () => [] }).executeTask(ctx).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ManagedAgentError);
    expect((error as ManagedAgentError).code).toBe("invalid_task_input");
  });
});

async function context() {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-executor-events-"));
  scratchDirs.push(rootDir);
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-events", agentId: "events-agent", ownerAccountId: "account-events", title: "Events", status: "running",
    input: { kind: "agent-goal", goal: "Do the thing." },
    lineage: { protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-events", rootTaskId: "task-events", nodeId: "root", kind: "root", depth: 0, childOrdinal: 0, path: ["root"] },
    createdAt: "2026-07-23T00:00:00.000Z", updatedAt: "2026-07-23T00:00:00.000Z", stepResults: [], spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId, name: "Events", purpose: "Hermetic fixture.", accountId: "account-events",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-events", scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  const harness = { attempts: 0, usages: [] as unknown[], ctx: undefined as unknown as ManagedTaskExecutionContext };
  let memorySequence = 0;
  harness.ctx = {
    task, spec, deployment: { processId: "process-events", version: 1 },
    workspace: { id: "workspace-events", rootDir, providerId: "local-fixture", createdAt: "2026-07-23T00:00:00.000Z" },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (input: { tokenBudget?: number } | undefined) => ({ protocol: "omega-memory-pack/v0", packedAt: "2026-07-23T00:00:00.000Z", tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => { harness.attempts += 1; return "created"; },
    recordModelUsage: async (usageRecord: unknown) => { harness.usages.push(usageRecord); return "created"; }
  } as unknown as ManagedTaskExecutionContext;
  return harness;
}
