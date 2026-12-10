import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool, type ModelProvider, type ModelRequest, type ModelResponse, type JsonObject } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "./delegated-tool-call-budget.js";
import { createToolCapableElasticMemberRunner } from "../society/tool-member-runner.js";
import { runElasticSocietyChatTurn } from "../society/elastic-turn.js";
import type { TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";
import { CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL } from "./background-task-origin.js";
import type { ChatBackgroundTask } from "./background-tasks.js";

const dispatch = { ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL, mode: "tree", task: "Integrate inspected evidence",
  rationale: "Independent review", nodes: [{ id: "integrate", title: "Integrate", role: "integrator",
    lane: "society", objective: "Integrate the provided evidence", dependsOn: [],
    successCriteria: ["A supported conclusion"], expectedEvidence: ["Conclusion"] }] };

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function heldResponse(signal: AbortSignal | undefined, started: ReturnType<typeof gate>, release: ReturnType<typeof gate>): Promise<ModelResponse> {
  started.resolve();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal?.reason ?? new Error("aborted"));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    void release.promise.then(() => { signal?.removeEventListener("abort", abort); resolve({ content: "Late candidate" }); });
  });
}

async function promptly<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("execution did not settle after cancellation/deadline")), 750);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(provider: ModelProvider, overrides: Partial<Parameters<typeof createChatAutonomyTools>[0]> = {}, tasks: ChatBackgroundTask[] = []) {
  const records: TaskTreeNodeArtifactInput[] = [];
  const autonomy = createChatAutonomyTools({ provider, ...overrides });
  autonomy.attachBackgroundRuntime({ getBackgroundTasks: () => tasks,
    startBackgroundTaskFromTool: async () => ({ ok: false }),
    waitForRunningBackgroundTasks: async () => {}, prepareMergeTask: () => ({ id: "missing" }),
    recordTaskTreeNodeArtifact: async (input) => {
      records.push(input);
      return { ok: true, status: input.status ?? "done", taskId: "bg-bounded", artifactId: "bounded" };
    } });
  return { records, execute: () => autonomy.tools.find((tool) => tool.name === "run_task_tree_elastic")!
    .execute({ dispatch }, {} as never) as Promise<JsonObject>,
    advance: (retryTaskId: string) => autonomy.tools.find((tool) => tool.name === "advance_task_tree")!
      .execute({ dispatch, route: "elastic", retryTaskId }, {} as never) as Promise<JsonObject> };
}

describe("task-tree elastic execution bounds", () => {
  it("defers before decomposition at zero delegated allowance and admits a fresh turn on the same glue", async () => {
    let calls = 0;
    const provider: ModelProvider = { id: "bounded", supports: ["text"], generate: async (request) => {
      calls += 1;
      return { content: request.agent.id === "elastic-decomposer" ? '["Integrate evidence"]' : "Supported conclusion" };
    } };
    let turn = createTurnToolCallBudget(32);
    turn.claim(26); // Real initial run's settled researcher ledger: six root-only slots remain.
    const f = fixture(provider, { getElasticToolCallBudget: () => delegatedToolCallBudget(turn) });
    expect(await f.execute()).toMatchObject({ ok: false, executes: false, reason: "tool_budget_exhausted" });
    expect(calls).toBe(0);
    expect(f.records).toHaveLength(0); // No failed execution was invented for unstarted work.
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 26, remaining: 6, deniedResultCount: 0 });
    turn = createTurnToolCallBudget(32);
    expect(await f.execute()).toMatchObject({ ok: true, executes: true });
    expect(calls).toBe(2);
    expect(f.records[0]?.status).toBe("done");
  });

  it("propagates caller cancellation through actual task-tree glue into a held decomposer", async () => {
    const started = gate(), release = gate(), controller = new AbortController();
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = { id: "held-decomposer", supports: ["text"], generate: (request) => {
      seen.push(request);
      return heldResponse(request.signal, started, release);
    } };
    const f = fixture(provider, { getElasticRunSignal: () => controller.signal });
    const pending = f.execute();
    try {
      await started.promise;
      controller.abort();
      expect(await promptly(pending)).toMatchObject({ ok: false, executes: true });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.signal?.aborted).toBe(true);
      expect(f.records[0]?.status).toBe("failed");
      expect(JSON.stringify(f.records[0]?.result)).toContain("aborted");
    } finally { release.resolve(); await pending; }
  });

  it("keeps a failed retry's original artifact and valid continuation when no execution is admitted", async () => {
    const node = dispatch.nodes[0]!;
    const origin = { protocol: CHAT_BACKGROUND_TASK_ORIGIN_PROTOCOL, source: "dispatch_task_tree" as const,
      rootTask: dispatch.task, planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
      dispatchProtocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL, node } as ChatBackgroundTask["origin"];
    const failed: ChatBackgroundTask = { id: "bg-prior", target: "elastic", task: node.objective,
      status: "failed", error: "node_result_not_deliverable", startedAt: "2026-09-10T00:00:00.000Z", carriedTurns: 0,
      promise: Promise.resolve(), ...(origin !== undefined ? { origin } : {}), result: "Original partial finding",
      artifact: { id: "artifact-prior", taskId: "bg-prior", agent: "elastic", scope: "read-only", task: node.objective,
        result: "Original partial finding", createdAt: "2026-09-10T00:00:00.000Z", carriedTurns: 0,
        ...(origin !== undefined ? { origin } : {}) } };
    const before = JSON.stringify(failed);
    let turn = createTurnToolCallBudget(32); turn.claim(24);
    const provider: ModelProvider = { id: "retry-bounded", supports: ["text"], generate: async (request) => ({
      content: request.agent.id === "elastic-decomposer" ? '["Integrate"]' : "Supported new finding",
    }) };
    const f = fixture(provider, { getElasticToolCallBudget: () => delegatedToolCallBudget(turn) }, [failed]);
    const deferred = await f.advance(failed.id);
    expect(deferred).toMatchObject({ ok: false, phase: "idle", executes: false,
      result: { reason: "tool_budget_exhausted" }, retry: { previousTaskId: failed.id, route: "elastic" } });
    expect(JSON.stringify(deferred.nextActions)).toContain("new user turn");
    expect(f.records).toHaveLength(0);
    expect(JSON.stringify(failed)).toBe(before);
    turn = createTurnToolCallBudget(32);
    expect(await f.advance(failed.id)).toMatchObject({ ok: true, phase: "elastic", executes: true });
    expect(f.records).toHaveLength(1);
    expect(f.records[0]?.status).toBe("done");
    expect(JSON.stringify(failed)).toBe(before);
  });

  it("does not start members when another consumer exhausts the captured allowance during decomposition", async () => {
    const turn = createTurnToolCallBudget(32);
    let memberCalls = 0;
    const provider: ModelProvider = { id: "concurrent-budget", supports: ["text"], generate: async () => {
      turn.claim(24);
      return { content: '["Inspect evidence"]' };
    } };
    const f = fixture(provider, {
      getElasticToolCallBudget: () => delegatedToolCallBudget(turn),
      createElasticMemberRunner: () => async () => { memberCalls += 1; return "Unexpected execution"; },
    });
    expect(await f.execute()).toMatchObject({ ok: false, executes: true, reason: "node_result_not_deliverable" });
    expect(memberCalls).toBe(0);
    expect(f.records[0]?.status).toBe("failed"); // Decomposition genuinely started this attempt.
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 24, remaining: 8, deniedResultCount: 0 });
  });

  it("bounds an actual member runtime provider wait and preserves another member's completed finding", async () => {
    const held = gate(), release = gate();
    let reads = 0, heldSignal: AbortSignal | undefined;
    const read = defineTool({ name: "read_evidence", description: "Read synthetic evidence", inputSchema: { type: "object" },
      // A read tool defined in code: a member takes its read-only claim; a bare claim would not count.
      annotations: { readOnly: true, provenance: { kind: "local", source: "task-tree-elastic-bounds.test" } }, execute: () => { reads += 1; return "Measured fixture evidence"; } });
    const provider: ModelProvider = { id: "member-bound", supports: ["text"], generate: async (request) => {
      if (request.agent.id === "elastic-decomposer") return { content: '["Finish evidence","Wait for evidence"]' };
      const waiting = JSON.stringify(request.messages).includes("Wait for evidence");
      if (waiting) { heldSignal = request.signal; return heldResponse(request.signal, held, release); }
      if (!request.messages.some((message) => message.role === "tool")) {
        return { content: "Reading", toolCalls: [{ id: "call_0", name: read.name, arguments: {} }] };
      }
      return { content: "Measured fixture evidence supports the first finding." };
    } };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(read) });
    const runner = createToolCapableElasticMemberRunner({ runtime,
      baseAgent: { id: "parent", name: "Parent", model: provider.id, instructions: "Use evidence.", tools: [read.name] },
      tools: [read], sessionId: "bounded", workspaceId: "fixture" });
    const pending = runElasticSocietyChatTurn({ text: "Review two independent evidence sources", provider, memberRunner: runner, deadlineMs: 100 });
    try {
      await held.promise;
      const result = await promptly(pending);
      expect(reads).toBe(1);
      expect(heldSignal?.aborted).toBe(true);
      expect(result.deliverable).toBe(false);
      expect(result.text).toContain("Measured fixture evidence");
      expect(result.text).toContain("deadline");
      expect(result.tree.totalAgents).toBe(2);
    } finally { release.resolve(); await pending; }
  });

  it("bounds a held joiner and retains both completed results as unaccepted partial evidence", async () => {
    const started = gate(), release = gate();
    let joinSignal: AbortSignal | undefined;
    const provider: ModelProvider = { id: "join-bound", supports: ["text"], generate: (request) => {
      if (request.agent.id === "elastic-decomposer") return Promise.resolve({ content: '["alpha","beta"]' });
      joinSignal = request.signal;
      return heldResponse(request.signal, started, release);
    } };
    const pending = runElasticSocietyChatTurn({ text: "Compare evidence", provider, deadlineMs: 100,
      memberRunner: async ({ unit }) => `Completed ${unit.subtask} finding.` });
    try {
      await started.promise;
      const result = await promptly(pending);
      expect(joinSignal?.aborted).toBe(true);
      expect(result.deliverable).toBe(false);
      expect(result.text).toContain("Completed alpha finding");
      expect(result.text).toContain("Completed beta finding");
    } finally { release.resolve(); await pending; }
  });
});
