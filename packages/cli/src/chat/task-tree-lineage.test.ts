import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmega, FileDurableRunStore, InMemoryMemoryStore, type AgentSpec, type JsonObject, type ModelProvider } from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { runTaskTree } from "./task-tree-run/run.js";
import { parseTaskTreeDispatchReceipt } from "./task-tree-continuation/input.js";
import { prepareTaskTreeRetry } from "./task-tree-retry.js";
import { createTaskTreeAdvanceTool } from "./task-tree-advance-tool.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { parseBackgroundTaskOrigin } from "./background-task-origin.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import { planChatTaskTree, type ChatTaskPlanNode } from "./task-tree-tool.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// The planner augmentation these tests follow applies only to a request about Omega itself (SURF-01).
const task = "Audit Omega's organism diagnostics and report the evidence.";
const modelNodes = [
  { id: "audit", title: "Audit Organism and Component Status", objective: "Audit organism control plane and memory capabilities.", role: "reviewer", lane: "society", dependsOn: [], successCriteria: ["Retrieve diagnostic evidence.", "Assess wiring and admission."], expectedEvidence: ["Status evidence"] },
  { id: "conclude", title: "Conclude", objective: "Conclude from the audit.", role: "owner", lane: "direct", dependsOn: ["audit"], successCriteria: ["Cite audit"], expectedEvidence: ["Conclusion"] },
];
const environmentSnapshot = [
  "Available Omega capability stack for this organism turn:",
  "- organism control plane: Tools: organism_status.",
  "- task-tree orchestration: Tools: plan_task_tree, advance_task_tree.",
  "- background lanes: Tools: start_background_task.",
  "- society/direct synthesis: Tools: run_task_tree_elastic.",
  "- memory: Tools: memory_recall, memory_store.",
  "- connector app tools: app-specific MCP tools visible. Connectors: fixture (fixture_read).",
  "- scheduling and safety: Tools: schedule_task, safety_status.",
  "- component/release audit: Tools: component_status.",
].join("\n");

async function fixture(options: { readonly longObjective?: boolean } = {}) {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-lineage-")); roots.push(workspaceRoot);
  const provider: ModelProvider = { id: "lineage", supports: ["text"], generate: async () => ({ content: JSON.stringify({ mode: "tree", rationale: "Audit then conclude", nodes: options.longObjective ? modelNodes.map((node, i) => i === 0 ? { ...node, objective: node.objective.padEnd(2000, "x") } : node) : modelNodes }) }) };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [] });
  const storePath = path.join(workspaceRoot, "sessions.json");
  const store = new FileDurableRunStore(storePath);
  const agent: AgentSpec = { id: "chat", name: "Chat", model: provider.id, instructions: "Fixture" };
  const record = await store.create({ agent, input: { input: task, sessionId: "lineage" } });
  const runtimeOptions = { browserOriginPolicy: browserOriginPolicyFromConfig({}), app, provider, memory, tools: [], io: { stdout: { write: () => true } }, isTty: false, json: false,
    sessionStore: store, sessionRecord: record, sessionId: "lineage", projectId: "fixture", workspaceRoot,
    getAgentSpec: () => agent, getHistory: () => [], approvedCommandPrefixes: () => [], subagents: [], sleep: async () => {} };
  const runtime = await createChatBackgroundRuntime(runtimeOptions);
  const calls: string[] = [];
  const result = await runTaskTree({ request: { task, planningIntent: "organism_entry", environmentSnapshot: options.longObjective ? environmentSnapshot.split("\n").map((line) => line.padEnd(350, "x")).join("\n") : environmentSnapshot, waitMs: 0, maxSteps: 1, route: "elastic", nodeId: "audit", maxLaunches: 0, allowedAgents: new Set() },
    provider, getTasks: () => runtime.tasks, start: () => { throw new Error("Unexpected background start"); },
    runElastic: (input) => { calls.push(input.text); return { deliverable: false, text: "Partial diagnostic finding", reason: "bounded_execution_failed" }; },
    delegate: () => { throw new Error("Unexpected society route"); }, recordArtifact: runtime.recordTaskTreeNodeArtifact });
  const nodes = result.dispatch.nodes as unknown as ChatTaskPlanNode[];
  const node = nodes.find((entry) => entry.id === "audit")!;
  const reopen = async () => {
    const nextStore = new FileDurableRunStore(storePath);
    return createChatBackgroundRuntime({ ...runtimeOptions, sessionStore: nextStore, sessionRecord: (await nextStore.get(record.id))! });
  };
  return { runtime, result, node, nodes, calls, storePath, record, reopen };
}

it.each([false, true])("preserves planner augmentation through execution, durable reopen, and explicit retry (long objective=%s)", async (longObjective) => {
  const f = await fixture({ longObjective });
  if (longObjective) expect(f.node.objective.length).toBeGreaterThan(4000);
  expect(f.node.successCriteria.length).toBeGreaterThan(8);
  expect(f.node.expectedEvidence.length).toBeGreaterThan(8);
  expect(f.calls).toHaveLength(1);
  const failed = f.runtime.tasks[0]!;
  expect(failed.status).toBe("failed");
  expect(failed.task).toBe(f.node.objective);
  expect(failed.origin?.node.successCriteria).toEqual(f.node.successCriteria);
  expect(failed.origin?.node.expectedEvidence).toEqual(f.node.expectedEvidence);
  for (const criterion of [...f.node.successCriteria, ...f.node.expectedEvidence]) expect(f.calls[0]).toContain(criterion);
  const restored = restoreBackgroundTaskRecords((await new FileDurableRunStore(f.storePath).get(f.record.id))!);
  expect(restored[0]?.origin).toEqual(failed.origin);
  expect(restored[0]?.task).toBe(f.node.objective);
  const reopened = await f.reopen();
  const tasks = reopened.tasks;
  const original = JSON.stringify(tasks[0]);
  // Use the full published dispatch, as in the existing strong continuation packet check.
  const prepared = prepareTaskTreeRetry({ continuation: { dispatch: { task, nodes: f.nodes }, waitMs: 0, limits: { maxLaunches: 0, allowedAgents: new Set() } }, route: "elastic", retryTaskId: failed.id }, tasks);
  expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
  if (prepared.ok) prepared.release();
  const retryCalls: string[] = [];
  const advance = createTaskTreeAdvanceTool({ getTasks: () => tasks, resolveDispatch: () => f.result.dispatch,
    start: () => { throw new Error("Unexpected background start"); }, runElastic: (input) => { retryCalls.push(input.text); return { deliverable: true, text: "Completed audit" }; },
    delegate: () => ({ ok: false }), recordArtifact: reopened.recordTaskTreeNodeArtifact });
  expect(await advance.execute({ latest: true, retryTaskId: failed.id }, {} as never)).toMatchObject({ ok: true, phase: "elastic" });
  expect(retryCalls).toHaveLength(1);
  expect(JSON.stringify(tasks[0])).toBe(original);
  expect(tasks.map((entry) => entry.status)).toEqual(["failed", "done"]);
});

it("does not infer missing requirements in an already truncated historical origin", async () => {
  const f = await fixture();
  const failed = f.runtime.tasks[0]!;
  const historical = { ...failed, origin: { ...failed.origin!, node: { ...failed.origin!.node, successCriteria: f.node.successCriteria.slice(0, 8), expectedEvidence: f.node.expectedEvidence.slice(0, 8) } } };
  const result = prepareTaskTreeRetry({ continuation: { dispatch: { task, nodes: f.nodes }, waitMs: 0, limits: { maxLaunches: 0, allowedAgents: new Set() } }, route: "elastic", retryTaskId: failed.id }, [historical]);
  expect(result).toMatchObject({ ok: false, result: { reason: "retry_node_mismatch" } });
});

it.each(["successCriteria", "expectedEvidence"] as const)("rejects a changed ninth %s requirement rather than comparing truncated prefixes", async (field) => {
  const f = await fixture();
  const changed = { ...f.result.dispatch, nodes: f.nodes.map((node) => node.id === "audit" ? { ...node, [field]: node[field].map((value, i) => i === 8 ? "Different authority" : value) } : node) } as unknown as JsonObject;
  const tool = createTaskTreeAdvanceTool({ getTasks: () => f.runtime.tasks, resolveDispatch: () => changed,
    start: () => { throw new Error("Unexpected execution"); }, runElastic: () => { throw new Error("Changed node executed"); }, delegate: () => ({ ok: false }) });
  expect(await tool.execute({ latest: true, retryTaskId: f.runtime.tasks[0]!.id }, {} as never)).toMatchObject({ ok: false, result: { reason: "retry_node_mismatch" } });
});

const invalidEvidence = [
  { label: "65 entries", value: Array.from({ length: 65 }, () => "requirement") },
  { label: "non-string entry", value: ["requirement", null] },
  { label: "blank entry", value: [" "] },
  { label: "501 characters", value: ["x".repeat(501)] },
  { label: "non-array", value: "not an array" },
  { label: "sparse array", value: new Array(2) },
];
for (const field of ["successCriteria", "expectedEvidence"] as const) {
  it.each(invalidEvidence)(`rejects ${field} with $label without dropping part of the node`, ({ value }) => {
    const node = { ...modelNodes[0]!, [field]: value } as unknown as ChatTaskPlanNode;
    const receipt = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task, nodes: [node, modelNodes[1]] };
    expect(parseTaskTreeDispatchReceipt(receipt)).toBeUndefined();
    const origin = originForTaskPlanNode(task, { ...node, [field]: [] });
    expect(parseBackgroundTaskOrigin({ ...origin, node: { ...origin.node, [field]: value } })).toBeUndefined();
  });
}

it("preserves exact evidence bytes through the shared 64-item, 500-character boundary", () => {
  const entries = Array.from({ length: 64 }, (_, i) => `${i}`.padEnd(500, " "));
  const node = { ...modelNodes[0]!, successCriteria: entries, expectedEvidence: entries } as ChatTaskPlanNode;
  const receipt = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task, nodes: [node] };
  expect(parseTaskTreeDispatchReceipt(receipt)?.nodes[0]).toEqual(node);
  expect(parseBackgroundTaskOrigin(originForTaskPlanNode(task, node))?.node.successCriteria).toEqual(entries);
});

it("keeps current combined host evidence additions within the final receipt bound", async () => {
  const authored = Array.from({ length: 4 }, (_, i) => `${i}`.padEnd(500, "x"));
  const provider: ModelProvider = { id: "all-additions", supports: ["text"], generate: async () => ({ content: JSON.stringify({ mode: "tree", nodes: modelNodes.map((node, i) => ({ ...node,
    ...(i === 0 ? { title: "Inspect context organism control plane runtime organs review safety and evidence" } : {}),
    successCriteria: authored, expectedEvidence: authored })) }) }) };
  const plan = await planChatTaskTree({ task, provider, planningIntent: "organism_entry", environmentSnapshot: [environmentSnapshot,
    "- workspace evidence: Tools: file_read.",
    "- tool discovery and mcp/platform: Tools: tool_search.",
    "- browser driver: Tools: browser_snapshot.",
    "- framework/tool-forge organs: Tools: forge_tool.",
    "- realtime/session continuity: Tools: realtime_status.",
    "Latest workflow organism evidence for this organism turn:",
    "- latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence no.",
    "Latest organism_status preflight audit for this organism turn:",
    "- full capability visible: no.",
    "- status organs ready: no; missing: safety_status.",
  ].join("\n") });
  expect(plan.mode).toBe("tree");
  if (plan.mode !== "tree") return;
  const parsed = parseTaskTreeDispatchReceipt({ protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task, nodes: plan.nodes });
  expect(parsed).toBeDefined();
  expect(Math.max(...plan.nodes.map((node) => node.successCriteria.length))).toBeGreaterThan(20);
  for (const node of plan.nodes) {
    expect(parsed?.nodes.find((entry) => entry.id === node.id)?.successCriteria).toEqual(node.successCriteria);
    expect(parsed?.nodes.find((entry) => entry.id === node.id)?.expectedEvidence).toEqual(node.expectedEvidence);
    expect(parseBackgroundTaskOrigin(originForTaskPlanNode(task, node))?.node.successCriteria).toEqual(node.successCriteria);
  }
});

it.each([
  { recordStatus: "done", artifactStatus: "done", expected: "done" },
  { recordStatus: "running", artifactStatus: "done", expected: "done" },
  { recordStatus: "failed", artifactStatus: "failed", expected: "failed" },
  { recordStatus: "failed", artifactStatus: "done", expected: "failed" },
  { recordStatus: "cancelled", artifactStatus: "done", expected: "cancelled" },
  { recordStatus: "stale", artifactStatus: "done", expected: "stale" },
  { recordStatus: "running", artifactStatus: "failed", expected: "failed" },
] as const)("reopens $recordStatus with a $artifactStatus artifact as $expected", async ({ recordStatus, artifactStatus, expected }) => {
  const f = await fixture();
  const committed = await f.runtime.recordTaskTreeNodeArtifact({ source: "task_tree_elastic", rootTask: task, node: f.node,
    prompt: "Synthetic checkpoint regression", result: { text: "Completed all work successfully." }, status: artifactStatus });
  const store = new FileDurableRunStore(f.storePath);
  const before = (await store.get(f.record.id))!;
  const records = before.metadata!.backgroundTasks as JsonObject[];
  await store.update(f.record.id, { metadata: { backgroundTasks: records.map((record) => record.id === committed.taskId ? { ...record, status: recordStatus } : record) } });
  const persisted = JSON.stringify((await store.get(f.record.id))!.metadata);
  const reopened = await f.reopen();
  const restored = reopened.tasks.find((entry) => entry.id === committed.taskId)!;
  expect(restored.status).toBe(expected);
  expect(restored.artifact?.executionStatus).toBe(artifactStatus);
  expect("prompt" in reopened.prepareMergeTask(restored.id)).toBe(expected === "done");
  expect(JSON.stringify((await new FileDurableRunStore(f.storePath).get(f.record.id))!.metadata)).toBe(persisted);
});

it.each(["taskId", "agent", "task", "id", "origin"])("does not use a foreign artifact %s as running completion authority", async (field) => {
  const f = await fixture();
  const committed = await f.runtime.recordTaskTreeNodeArtifact({ source: "task_tree_elastic", rootTask: task, node: f.node,
    prompt: "Synthetic checkpoint regression", result: { text: "Completed" }, status: "done" });
  const store = new FileDurableRunStore(f.storePath);
  const before = (await store.get(f.record.id))!;
  const records = before.metadata!.backgroundTasks as JsonObject[];
  const artifacts = before.metadata!.backgroundArtifacts as JsonObject[];
  await store.update(f.record.id, { metadata: {
    backgroundTasks: records.map((record) => record.id === committed.taskId ? { ...record, status: "running" } : record),
    backgroundArtifacts: artifacts.map((artifact) => artifact.taskId === committed.taskId ? { ...artifact,
      [field]: field === "origin" ? { ...(artifact.origin as JsonObject), rootTask: "Foreign task" } : "foreign" } : artifact),
  } });
  const reopened = await f.reopen();
  const restored = reopened.tasks.find((entry) => entry.id === committed.taskId)!;
  expect(restored.status).toBe("stale");
  expect(restored.artifact).toBeUndefined();
  expect(reopened.prepareMergeTask(restored.id)).not.toHaveProperty("prompt");
});

it.each(["failed", "done", "legacy"] as const)("recovers an artifact-only %s checkpoint without inferring success from text", async (outcome) => {
  const f = await fixture();
  const committed = await f.runtime.recordTaskTreeNodeArtifact({ source: "task_tree_elastic", rootTask: task, node: f.node,
    prompt: "Synthetic checkpoint regression", result: { text: "Everything is done." }, status: outcome === "legacy" ? "failed" : outcome });
  const store = new FileDurableRunStore(f.storePath);
  const before = (await store.get(f.record.id))!;
  const records = before.metadata!.backgroundTasks as JsonObject[];
  const artifacts = before.metadata!.backgroundArtifacts as JsonObject[];
  await store.update(f.record.id, { metadata: {
    backgroundTasks: records.filter((record) => record.id !== committed.taskId),
    backgroundArtifacts: artifacts.map((artifact) => {
      if (outcome !== "legacy" || artifact.taskId !== committed.taskId) return artifact;
      const { executionStatus: _status, ...legacy } = artifact;
      return legacy;
    }),
  } });
  const reopened = await f.reopen();
  const restored = reopened.tasks.find((entry) => entry.id === committed.taskId)!;
  expect(restored.status).toBe(outcome === "legacy" ? "stale" : outcome);
  expect("prompt" in reopened.prepareMergeTask(restored.id)).toBe(outcome === "done");
});

it.each(["running", "failed"] as const)("does not turn invalid %s lineage into absent-lineage completion authority", async (status) => {
  const f = await fixture();
  const committed = await f.runtime.recordTaskTreeNodeArtifact({ source: "task_tree_elastic", rootTask: task, node: f.node,
    prompt: "Synthetic checkpoint regression", result: { text: "Completed" }, status: "done" });
  const store = new FileDurableRunStore(f.storePath);
  const before = (await store.get(f.record.id))!;
  const corruptOrigin = (origin: JsonObject) => ({ ...origin, node: { ...(origin.node as JsonObject), successCriteria: Array.from({ length: 65 }, () => "Overflow") } });
  await store.update(f.record.id, { metadata: {
    backgroundTasks: (before.metadata!.backgroundTasks as JsonObject[]).map((record) => record.id === committed.taskId
      ? { ...record, status, origin: corruptOrigin(record.origin as JsonObject) } : record),
    backgroundArtifacts: (before.metadata!.backgroundArtifacts as JsonObject[]).map((artifact) => artifact.taskId === committed.taskId
      ? { ...artifact, origin: corruptOrigin(artifact.origin as JsonObject) } : artifact),
  } });
  const reopened = await f.reopen();
  const restored = reopened.tasks.find((entry) => entry.id === committed.taskId)!;
  expect(restored.status).toBe(status === "running" ? "stale" : "failed");
  expect(restored.artifact).toBeUndefined();
  expect(restored.error).toContain("origin is invalid");
  expect(reopened.prepareMergeTask(restored.id)).not.toHaveProperty("prompt");
});

it("preserves the final objective boundary and rejects overflow without accepting a prefix", () => {
  const node = { ...modelNodes[0]!, objective: "x".repeat(40_000) };
  const receipt = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task, nodes: [node] };
  expect(parseTaskTreeDispatchReceipt(receipt)?.nodes[0]?.objective).toBe(node.objective);
  expect(parseTaskTreeDispatchReceipt({ ...receipt, nodes: [{ ...node, objective: node.objective + "y" }] })).toBeUndefined();
});

it.each([
  { field: "id", value: "x".repeat(121) },
  { field: "title", value: "x".repeat(201) },
  { field: "role", value: "reviewer " },
  { field: "lane", value: "SOCIETY" },
])("does not normalize a changed node $field into canonical lineage", ({ field, value }) => {
  const receipt = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task, nodes: [{ ...modelNodes[0], [field]: value }] };
  expect(parseTaskTreeDispatchReceipt(receipt)).toBeUndefined();
});

it("refuses an oversized root instead of matching its original 12000-character prefix", () => {
  const root = "x".repeat(12_000);
  const node = modelNodes[0] as ChatTaskPlanNode;
  const receipt = { protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task: root, nodes: [node] };
  expect(parseTaskTreeDispatchReceipt(receipt)?.task).toBe(root);
  expect(parseTaskTreeDispatchReceipt({ ...receipt, task: root + "y" })).toBeUndefined();
  expect(parseBackgroundTaskOrigin(originForTaskPlanNode(root + "y", node))).toBeUndefined();
});
