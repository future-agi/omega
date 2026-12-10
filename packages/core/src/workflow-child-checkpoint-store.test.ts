// A descendant's checkpoints live in a store keyed by its run id, so a parent snapshot keeps only its direct child's
// history and storage grows with the number of child runs, not with the depth of the nesting.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  workflowApprovalQueue,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  workflowRunRecord,
  continueWorkflowRunRecord,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type JsonObject
} from "./index.js";

/** The store under test; resolved when each test runs, so a missing export fails that test alone. */
type ChildStore = {
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
  deleteRun(runId: string): Promise<void>;
  size(): Promise<number>;
};
/** The stores that share this contract: the in-memory one, and the SQLite one on a connection of its own (each call makes a fresh one). */
const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => unknown };
const fileStoreDir = await mkdtemp(path.join(tmpdir(), "omega-child-store-contract-"));
afterAll(async () => { await rm(fileStoreDir, { recursive: true, force: true }); });
let fileStoreCount = 0;
const STORES: ReadonlyArray<readonly [string, () => ChildStore]> = [
  ["in-memory", () => new (core as unknown as { InMemoryWorkflowChildCheckpointStore: new () => ChildStore }).InMemoryWorkflowChildCheckpointStore()],
  ["file", () => new (core as unknown as { FileWorkflowChildCheckpointStore: new (filePath: string) => ChildStore }).FileWorkflowChildCheckpointStore(path.join(fileStoreDir, `contract-${fileStoreCount += 1}.json`))],
  ["sqlite", () => new (core as unknown as { SqliteWorkflowChildCheckpointStore: new (db: unknown) => ChildStore }).SqliteWorkflowChildCheckpointStore(new DatabaseSync(":memory:"))]
];
let newStore: () => ChildStore = STORES[0]![1];
const runnerWith = (store: ChildStore, runtime = new OmegaRuntime({ trace: new InMemoryTraceSink() })) =>
  new AgentWorkflowRunner({ runtime, childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0]);

const leaf = (withApproval: boolean): AgentWorkflow => ({
  id: "leaf",
  name: "Leaf",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    ...(withApproval ? [{ id: "approve", kind: "approval" as const, config: { reason: "Approve." } }] : []),
    { id: "out", kind: "output", config: { inputFrom: "input" } }
  ],
  edges: withApproval
    ? [{ id: "a", source: "in", target: "approve" }, { id: "b", source: "approve", target: "out" }]
    : [{ id: "a", source: "in", target: "out" }]
});

/** `depth` nested levels above the leaf: level 1 is the top's child, and so on. */
function nested(depth: number, withApproval = false): AgentWorkflow {
  let inner: AgentWorkflow = leaf(withApproval);
  for (let level = depth; level >= 1; level -= 1) {
    inner = {
      id: `level-${level}`,
      name: `Level ${level}`,
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "kid", kind: "workflow", config: { workflow: inner as unknown as JsonObject, inputFrom: "input" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }
      ],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }]
    };
  }
  return { ...inner, id: "top", name: "Top" };
}

const stepChild = (checkpoint: AgentWorkflowCheckpoint, nodeId: string): { runId: string; checkpoints?: AgentWorkflowCheckpoint[] } | undefined => {
  const steps = (checkpoint.state.steps ?? []) as unknown as Array<{ nodeId?: string; childRuns?: Array<{ runId: string; checkpoints?: AgentWorkflowCheckpoint[] }> }>;
  return steps.filter((step) => step.nodeId === nodeId).flatMap((step) => step.childRuns ?? []).at(-1);
};

describe.each(STORES)("the per-child-run checkpoint store (%s)", (_name, make) => {
  beforeEach(() => { newStore = make; });
  it("holds every child run's full checkpoint list, boundaries included, by run id, at any depth", async () => {
    const store = newStore();
    const run = await runnerWith(store).run(nested(3), { input: "x" });
    expect(run.status).toBe("succeeded");
    const mid = stepChild(run.checkpoints.at(-1)!, "kid")!;
    const midCheckpoints = await store.childCheckpoints(mid.runId);
    expect(midCheckpoints.some((checkpoint) => checkpoint.phase === "after_superstep")).toBe(true);
    // The grandchild is reachable from the child's own last checkpoint, and has its list too.
    const grandchild = stepChild(midCheckpoints.at(-1)!, "kid")!;
    const grandchildCheckpoints = await store.childCheckpoints(grandchild.runId);
    expect(grandchildCheckpoints.some((checkpoint) => checkpoint.phase === "after_superstep")).toBe(true);
    // And the leaf (third level down).
    const leafRun = stepChild(grandchildCheckpoints.at(-1)!, "kid")!;
    expect((await store.childCheckpoints(leafRun.runId)).some((checkpoint) => checkpoint.phase === "after_superstep")).toBe(true);
  });

  it("leaves the parent snapshot with only its direct child's history", async () => {
    const store = newStore();
    const run = await runnerWith(store).run(nested(3), { input: "x" });
    const mid = stepChild(run.checkpoints.at(-1)!, "kid")!;
    expect(mid.checkpoints?.length).toBeGreaterThan(0);
    for (const checkpoint of mid.checkpoints ?? []) {
      expect(stepChild(checkpoint, "kid")?.checkpoints).toBeUndefined();
    }
  });

  it("stores one record per child run, however deep the nesting goes", async () => {
    for (const depth of [1, 3, 5]) {
      const store = newStore();
      await runnerWith(store).run(nested(depth), { input: "x" });
      expect(await store.size()).toBe(depth);
    }
  });

  it("finds the child run of a parent checkpoint by node and item", async () => {
    const store = newStore();
    const run = await runnerWith(store).run(nested(2), { input: "x" });
    const last = run.checkpoints.at(-1)!;
    const mid = stepChild(last, "kid")!;
    expect(await store.childRunId(run.id, last.id, "kid")).toBe(mid.runId);
    expect(await store.childRunId(run.id, last.id, "missing")).toBeUndefined();
    expect(await store.childRunId("another-run", last.id, "kid")).toBeUndefined();
  });

  it("keeps and extends the entries of a child a resumed parent reuses, and deletes a run's children with it", async () => {
    const store = newStore();
    const runtime = new OmegaRuntime({ trace: new InMemoryTraceSink() });
    const workflow = nested(2, true);
    const parked = await runnerWith(store, runtime).run(workflow, { input: "x" });
    expect(parked.status).toBe("waiting");
    const before = await store.size();
    const parkedMid = stepChild(parked.checkpoints.at(-1)!, "kid")!;
    const parkedList = await store.childCheckpoints(parkedMid.runId);
    expect(parkedList.length).toBeGreaterThan(0);

    let record = workflowRunRecord({ workflow, input: { input: "x" }, run: parked, streamEvents: [] });
    const [approval] = workflowApprovalQueue([record]);
    const checkpoint = workflowRunCheckpoint(record, approval!.checkpointId);
    const approvals = { [approval!.approvalId]: true };
    const input = { input: "x", metadata: { workflowApprovals: approvals } };
    const resumed = await runnerWith(store, runtime).resume(workflow, input, {
      checkpoint,
      previousSteps: record.run.steps.filter((step) => step.superstep <= checkpoint.superstep),
      previousCheckpoints: workflowRunCheckpointsThrough(record, checkpoint)
    });
    expect(resumed.status).toBe("succeeded");
    record = workflowRunRecord(continueWorkflowRunRecord({ record, workflow, input, run: resumed, streamEvents: [], checkpointId: checkpoint.id, source: "test" }));
    expect(await store.size()).toBeGreaterThanOrEqual(before);
    // The earlier attempt's entries stay readable, and the resumed child's list carries them forward.
    expect((await store.childCheckpoints(parkedMid.runId)).map((item) => item.id)).toEqual(parkedList.map((item) => item.id));
    const resumedMid = stepChild(resumed.checkpoints.at(-1)!, "kid")!;
    const resumedIds = (await store.childCheckpoints(resumedMid.runId)).map((item) => item.id);
    for (const item of parkedList.filter((entry) => entry.phase === "after_superstep")) expect(resumedIds).toContain(item.id);

    await store.deleteRun(resumed.id);
    expect(await store.childCheckpoints(resumedMid.runId)).toEqual([]);
  });

  it("reads a child with no store entries as having no descendant history, without an error", async () => {
    const store = newStore();
    expect(await store.childCheckpoints("never-recorded")).toEqual([]);
    expect(await store.childRunId("never", "recorded", "kid")).toBeUndefined();
    const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) }).run(nested(2), { input: "x" });
    expect(run.status).toBe("succeeded");
  });
});

describe("the file child checkpoint store", () => {
  it("keeps entries and links across instances, and deletes a run's children with it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-child-checkpoints-"));
    try {
      const file = path.join(dir, "child-checkpoints.json");
      const FileStore = (core as unknown as { FileWorkflowChildCheckpointStore: new (filePath: string) => ChildStore }).FileWorkflowChildCheckpointStore;
      const run = await runnerWith(new FileStore(file)).run(nested(3), { input: "x" });
      const again = new FileStore(file);
      expect(await again.size()).toBe(3);
      const last = run.checkpoints.at(-1)!;
      const mid = stepChild(last, "kid")!;
      expect(await again.childRunId(run.id, last.id, "kid")).toBe(mid.runId);
      expect((await again.childCheckpoints(mid.runId)).some((checkpoint) => checkpoint.phase === "after_superstep")).toBe(true);
      await again.deleteRun(run.id);
      expect(await new FileStore(file).size()).toBe(0);
      expect(await new FileStore(path.join(dir, "missing.json")).size()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
