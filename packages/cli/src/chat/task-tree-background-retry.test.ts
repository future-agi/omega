import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, defineTool, FileDurableRunStore, InMemoryMemoryStore, type AgentSpec, type JsonObject, type ModelProvider, type ModelResponse } from "@omega/core";
import { createChatBackgroundRuntime, type ChatBackgroundRuntime } from "./background-runtime.js";
import { createTaskTreeAdvanceTool } from "./task-tree-advance-tool.js";
import { nodeBackgroundTask, originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import { persistTaskTreeReceipts, restoreBackgroundTaskRecords, restoreTaskTreeReceipts } from "./session-controls.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import { formatBackgroundTasks, type ChatBackgroundTask } from "./background-tasks.js";
import { createBackgroundTaskTool } from "./background-task-tool.js";
import { taskTreeStatusResult } from "./task-tree-status/receipts.js";
import { inspectTaskTreeStatus } from "./task-tree-status-tool.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const rootTask = "Inspect the workspace evidence and give a review.";
const audit: ChatTaskPlanNode = { id: "audit", title: "Audit", objective: "Inspect the evidence.", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Evidence inspected"], expectedEvidence: ["Finding"] };
const review: ChatTaskPlanNode = { id: "review", title: "Review", objective: "Review the existing evidence.", role: "critic", lane: "researcher", dependsOn: ["audit"], successCriteria: Array.from({ length: 10 }, (_, i) => `Criterion ${i}`), expectedEvidence: Array.from({ length: 10 }, (_, i) => `Evidence ${i}`) };
const conclude: ChatTaskPlanNode = { ...audit, id: "conclude", role: "owner", lane: "direct", dependsOn: ["review"] };

async function fixture(lane: "researcher" | "coder" = "researcher", trailingEvidence = false) {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-background-node-retry-")); roots.push(workspaceRoot);
  let fail = false;
  let executions = 0;
  let providerCalls = 0;
  let hold: Promise<void> | undefined;
  let budget: ReturnType<typeof createTurnToolCallBudget> | undefined = createTurnToolCallBudget(32);
  let budgetReads = 0;
  const probe = defineTool({ name: "inspect_evidence", description: "Read a synthetic evidence record", inputSchema: { type: "object" }, annotations: { readOnly: true }, execute: () => { executions++; return { ok: true }; } });
  const provider: ModelProvider = { id: "background-retry", supports: ["text"], generate: async (request): Promise<ModelResponse> => {
    providerCalls++;
    if (!request.messages.some((message) => message.role === "tool")) return { content: "Inspect evidence", toolCalls: [{ id: "call-0", name: probe.name, arguments: {} }] };
    if (hold !== undefined) await hold;
    if (fail) throw new Error("Executed inspection could not complete its verification");
    return { content: "The evidence supports this reviewable finding." };
  } };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [probe] });
  const storePath = path.join(workspaceRoot, "session.json");
  const store = new FileDurableRunStore(storePath);
  const agent: AgentSpec = { id: "chat", name: "Chat", model: provider.id, instructions: "Inspect evidence", tools: [probe.name] };
  const record = await store.create({ agent, input: { input: rootTask, sessionId: "background-retry" } });
  const node = { ...review, lane, ...(trailingEvidence ? { expectedEvidence: ["Final evidence with intentional trailing whitespace \n"] } : {}) };
  const dispatch = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task: rootTask, nodes: [audit, node, conclude] } as unknown as JsonObject;
  await persistTaskTreeReceipts(store, record.id, [{ id: "original-dispatch", protocol: "omega-chat-task-tree-receipt/v0", tool: "run_task_tree", createdAt: new Date().toISOString(), turn: 1, task: rootTask, nodeCount: 3, receipt: dispatch }]);
  const options = { browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [probe], io: { stdout: { write: () => true } }, isTty: false, json: false, sessionStore: store, sessionRecord: record, sessionId: "background-retry", projectId: "test", workspaceRoot,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], getToolCallBudget: () => { budgetReads++; return budget; }, maxRetries: 0, sleep: async () => {} };
  const runtime = await createChatBackgroundRuntime(options);
  const start = (selected: ChatTaskPlanNode) => runtime.startBackgroundTaskFromTool({ agentId: selected.lane, task: nodeBackgroundTask(rootTask, selected), origin: originForTaskPlanNode(rootTask, selected) });
  await start(audit); await runtime.tasks[0]!.promise;
  fail = true;
  await start(node); await runtime.tasks[1]!.promise;
  expect(runtime.tasks.map((task) => task.status)).toEqual(["done", "failed"]);
  expect(runtime.tasks[1]!.executionReceipt).toMatchObject({ settled: true, observedResults: 1 });
  expect(runtime.tasks[1]!.artifact).toBeUndefined();
  fail = false;
  const reopen = async () => {
    const nextStore = new FileDurableRunStore(storePath);
    return createChatBackgroundRuntime({ ...options, sessionStore: nextStore, sessionRecord: (await nextStore.get(record.id))! });
  };
  const makeTool = (current: ChatBackgroundRuntime, tasks: readonly ChatBackgroundTask[] = current.tasks) => createTaskTreeAdvanceTool({ getTasks: () => tasks,
    resolveDispatch: () => dispatch, start: current.startBackgroundTaskFromTool,
    runDirect: () => { throw new Error("Unrelated direct execution"); }, runElastic: () => { throw new Error("Wrong elastic lane"); }, delegate: () => { throw new Error("Wrong society lane"); } });
  return { runtime, dispatch, node, record, storePath, reopen, makeTool,
    metrics: () => ({ executions, providerCalls, budgetReads }), setHold: (value: Promise<void> | undefined) => { hold = value; },
    freshTurn: () => (budget = createTurnToolCallBudget(32)), clearTurn: () => { budget = undefined; }, budget: () => budget };
}

describe("governed ordinary task-tree retries", () => {
  it.each(["researcher", "coder"] as const)("reopens and retries a failed %s without rewriting either original lane", async (lane) => {
    const f = await fixture(lane); const runtime = await f.reopen();
    const originals = runtime.tasks.map((task) => JSON.stringify(task));
    const saved = await new FileDurableRunStore(f.storePath).get(f.record.id);
    const receipts = JSON.stringify(restoreTaskTreeReceipts(saved!));
    const turn = f.freshTurn();
    const out = await f.makeTool(runtime).execute({ receiptId: "original-dispatch", retryTaskId: "bg-2", route: "elastic" }, {} as never);
    expect(out).toMatchObject({ ok: true, executes: true, phase: "background", retry: { previousTaskId: "bg-2", nodeId: "review", route: "background" } });
    expect(runtime.tasks).toHaveLength(3); await runtime.tasks[2]!.promise;
    expect(runtime.tasks.slice(0, 2).map((task) => JSON.stringify(task))).toEqual(originals);
    // F-TREE-08: the fixture's node is a critic, so on the coder lane it runs (and retries) as the read-only researcher.
    expect(runtime.tasks[2]).toMatchObject({ id: "bg-3", target: "researcher", status: "done", task: runtime.tasks[1]!.task, origin: runtime.tasks[1]!.origin, artifact: { executionStatus: "done" } });
    expect(turn.snapshot()).toMatchObject({ admitted: 1, remaining: 31 });
    const final = (await new FileDurableRunStore(f.storePath).get(f.record.id))!;
    expect(restoreBackgroundTaskRecords(final).map((task) => task.status)).toEqual(["done", "failed", "done"]);
    expect(JSON.stringify(restoreTaskTreeReceipts(final))).toBe(receipts);
    expect(inspectTaskTreeStatus({ dispatch: { task: rootTask, nodes: [audit, f.node, conclude] }, tasks: runtime.tasks }).readyDirectNodes.map((node) => node.id)).toContain("conclude");
    expect(runtime.prepareMergeTask("bg-2")).not.toHaveProperty("prompt");
  });

  it("preserves the canonical task producer's trailing evidence through start, reopen, and retry", async () => {
    const f = await fixture("researcher", true); const runtime = await f.reopen(); f.freshTurn();
    expect(runtime.tasks[1]!.task).toBe(nodeBackgroundTask(rootTask, f.node));
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: true });
    await runtime.tasks.at(-1)!.promise;
    expect(runtime.tasks.at(-1)!.task).toBe(nodeBackgroundTask(rootTask, f.node));
  });

  it("executes the retry through an approved real parent tool call and the same fresh32 ledger", async () => {
    const f = await fixture(); const runtime = await f.reopen(); const turn = f.freshTurn();
    const tool = f.makeTool(runtime); let approvals = 0;
    const provider: ModelProvider = { id: "parent", supports: ["text"], generate: async (request) => request.messages.some((message) => message.role === "tool")
      ? { content: "The retry was admitted; inspect its result before completing the tree." }
      : { content: "Retry the failed original node", toolCalls: [{ id: "retry", name: tool.name, arguments: { receiptId: "original-dispatch", retryTaskId: "bg-2" } }] } };
    const app = createOmega({ providers: [provider], tools: [tool], approveTool: () => { approvals++; return { approved: true }; }, approvalRiskThreshold: "high" });
    await app.runtime.run({ id: "parent", name: "Parent", model: provider.id, instructions: "Continue the original tree", tools: [tool.name] }, { input: "Continue the original saved task tree." }, { toolCallBudget: turn });
    expect(runtime.tasks).toHaveLength(3); await runtime.tasks[2]!.promise;
    expect(approvals).toBe(1);
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 2, remaining: 30, deniedResultCount: 0 });
    expect(runtime.tasks[2]!.executionReceipt).toMatchObject({ launchBudget: { limit: 32, admitted: 1 }, settledBudget: { admitted: 2 } });
  });

  it("refuses a child at the actual parent call28 checkpoint with only reserved four remaining", async () => {
    const f = await fixture(); const runtime = await f.reopen(); const turn = f.freshTurn();
    const retry = f.makeTool(runtime); let reads = 0; let approvals = 0; const results: unknown[] = [];
    const parentRead = defineTool({ name: "parent_read", description: "Read synthetic parent evidence", inputSchema: { type: "object" }, annotations: { readOnly: true }, execute: () => { reads++; return { ok: true }; } });
    const provider: ModelProvider = { id: "parent-reserve", supports: ["text"], generate: async (request) => {
      const toolResults = request.messages.filter((message) => message.role === "tool");
      if (toolResults.length === 0) return { content: "Inspect evidence", toolCalls: Array.from({ length: 27 }, (_, index) => ({ id: `read-${index}`, name: parentRead.name, arguments: {} })) };
      if (toolResults.length === 27) return { content: "Retry the original failed node", toolCalls: [{ id: "retry", name: retry.name, arguments: { receiptId: "original-dispatch", retryTaskId: "bg-2" } }] };
      return { content: "The delegated allowance is exhausted; continue in a new user turn." };
    } };
    const app = createOmega({ providers: [provider], tools: [retry, parentRead], approveTool: () => { approvals++; return { approved: true }; } });
    const before = f.metrics();
    await app.runtime.run({ id: "parent-reserve", name: "Parent", model: provider.id, instructions: "Continue the original tree", tools: [retry.name, parentRead.name] }, { input: "Continue the saved tree." }, { toolCallBudget: turn, onToolResult: (result) => { if (result.name === retry.name) results.push(result.content); } });
    expect(reads).toBe(27); expect(approvals).toBe(1);
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 28, remaining: 4, deniedResultCount: 0 });
    expect(runtime.tasks).toHaveLength(2); expect(f.metrics().providerCalls).toBe(before.providerCalls);
    expect(JSON.stringify(results)).toContain("tool_budget_exhausted");
  });

  it.each([24, 28, 32])("refuses zero delegated allowance at %s/32 before allocating a task or invoking the provider", async (admitted) => {
    const f = await fixture(); const runtime = await f.reopen(); const turn = f.freshTurn(); turn.claim(admitted);
    const before = f.metrics(); const original = JSON.stringify(runtime.tasks);
    const out = await f.makeTool(runtime).execute({ receiptId: "original-dispatch", retryTaskId: "bg-2" }, {} as never);
    expect(out).toMatchObject({ executes: false, result: { startedCount: 0 } });
    expect(JSON.stringify(out)).toContain("tool_budget_exhausted");
    expect(JSON.stringify(runtime.tasks)).toBe(original);
    expect(f.metrics().providerCalls).toBe(before.providerCalls);
    expect(turn.snapshot()).toEqual({ limit: 32, admitted, remaining: 32 - admitted, deniedResultCount: 0 });
    f.freshTurn();
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: true });
    await runtime.tasks.at(-1)!.promise;
    expect(runtime.tasks.at(-1)!.id).toBe("bg-3");
  });

  it("requires an active parent turn and captures its exact delegated view once", async () => {
    const f = await fixture(); const runtime = await f.reopen(); f.clearTurn();
    const before = f.metrics();
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: false });
    expect(runtime.tasks).toHaveLength(2); expect(f.metrics().providerCalls).toBe(before.providerCalls);
    const turn = f.freshTurn(); const reserved = turn.withReservedRemaining.bind(turn);
    let delegatedViews = 0; let zeroClaims = 0; let positiveClaims = 0;
    turn.withReservedRemaining = (reserve) => {
      delegatedViews++; const view = reserved(reserve);
      return { claim: (requested) => { requested === 0 ? zeroClaims++ : positiveClaims++; return view.claim(requested); } };
    };
    const reads = f.metrics().budgetReads;
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: true });
    await runtime.tasks.at(-1)!.promise;
    expect(f.metrics().budgetReads - reads).toBe(1);
    expect({ delegatedViews, zeroClaims, positiveClaims }).toEqual({ delegatedViews: 1, zeroClaims: 1, positiveClaims: 1 });
    expect(turn.snapshot()).toEqual({ limit: 32, admitted: 1, remaining: 31, deniedResultCount: 0 });
  });

  it.each(["dependency-failed", "native-done", "changed-origin", "unsettled"])("rechecks %s in the native runtime after a stale tool snapshot", async (reason) => {
    const f = await fixture(); const runtime = await f.reopen(); f.freshTurn();
    const snapshot = runtime.tasks.map((task) => ({ ...task }));
    if (reason === "dependency-failed") runtime.tasks[0]!.status = "failed";
    if (reason === "native-done") runtime.tasks[1]!.status = "done";
    if (reason === "changed-origin") runtime.tasks[1]!.origin = { ...runtime.tasks[1]!.origin!, rootTask: "Different native root" };
    if (reason === "unsettled") runtime.tasks[1]!.executionReceipt = { ...runtime.tasks[1]!.executionReceipt!, settled: false };
    const before = f.metrics();
    expect(await f.makeTool(runtime, snapshot).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: false });
    expect(runtime.tasks).toHaveLength(2); expect(f.metrics()).toEqual(before);
  });

  it("does not let public start input forge host retry or task-tree lineage", async () => {
    const seen: unknown[] = [];
    const tool = createBackgroundTaskTool((spec) => { seen.push(spec); return { ok: false, reason: "inspection_only" }; });
    expect(tool.inputSchema).toMatchObject({ additionalProperties: false });
    await tool.execute({ agent: "researcher", task: "Inspect", retryOfTaskId: "bg-2", origin: originForTaskPlanNode(rootTask, review) } as unknown as JsonObject, {} as never);
    expect(seen).toEqual([{ agentId: "researcher", task: "Inspect" }]);
  });

  it("keeps a running retry on its captured ledger and rejects duplicate attempts across tools", async () => {
    const f = await fixture(); const runtime = await f.reopen(); const turn = f.freshTurn();
    let release!: () => void; f.setHold(new Promise<void>((resolve) => { release = resolve; }));
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ executes: true });
    expect(await f.makeTool(runtime).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ ok: false, result: { reason: "retry_node_already_running" } });
    const nextTurn = f.freshTurn(); release(); await runtime.tasks.at(-1)!.promise;
    expect(turn.snapshot().admitted).toBe(1); expect(nextTurn.snapshot().admitted).toBe(0);
    expect(runtime.tasks.map((task) => task.status)).toEqual(["done", "failed", "done"]);
  });

  it.each(["no-origin", "wrong-root", "changed-objective", "changed-ninth", "wrong-agent", "missing-receipt", "unsettled", "done", "running", "dependency-failed", "superseded"])("refuses %s without executing", async (reason) => {
    const f = await fixture(); const runtime = await f.reopen(); f.freshTurn();
    const tasks = runtime.tasks.map((task) => ({ ...task })); const failed = tasks[1]!;
    if (reason === "no-origin") delete failed.origin;
    if (reason === "wrong-root") failed.origin = { ...failed.origin!, rootTask: "Different task" };
    if (reason === "changed-objective") failed.task += " changed";
    if (reason === "changed-ninth") failed.origin = { ...failed.origin!, node: { ...failed.origin!.node, successCriteria: failed.origin!.node.successCriteria.map((value, index) => index === 8 ? "Changed" : value) } };
    if (reason === "wrong-agent") failed.target = "coder";
    if (reason === "missing-receipt") delete failed.executionReceipt;
    if (reason === "unsettled") failed.executionReceipt = { ...failed.executionReceipt!, settled: false };
    if (reason === "done" || reason === "running") failed.status = reason;
    if (reason === "dependency-failed") tasks[0]!.status = "failed";
    if (reason === "superseded") tasks.push({ ...failed, id: "newer-failed" });
    const before = f.metrics();
    expect(await f.makeTool(runtime, tasks).execute({ latest: true, retryTaskId: "bg-2" }, {} as never)).toMatchObject({ ok: false, executes: false });
    expect(runtime.tasks).toHaveLength(2); expect(f.metrics()).toEqual(before);
  });

  it("retries a lane the operator cancelled so its dependents are not dependency_failed forever", async () => {
    const f = await fixture(); const runtime = await f.reopen();
    const cancelled = runtime.tasks[1]!;
    // The shape cancelBackgroundTask leaves once the aborted run settles.
    cancelled.status = "cancelled";
    cancelled.error = "cancelled by operator";
    const dispatch = { task: rootTask, nodes: [audit, f.node, conclude] };
    const before = inspectTaskTreeStatus({ dispatch, tasks: runtime.tasks });
    expect(before.nodes.find((node) => node.id === "conclude")?.reason).toBe("dependency_failed");
    expect(taskTreeStatusResult({ request: { dispatch, waitMs: 0 }, status: before }).nextActions)
      .toEqual(expect.arrayContaining([expect.stringContaining('retryTaskId "bg-2"')]));

    f.freshTurn();
    const out = await f.makeTool(runtime).execute({ receiptId: "original-dispatch", retryTaskId: "bg-2" }, {} as never);
    expect(out).toMatchObject({ ok: true, executes: true, phase: "background", retry: { previousTaskId: "bg-2", nodeId: "review" } });
    await runtime.tasks[2]!.promise;
    expect(runtime.tasks.map((task) => task.status)).toEqual(["done", "cancelled", "done"]);
    expect(inspectTaskTreeStatus({ dispatch, tasks: runtime.tasks }).readyDirectNodes.map((node) => node.id)).toContain("conclude");
  });

  it("retries a stale lane the operator cancelled, which has no run left to settle its receipt", async () => {
    const f = await fixture(); const runtime = await f.reopen();
    const stale = runtime.tasks[1]!;
    // A lane still running when its session exited restores as stale with an unsettled receipt; no
    // run exists in this process, so cancelling it is the last thing that happens to it.
    stale.status = "stale";
    delete stale.completedAt;
    delete stale.error;
    stale.executionReceipt = { ...stale.executionReceipt!, settled: false };
    await runtime.cancelBackgroundTask("bg-2", false);
    expect(stale).toMatchObject({ status: "cancelled", error: "cancelled by operator", executionReceipt: { settled: true } });

    const dispatch = { task: rootTask, nodes: [audit, f.node, conclude] };
    expect(taskTreeStatusResult({ request: { dispatch, waitMs: 0 }, status: inspectTaskTreeStatus({ dispatch, tasks: runtime.tasks }) }).nextActions)
      .toEqual(expect.arrayContaining([expect.stringContaining("runs only the failed or cancelled node")]));
    f.freshTurn();
    const out = await f.makeTool(runtime).execute({ receiptId: "original-dispatch", retryTaskId: "bg-2" }, {} as never);
    expect(out).toMatchObject({ ok: true, executes: true, phase: "background", retry: { previousTaskId: "bg-2", nodeId: "review" } });
    await runtime.tasks[2]!.promise;
    expect(runtime.tasks.map((task) => task.status)).toEqual(["done", "cancelled", "done"]);
  });

  it("advertises the governed original-receipt retry for a settled failed ordinary lane", async () => {
    const f = await fixture();
    expect(JSON.stringify(JSON.parse(formatBackgroundTasks(f.runtime.tasks, true)))).toContain('retryTaskId');
    expect(formatBackgroundTasks(f.runtime.tasks, false)).not.toContain('/resume-task bg-2');
    const dispatch = { task: rootTask, nodes: [audit, f.node, conclude] };
    const status = inspectTaskTreeStatus({ dispatch, tasks: f.runtime.tasks });
    expect(taskTreeStatusResult({ request: { dispatch, waitMs: 0 }, status }).nextActions).toEqual(expect.arrayContaining([expect.stringContaining('retryTaskId "bg-2"')]));
    delete f.runtime.tasks[1]!.executionReceipt;
    const noReceipt = inspectTaskTreeStatus({ dispatch, tasks: f.runtime.tasks });
    expect(JSON.stringify(taskTreeStatusResult({ request: { dispatch, waitMs: 0 }, status: noReceipt }).nextActions)).not.toContain('retryTaskId');
  });
});
