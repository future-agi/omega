import { expect, it } from "vitest";
import { defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry, type ModelProvider, type ModelResponse, type RuntimeToolCallBudget } from "@omega/core";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";
import { createToolCapableElasticMemberRunner } from "./tool-member-runner.js";
import { createChatAutonomyTools } from "../chat/chat-autonomy-tools.js";
import { createTurnToolCallBudget } from "../chat/turn-tool-call-budget.js";
import { delegatedToolCallBudget } from "../chat/delegated-tool-call-budget.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../chat/task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "../chat/task-tree-tool.js";
import { EMPTY_BRAIN_RECALL } from "./brain.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function waitForAbort(signal: AbortSignal | undefined, started: ReturnType<typeof gate>): Promise<ModelResponse> {
  started.resolve();
  return new Promise((_, reject) => {
    const stop = () => reject(signal?.reason ?? new Error("aborted"));
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

it("retains paid usage and completed findings when cancellation occurs during a later decomposition", async () => {
  const controller = new AbortController(), held = gate();
  let decompositions = 0;
  const provider: ModelProvider = { id: "retained-round", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "elastic-decomposer") {
      if (++decompositions > 1) return waitForAbort(request.signal, held);
      return { content: '["alpha","beta"]', usage: { inputTokens: 17, outputTokens: 4 } };
    }
    return { content: "Let me integrate these parts. Actually, looking back at the task tree, I should continue the drive manually.",
      usage: { inputTokens: 23, outputTokens: 6 } };
  } };
  const pending = runElasticSocietyChatTurn({ text: "Compare the independent findings", provider, signal: controller.signal,
    memberRunner: async ({ unit }) => `Completed ${unit.subtask} evidence.` });
  await held.promise;
  controller.abort();
  const result = await pending;
  expect(result.deliverable).toBe(false);
  expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 10 });
  expect(result.text).toContain("Completed alpha evidence");
  expect(result.text).toContain("Completed beta evidence");
  expect(result.text).toContain("Partial result");
  expect(result.tree.totalAgents).toBe(2);
});

it("a failing presentation observer cannot erase paid work on cancellation", async () => {
  const controller = new AbortController(), held = gate(), finished = gate();
  let finals = 0;
  const provider: ModelProvider = { id: "retained-observer", supports: ["text"], generate: async () => ({
    content: '["alpha","wait"]', usage: { inputTokens: 19, outputTokens: 3 },
  }) };
  const pending = runElasticSocietyChatTurn({ text: "Compare findings", provider, signal: controller.signal,
    memberRunner: async ({ unit, signal }) => {
      if (unit.subtask === "wait") { await waitForAbort(signal, held); return "late"; }
      return "Completed alpha evidence.";
    }, onEvent: (event) => {
      if (event.kind === "agent.end" && event.ok) finished.resolve();
      if (event.kind === "final" && ++finals === 1) throw new Error("presentation observer unavailable");
    } });
  await Promise.all([held.promise, finished.promise]);
  controller.abort();
  const result = await pending;
  expect(result.deliverable).toBe(false);
  expect(result.usage).toEqual({ inputTokens: 19, outputTokens: 3 });
  expect(result.text).toContain("Completed alpha evidence");
  expect(result.tree.totalAgents).toBe(2);
});

it("the real member consumes the exact captured delegated view even when the active turn changes", async () => {
  let physicalReads = 0;
  const probe = defineTool({ name: "probe_read", description: "Read fixture", inputSchema: { type: "object" },
    // A read tool defined in code: a member takes its read-only claim; a bare claim would not count.
    annotations: { readOnly: true, provenance: { kind: "local", source: "elastic-bound-retention.test" } }, execute: () => { physicalReads += 1; return "observed"; } });
  const provider: ModelProvider = { id: "captured-member-budget", supports: ["text"], generate: async (request) => {
    if (request.agent.id === "elastic-decomposer") return { content: '["Read the evidence"]' };
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) return { content: "Bounded evidence collected." };
    return { content: "Reading", toolCalls: Array.from({ length: 25 }, (_, index) => ({ id: `read-${index}`, name: probe.name, arguments: {} })) };
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(probe) });
  const originalTurn = createTurnToolCallBudget(32); originalTurn.claim(2);
  let activeTurn = originalTurn, captured: RuntimeToolCallBudget | undefined, getterCalls = 0;
  const autonomy = createChatAutonomyTools({ provider,
    onSocietyTree: async () => { throw new Error("display connection unavailable"); },
    getElasticToolCallBudget: () => { getterCalls += 1; captured = delegatedToolCallBudget(activeTurn); return captured; },
    createElasticMemberRunner: (hooks) => {
      expect(hooks?.toolCallBudget).toBe(captured);
      activeTurn = createTurnToolCallBudget(32);
      return createToolCapableElasticMemberRunner({ runtime,
        baseAgent: { id: "parent", name: "Parent", model: provider.id, instructions: "Read evidence.", tools: [probe.name] },
        tools: [probe], sessionId: "retained-budget", workspaceId: "fixture",
        ...(hooks?.toolCallBudget !== undefined ? { toolCallBudget: hooks.toolCallBudget } : {}) });
    } });
  autonomy.attachBackgroundRuntime({ getBackgroundTasks: () => [], startBackgroundTaskFromTool: async () => ({ ok: false }),
    waitForRunningBackgroundTasks: async () => {}, prepareMergeTask: () => ({ id: "missing" }),
    recordTaskTreeNodeArtifact: async (input) => ({ ok: true, status: input.status ?? "failed", taskId: "bg-fixture", artifactId: "fixture" }) });
  const dispatch = { ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL, planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree", task: "Read evidence", rationale: "Independent integration", nodes: [{ id: "integrate", title: "Integrate",
      role: "integrator", lane: "society", objective: "Read evidence", dependsOn: [], successCriteria: ["Bounded report"], expectedEvidence: ["Read result"] }] };
  const result = await autonomy.tools.find((tool) => tool.name === "run_task_tree_elastic")!.execute({ dispatch }, {} as never);
  expect(result).toMatchObject({ ok: true, executes: true });
  expect(getterCalls).toBe(1);
  expect(physicalReads).toBe(22);
  expect(originalTurn.snapshot()).toEqual({ limit: 32, admitted: 24, remaining: 8, deniedResultCount: 3 });
  expect(activeTurn.snapshot()).toEqual({ limit: 32, admitted: 0, remaining: 32, deniedResultCount: 0 });
});

it.each(["verifier", "contribution"])("retains usage and findings when cancellation interrupts the brain %s stage", async (stage) => {
  const controller = new AbortController(), held = gate(), release = gate();
  let contributions = 0;
  const provider: ModelProvider = { id: "retained-brain", supports: ["text"], generate: async () => ({
    content: '["Inspect evidence"]', usage: { inputTokens: 29, outputTokens: 5 },
  }) };
  const pending = runElasticSocietyChatTurn({ text: "Review evidence", provider, signal: controller.signal,
    memberRunner: async () => "Completed measured evidence finding.",
    brain: { dir: "fixture", shared: false, recall: async () => EMPTY_BRAIN_RECALL, contribute: async () => {
      contributions += 1; held.resolve(); await release.promise; return { written: false, reason: "fixture records no memory" };
    } }, verifyNode: async () => {
      if (stage === "verifier") { held.resolve(); await release.promise; }
      return { ok: true, reason: "Controlled verification callback completed" };
    } });
  try {
    await held.promise;
    controller.abort();
    const result = await pending;
    expect(result.deliverable).toBe(false);
    expect(result.usage).toEqual({ inputTokens: 29, outputTokens: 5 });
    expect(result.text).toContain("Completed measured evidence finding");
    expect(result.text).toContain("Partial result");
    expect(result.tree.totalAgents).toBe(1);
    expect(contributions).toBe(stage === "verifier" ? 0 : 1);
  } finally { release.resolve(); await pending; }
});
