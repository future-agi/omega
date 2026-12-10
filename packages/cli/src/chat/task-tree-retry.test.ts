import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, InMemoryDurableRunStore, InMemoryMemoryStore, type AgentSpec, type JsonObject, type ModelProvider } from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { createTaskTreeAdvanceTool } from "./task-tree-advance-tool.js";
import { inspectTaskTreeStatus } from "./task-tree-status-tool.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import { buildTeamArtifactProtocol, formatBackgroundTasks, type ChatBackgroundTask, type ChatTeamProtocol } from "./background-tasks.js";
import { taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const inspect: ChatTaskPlanNode = { id: "inspect", title: "Inspect", objective: "Inspect workspace", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: ["Gather evidence"], expectedEvidence: ["Findings"] };
const decide: ChatTaskPlanNode = { ...inspect, id: "decide", title: "Decide", objective: "Decide from findings", role: "owner", lane: "direct", dependsOn: ["inspect"] };
const dependent: ChatTaskPlanNode = { ...decide, id: "conclude", dependsOn: ["decide"] };
const unrelated: ChatTaskPlanNode = { ...inspect, id: "unrelated", lane: "coder", role: "coder" };
const rootTask = "Evaluate the workspace";
function decision(node = decide) { return JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status: "complete", decision: "The evidence shows a bounded result.", evidenceUsed: node.dependsOn.map((nodeId) => ({ nodeId, summary: "Completed evidence." })), remainingRisks: [], nextActions: [] }); }

async function fixture(lane: "direct" | "elastic" | "society" = "direct") {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-node-retry-")); roots.push(workspaceRoot);
  const provider: ModelProvider = { id: "node-retry", supports: ["text"], generate: async () => ({ content: "unused" }) };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [] });
  const store = new InMemoryDurableRunStore();
  const agent: AgentSpec = { id: "chat", name: "Chat", model: provider.id, instructions: "Fixture" };
  const record = await store.create({ agent, input: { input: "", sessionId: "node-retry" } });
  const runtime = await createChatBackgroundRuntime({ browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [], io: { stdout: { write: () => true } }, isTty: false, json: false,
    sessionStore: store, sessionRecord: record, sessionId: "node-retry", projectId: "fixture", workspaceRoot,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], subagents: [], sleep: async () => {} });
  await runtime.recordTaskTreeNodeArtifact({ source: "task_tree_direct", rootTask, node: inspect, prompt: "inspect", result: { text: "Evidence collected" }, status: "done" });
  const retryNode = { ...decide, lane: lane === "direct" ? "direct" as const : "society" as const };
  const failed = await runtime.recordTaskTreeNodeArtifact({ source: `task_tree_${lane}`, rootTask, node: retryNode, prompt: "decide", result: { text: "I will inspect first", completion: "invalid" }, status: "failed", error: "invalid_decision" });
  const dispatch = { task: rootTask, nodes: [inspect, retryNode, dependent, unrelated] };
  const receipt = { ...dispatch, protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree" } as unknown as JsonObject;
  return { runtime, failed, dispatch, receipt, store, record };
}

describe("explicit failed task-tree artifact retry", () => {
  it.each(["direct", "elastic", "society"] as const)("offers the original-dispatch retry instead of refused resume/merge for a failed %s artifact", async (lane) => {
    const f = await fixture(lane);
    const failed = f.runtime.tasks[1]!;
    const listed = JSON.parse(formatBackgroundTasks(f.runtime.tasks, true)) as { team: ChatTeamProtocol };
    const commands = listed.team.tasks.find((task) => task.id === failed.id)!.commands;
    expect(commands).toEqual({
      inspect: `/task ${failed.id}`,
      retry: `ask to run advance_task_tree with the original dispatch receipt and retryTaskId ${JSON.stringify(failed.id)}`,
    });
    expect(buildTeamArtifactProtocol(failed, failed.artifact!).task.commands).toEqual(commands);
    expect(formatBackgroundTasks(f.runtime.tasks, false)).toContain(commands.retry);
    expect(JSON.parse(await f.runtime.resumeBackgroundTask(failed.id, true))).toMatchObject({ resumeTask: { ok: false, reason: "not_resumable" } });
    expect(f.runtime.prepareMergeTask(failed.id)).not.toHaveProperty("prompt");
    expect(f.runtime.tasks[1]).toBe(failed);
    expect(failed.status).toBe("failed");
  });

  it("reruns only the failed direct node and appends a completed receipt without rewriting failure", async () => {
    const f = await fixture();
    expect(formatBackgroundTasks(f.runtime.tasks, false)).toContain('retryTaskId "bg-2"');
    expect(formatBackgroundTasks(f.runtime.tasks, false)).not.toContain('/resume-task bg-2');
    const original = JSON.stringify(f.runtime.tasks[1]);
    const calls: string[] = [];
    const tool = createTaskTreeAdvanceTool({ getTasks: () => f.runtime.tasks, resolveDispatch: () => f.receipt,
      start: () => { calls.push("unrelated-background"); return { ok: false, reason: "unexpected" }; },
      runDirect: (input) => { calls.push(input.node.id); return { completion: "complete", text: decision(input.node) }; },
      runElastic: () => ({ text: "unexpected" }), delegate: () => ({ ok: false }), recordArtifact: f.runtime.recordTaskTreeNodeArtifact });
    const result = await tool.execute({ latest: true, retryTaskId: f.failed.taskId! }, {} as never);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, phase: "direct", retry: { previousTaskId: f.failed.taskId, nodeId: "decide" } });
    expect(calls).toEqual(["decide"]);
    expect(JSON.stringify(f.runtime.tasks[1])).toBe(original);
    expect(f.runtime.tasks).toHaveLength(3);
    expect(f.runtime.tasks[2]).toMatchObject({ status: "done", origin: { node: { id: "decide" } } });
    expect(f.runtime.prepareMergeTask(f.failed.taskId!)).not.toHaveProperty("prompt");
    expect(await tool.execute({ latest: true, retryTaskId: f.failed.taskId! }, {} as never)).toMatchObject({ ok: false, result: { reason: "retry_node_already_done" } });
    const restored = restoreBackgroundTaskRecords((await f.store.get(f.record.id))!);
    expect(restored.map((task) => task.status)).toEqual(["done", "failed", "done"]);
    expect(inspectTaskTreeStatus({ dispatch: f.dispatch, tasks: restored.map((task) => ({ ...task, promise: Promise.resolve() })) }).readyDirectNodes.map((node) => node.id)).toContain("conclude");
  });

  it.each(["elastic", "society"] as const)("preserves the original %s lane even when another route is requested", async (lane) => {
    const f = await fixture(lane); const calls: string[] = [];
    const tool = createTaskTreeAdvanceTool({ getTasks: () => f.runtime.tasks, resolveDispatch: () => f.receipt,
      start: () => { throw new Error("Unrelated node started"); },
      runDirect: () => { throw new Error("Wrong direct lane"); },
      runElastic: () => { calls.push("elastic"); return { deliverable: true, text: "Accepted synthesis" }; },
      delegate: () => { calls.push("society"); return { ok: true, deliverable: true, text: "Accepted synthesis" }; },
      recordArtifact: f.runtime.recordTaskTreeNodeArtifact });
    expect(await tool.execute({ latest: true, retryTaskId: f.failed.taskId!, route: "direct" }, {} as never)).toMatchObject({ ok: true, phase: lane });
    expect(calls).toEqual([lane]);
    expect(f.runtime.tasks.map((task) => task.status)).toEqual(["done", "failed", "done"]);
  });

  it.each(["done", "running", "wrong-root", "changed-node", "background", "no-artifact", "failed-dependency", "superseded"])("refuses %s without executing a runner", async (scenario) => {
    const f = await fixture(); let tasks: ChatBackgroundTask[] = [...f.runtime.tasks];
    const failed = tasks[1]!;
    const reasons: Record<string, string> = { done: "retry_task_not_failed", running: "retry_task_not_failed",
      "wrong-root": "retry_root_mismatch", "changed-node": "retry_node_mismatch", background: "retry_lane_not_supported",
      "no-artifact": "retry_requires_task_tree_artifact", "failed-dependency": "dependency_failed", superseded: "retry_attempt_superseded" };
    if (scenario === "done" || scenario === "running") tasks[1] = { ...failed, status: scenario };
    if (scenario === "wrong-root") tasks[1] = { ...failed, origin: { ...failed.origin!, rootTask: "Different root" } };
    if (scenario === "changed-node") tasks[1] = { ...failed, task: "Changed objective" };
    if (scenario === "background") tasks[1] = { ...failed, target: "researcher" };
    if (scenario === "no-artifact") { const { artifact: _artifact, ...rest } = failed; tasks[1] = rest; }
    if (scenario === "failed-dependency") tasks[0] = { ...tasks[0]!, status: "failed" };
    if (scenario === "superseded") tasks.push({ ...failed, id: "bg-newer" });
    const unexpected = () => { throw new Error("Retry refusal executed work"); };
    const tool = createTaskTreeAdvanceTool({ getTasks: () => tasks, resolveDispatch: () => f.receipt,
      start: unexpected, runDirect: unexpected, runElastic: unexpected, delegate: unexpected, recordArtifact: unexpected });
    expect(await tool.execute({ latest: true, retryTaskId: f.failed.taskId! }, {} as never)).toMatchObject({ ok: false, executes: false,
      result: { reason: reasons[scenario] } });
    expect(f.runtime.tasks).toHaveLength(2);
  });

  it("excludes simultaneous retries across tool instances and releases the guard after failure", async () => {
    const f = await fixture(); let release!: () => void; let entered!: () => void; let calls = 0;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const makeTool = () => createTaskTreeAdvanceTool({ getTasks: () => f.runtime.tasks, resolveDispatch: () => f.receipt,
      start: () => { throw new Error("Unrelated background work"); },
      runDirect: async () => { calls++; entered(); await pending; return { completion: "invalid", reason: "still_incomplete", text: "Partial" }; },
      runElastic: () => { throw new Error("Wrong lane"); }, delegate: () => ({ ok: false }), recordArtifact: f.runtime.recordTaskTreeNodeArtifact });
    const first = makeTool().execute({ latest: true, retryTaskId: f.failed.taskId! }, {} as never);
    await started;
    expect(await makeTool().execute({ latest: true, retryTaskId: f.failed.taskId! }, {} as never)).toMatchObject({ ok: false, result: { reason: "retry_node_already_running" } });
    release(); expect(await first).toMatchObject({ ok: false }); expect(calls).toBe(1);
    const latest = f.runtime.tasks.at(-1)!;
    expect(latest.status).toBe("failed");
    expect(taskTreeEvidenceForRoot(f.runtime.tasks, rootTask).get("decide")?.taskId).toBe(latest.id);
    expect(await makeTool().execute({ latest: true, retryTaskId: latest.id }, {} as never)).toMatchObject({ ok: false, phase: "direct" });
    expect(calls).toBe(2); expect(f.runtime.tasks).toHaveLength(4);
  });
});
