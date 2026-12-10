import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ids from "./id.js";
import {
  SqliteAgentReleaseRegistry,
  SqliteDurableRunStore,
  SqliteEvalRegistry,
  SqliteLearningStore,
  SqliteMemoryStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  SqliteOmegaProofReceiptStore,
  SqliteWorkflowRunStore
} from "./sqlite.js";
import { SqliteBrainMemoryBackend } from "./sqlite-brain-memory.js";
import { createEvalRunRecord, createWorkflowEvalRunRecord } from "./eval-registry.js";
import { createAgentEndpoint, createAgentReleaseRecord, createOmegaWorktreeLease } from "./index.js";
import type { AgentSpec, AgentWorkflow, EvalSuiteResult, WorkflowEvalSuiteResult } from "./index.js";

const timestamp = "2026-10-05T12:00:00.000Z";
const agent: AgentSpec = { id: "agent", name: "Agent", instructions: "Echo", model: "echo" };
const workflow: AgentWorkflow = {
  id: "workflow", name: "Workflow", nodes: [{ id: "input", kind: "input" }], edges: []
};
const opened: Array<{ close(): void }> = [];
let directory: string;

function track<T extends { close(): void }>(store: T): T {
  opened.push(store);
  return store;
}

function rowIds(records: readonly { id: string }[]): string[] {
  return records.map((record) => record.id);
}

// An optimizer may use an index's suffix to order equal timestamps. A public list must keep
// insertion order even after an administrator adds an index; SQLite's implicit order is not a contract.
function addTieIndex(databasePath: string, table: string, columns: string, name = "write_order_test_idx"): void {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`CREATE INDEX ${name} ON ${table} (${columns})`);
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  const root = path.resolve(".omega/sqlite-write-order");
  await mkdir(root, { recursive: true });
  directory = await mkdtemp(path.join(root, "test-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(timestamp);
  let sequence = 999999;
  // Reverse UUID order deterministically; no probabilistic assertion on random IDs.
  vi.spyOn(ids, "createId").mockImplementation((prefix) => `${prefix}_${sequence--}`);
});

afterEach(async () => {
  while (opened.length > 0) opened.pop()!.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe("SQLite same-millisecond insertion order", () => {
  it.each([undefined, "agent"] as const)("omega_memory: scope %s lists, snapshots and restore keep write order with an alternate index", async (scope) => {
    const databasePath = path.join(directory, "memory.db");
    const store = track(await SqliteMemoryStore.open(databasePath));
    const input = { scope: "agent" as const, agentId: "agent", tags: [], importance: 0.5 };
    const first = await store.put({ ...input, content: "z-first" });
    const second = await store.put({ ...input, content: "a-second" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    addTieIndex(databasePath, "omega_memory", "created_at, content");
    addTieIndex(databasePath, "omega_memory", "scope, created_at, content", "write_order_scope_idx");
    const expected = [first.id, second.id];
    expect(rowIds(await store.list())).toEqual(expected);
    expect(rowIds(await store.list("agent"))).toEqual(expected);
    expect(rowIds((await store.snapshot({ scope })).records)).toEqual(expected);
    const bundle = await store.exportSnapshot({ scope });
    expect(rowIds(bundle.snapshot.records)).toEqual(expected);
    expect(rowIds(bundle.records)).toEqual(expected);
    const restored = await store.restoreSnapshot(bundle, { replaceOperations: true });
    expect(rowIds(restored.records)).toEqual(expected);
    expect(rowIds(await store.list())).toEqual(expected);
  });

  it("omega_memory_blocks: updates and snapshot restore preserve original write order", async () => {
    const databasePath = path.join(directory, "blocks.db");
    const store = track(await SqliteMemoryStore.open(databasePath));
    const first = await store.createBlock({ label: "z-first", content: "first", scope: "agent" });
    const second = await store.createBlock({ label: "a-second", content: "second", scope: "agent" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    addTieIndex(databasePath, "omega_memory_blocks", "created_at, label");
    const expected = [first.id, second.id];
    expect(rowIds(await store.listBlocks())).toEqual(expected);
    await store.updateBlock(first.id, { content: "updated" });
    await store.attachBlock(first.id, "agent");
    await store.detachBlock(first.id, "agent");
    expect(rowIds(await store.listBlocks())).toEqual(expected);
    const bundle = await store.exportSnapshot();
    expect(rowIds(bundle.snapshot.blocks)).toEqual(expected);
    expect(rowIds(bundle.blocks)).toEqual(expected);
    const restored = await store.restoreSnapshot(bundle);
    expect(rowIds(restored.blocks)).toEqual(expected);
    expect(rowIds(await store.listBlocks())).toEqual(expected);
  });

  it("omega_memory_links: lists and snapshot restore preserve write order", async () => {
    const databasePath = path.join(directory, "links.db");
    const store = track(await SqliteMemoryStore.open(databasePath));
    const source = await store.put({ scope: "agent", agentId: "agent", content: "source", tags: [], importance: 0.5 });
    const target = await store.put({ scope: "agent", agentId: "agent", content: "target", tags: [], importance: 0.5 });
    const link = { sourceId: source.id, targetId: target.id, kind: "supports" as const };
    const first = await store.createLink({ ...link, label: "z-first" });
    const second = await store.createLink({ ...link, label: "a-second" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    addTieIndex(databasePath, "omega_memory_links", "created_at, label");
    const expected = [first.id, second.id];
    expect(rowIds(await store.listLinks())).toEqual(expected);
    const bundle = await store.exportSnapshot();
    expect(rowIds(bundle.links)).toEqual(expected);
    await store.restoreSnapshot(bundle);
    expect(rowIds(await store.listLinks())).toEqual(expected);
  });

  it("omega_learning: lists and agent-filtered lists keep creation order after an upsert", async () => {
    const databasePath = path.join(directory, "learning.db");
    const store = track(await SqliteLearningStore.open(databasePath));
    const input = { agentId: "agent", scope: "agent" as const, status: "candidate" as const,
      confidence: 0.5, evidenceCount: 1, tags: [] };
    const first = await store.capture({ ...input, content: "z-first" });
    const second = await store.capture({ ...input, content: "a-second" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    addTieIndex(databasePath, "omega_learning", "created_at, content");
    const expected = [first.id, second.id];
    expect(rowIds(await store.list())).toEqual(expected);
    expect(rowIds(await store.list("agent"))).toEqual(expected);
    await store.update({ ...first, confidence: 0.9 });
    expect(rowIds(await store.list("agent"))).toEqual(expected);
  });

  it("omega_agent_releases: latest and limits use write order within agent/environment groups", async () => {
    const databasePath = path.join(directory, "releases.db");
    const store = track(await SqliteAgentReleaseRegistry.open(databasePath));
    const first = await store.saveRelease({ ...createAgentReleaseRecord({ agent, environment: "production" }), id: "z-first" });
    const second = await store.saveRelease({ ...createAgentReleaseRecord({ agent, environment: "production" }), id: "a-second" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    addTieIndex(databasePath, "omega_agent_releases", "agent_id, environment, created_at, id");
    expect(rowIds(await store.listReleases())).toEqual([first.id, second.id]);
    expect((await store.latestRelease(agent.id, "production"))?.id).toBe(second.id);
    expect(rowIds(await store.listReleases({ limit: 1 }))).toEqual([second.id]);
    await store.saveRelease({ ...first, status: "archived" });
    expect(rowIds(await store.listReleases())).toEqual([first.id, second.id]);
  });

  it("omega_durable_runs: all/status lists and duplicate checks retain order after updates", async () => {
    const store = track(await SqliteDurableRunStore.open(path.join(directory, "durable.db")));
    const input = { agent, input: { input: "echo" } };
    const first = await store.create(input);
    const second = await store.create(input);
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    const expected = [first.id, second.id];
    expect(rowIds(await store.list())).toEqual(expected);
    expect(rowIds(await store.list("queued"))).toEqual(expected);
    await store.update(first.id, { metadata: { updated: true } });
    await store.checkpoint(first.id, { status: "queued", reason: "checkpoint", metadata: {} });
    await store.createIfAbsent(input, (records) => {
      expect(rowIds(records)).toEqual(expected);
      return true;
    });
    expect(rowIds(await store.list())).toEqual(expected);
    const reopened = track(await SqliteDurableRunStore.open(path.join(directory, "durable.db")));
    expect(rowIds(await reopened.list("queued"))).toEqual(expected);
  });

  it("omega_workflow_runs: all/status lists retain order after resaving the first run", async () => {
    const store = track(await SqliteWorkflowRunStore.open(path.join(directory, "workflow.db")));
    const input = (id: string) => ({ workflow, input: { input: "echo" }, run: {
      id, workflowId: workflow.id, traceId: `trace-${id}`, status: "succeeded" as const,
      startedAt: timestamp, endedAt: timestamp, supersteps: 0, steps: [], checkpoints: []
    } });
    const first = await store.save(input("z-first"));
    const second = await store.save(input("a-second"));
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    expect(rowIds(await store.list())).toEqual([first.id, second.id]);
    expect(rowIds(await store.list("succeeded"))).toEqual([first.id, second.id]);
    await store.save({ ...input(first.id), createdAt: first.createdAt, metadata: { updated: true } });
    expect(rowIds(await store.list())).toEqual([first.id, second.id]);
  });

  it.each(["agent", "workflow"] as const)("omega_eval_registry_records: %s run filters and limits preserve write order", async (kind) => {
    const store = track(await SqliteEvalRegistry.open(path.join(directory, "eval.db")));
    const suite = { id: "suite", name: "Suite", cases: [{ id: "case", input: "echo" }] };
    const result: EvalSuiteResult = { id: "suite", name: "Suite", passed: true, score: 1,
      passedCases: 0, failedCases: 0, caseResults: [] };
    const workflowResult: WorkflowEvalSuiteResult = { ...result, workflowId: workflow.id };
    // Eval IDs are content-derived. Choose distinct results whose IDs oppose insertion order.
    const preview = (id: string) => kind === "agent" ? createEvalRunRecord({ suite, agent, result: { ...result, id } })
      : createWorkflowEvalRunRecord({ suite, workflow, agents: [agent], result: { ...workflowResult, id } });
    const resultIds = ["result-one", "result-two"].sort((left, right) => preview(right).id.localeCompare(preview(left).id));
    const save = (id: string) => kind === "agent" ? store.recordRun({ suite, agent, result: { ...result, id } })
      : store.recordWorkflowRun({ suite, workflow, agents: [agent], result: { ...workflowResult, id } });
    const first = await save(resultIds[0]!);
    const second = await save(resultIds[1]!);
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    const list = (limit?: number) => kind === "agent" ? store.listRuns({ passed: true, limit })
      : store.listWorkflowRuns({ passed: true, limit });
    expect(rowIds(await list())).toEqual([first.id, second.id]);
    expect(rowIds(await list(1))).toEqual([second.id]);
  });

  it("omega_proof_receipts: filters and limits retain write order after deduplication", async () => {
    const store = track(await SqliteOmegaProofReceiptStore.open(path.join(directory, "proof.db")));
    const receipt = { protocol: "omega-evidence-proof/v0" as const, status: "passed" as const,
      generatedAt: timestamp, surface: "order", subject: { kind: "order", id: "test" },
      checks: [{ id: "order", status: "passed" as const, assertions: ["keeps order"] }] };
    const first = await store.save({ id: "z-first", receipt });
    const second = await store.save({ id: "a-second", receipt });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    expect(rowIds(await store.list())).toEqual([first.id, second.id]);
    expect(rowIds(await store.list({ limit: 1 }))).toEqual([second.id]);
    await store.save(first);
    expect(rowIds(await store.list({ passed: true }))).toEqual([first.id, second.id]);
  });

  it("omega_delegated_work_artifacts: equal artifact timestamps retain write order and limits", async () => {
    const store = track(await SqliteOmegaDelegatedWorkArtifactStore.open(path.join(directory, "artifacts.db")));
    const owner = createAgentEndpoint({ id: "owner", kind: "agent", agentId: "owner" });
    const artifact = createOmegaWorktreeLease({ leaseId: "lease", owner, mergeOwner: owner,
      paths: ["src"], rollbackRef: "rollback:test" });
    const first = await store.save({ id: "z-first", artifact });
    const second = await store.save({ id: "a-second", artifact });
    expect([first.artifactCreatedAt, second.artifactCreatedAt]).toEqual([timestamp, timestamp]);
    expect(rowIds(await store.list())).toEqual([first.id, second.id]);
    expect(rowIds(await store.list({ limit: 1 }))).toEqual([second.id]);
    await store.save(first);
    expect(rowIds(await store.list())).toEqual([first.id, second.id]);
  });

  it("memories: brain-memory snapshots use insertion order with the injected clock", async () => {
    const store = track(await SqliteBrainMemoryBackend.open(path.join(directory, "brain.db"), { clock: () => Date.now() }));
    const first = await store.store({ id: "z-first", content: "first" });
    const second = await store.store({ id: "a-second", content: "second" });
    expect([first.createdAt, second.createdAt]).toEqual([timestamp, timestamp]);
    expect(rowIds(await store.allRecords())).toEqual([first.id, second.id]);
  });
});
