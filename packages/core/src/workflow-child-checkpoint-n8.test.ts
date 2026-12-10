// The child checkpoint store's contract on every built-in store, and what a run writes to it while it is still running:
// a run that holds a link to a child keeps it when another run is deleted, an absent item index is one thing everywhere,
// and a child's entry and its links are written at each checkpoint, so a process that dies mid-run leaves the history so far.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject
} from "./index.js";

type Entry = { childRunId: string; workflowId: string; parentRunId: string; nodeId: string; itemIndex?: number; checkpoints: AgentWorkflowCheckpoint[] };
type Link = { nodeId: string; itemIndex?: number; childRunId: string };
type ChildStore = {
  recordChild(entry: Entry): Promise<void>;
  linkCheckpoints(parentRunId: string, checkpoints: Array<{ checkpointId: string; links: Link[] }>): Promise<void>;
  childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]>;
  childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined>;
  deleteRun(runId: string): Promise<void>;
  size(): Promise<number>;
};

const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => unknown };
const scratch = await mkdtemp(path.join(tmpdir(), "omega-child-store-n8-"));
afterAll(async () => { await rm(scratch, { recursive: true, force: true }); });
let counter = 0;
const exported = core as unknown as {
  InMemoryWorkflowChildCheckpointStore: new () => ChildStore;
  FileWorkflowChildCheckpointStore: new (file: string) => ChildStore;
  SqliteWorkflowChildCheckpointStore: new (db: unknown) => ChildStore;
};
const STORES: ReadonlyArray<readonly [string, () => ChildStore]> = [
  ["in-memory", () => new exported.InMemoryWorkflowChildCheckpointStore()],
  ["file", () => new exported.FileWorkflowChildCheckpointStore(path.join(scratch, `store-${counter += 1}.json`))],
  ["sqlite", () => new exported.SqliteWorkflowChildCheckpointStore(new DatabaseSync(":memory:"))]
];

const checkpoint = (id: string): AgentWorkflowCheckpoint => ({ id, phase: "after_superstep", superstep: 1, state: { steps: [] } } as unknown as AgentWorkflowCheckpoint);
const entry = (childRunId: string, parentRunId: string, extra: Partial<Entry> = {}): Entry =>
  ({ childRunId, workflowId: "w", parentRunId, nodeId: "kid", checkpoints: [checkpoint(`${childRunId}-cp`)], ...extra });

describe.each(STORES)("the child checkpoint store contract (%s)", (_name, make) => {
  it("keeps a child that a live run links to when the run that recorded it is deleted, at every depth", async () => {
    const store = make();
    // The original run O holds mid and, below it, leaf. The fork F holds the same child runs through links of its own.
    await store.recordChild(entry("mid", "O"));
    await store.recordChild(entry("leaf", "mid"));
    await store.linkCheckpoints("O", [{ checkpointId: "o1", links: [{ nodeId: "kid", childRunId: "mid" }] }]);
    await store.linkCheckpoints("mid", [{ checkpointId: "m1", links: [{ nodeId: "kid", childRunId: "leaf" }] }]);
    await store.linkCheckpoints("F", [{ checkpointId: "f1", links: [{ nodeId: "kid", childRunId: "mid" }] }]);

    await store.deleteRun("O");
    expect(await store.size()).toBe(2);
    expect((await store.childCheckpoints("mid")).map((item) => item.id)).toEqual(["mid-cp"]);
    expect((await store.childCheckpoints("leaf")).map((item) => item.id)).toEqual(["leaf-cp"]);
    expect(await store.childRunId("F", "f1", "kid")).toBe("mid");
    expect(await store.childRunId("mid", "m1", "kid")).toBe("leaf");
    expect(await store.childRunId("O", "o1", "kid")).toBeUndefined();

    await store.deleteRun("F");
    expect(await store.size()).toBe(0);
    expect(await store.childRunId("F", "f1", "kid")).toBeUndefined();
    expect(await store.childRunId("mid", "m1", "kid")).toBeUndefined();
  });

  it("still deletes the children nobody else links to", async () => {
    const store = make();
    await store.recordChild(entry("mid-a", "A"));
    await store.recordChild(entry("mid-b", "B"));
    await store.linkCheckpoints("A", [{ checkpointId: "a1", links: [{ nodeId: "kid", childRunId: "mid-a" }] }]);
    await store.linkCheckpoints("B", [{ checkpointId: "b1", links: [{ nodeId: "kid", childRunId: "mid-b" }] }]);
    await store.deleteRun("A");
    expect(await store.size()).toBe(1);
    expect(await store.childRunId("B", "b1", "kid")).toBe("mid-b");
  });

  it("reads an absent item index as one value, apart from every real index and from -1", async () => {
    const store = make();
    await store.recordChild(entry("whole", "P"));
    await store.recordChild(entry("item-0", "P", { itemIndex: 0 }));
    await store.linkCheckpoints("P", [{ checkpointId: "p1", links: [{ nodeId: "kid", childRunId: "whole" }, { nodeId: "kid", itemIndex: 0, childRunId: "item-0" }] }]);
    expect(await store.childRunId("P", "p1", "kid")).toBe("whole");
    expect(await store.childRunId("P", "p1", "kid", 0)).toBe("item-0");
    expect(await store.childRunId("P", "p1", "kid", 1)).toBeUndefined();
    expect(await store.childRunId("P", "p1", "kid", -1)).toBeUndefined();
  });
});

describe("the file child checkpoint store keeps reading a file written before the item index changed", () => {
  it("finds a link the earlier format keyed with an empty item index", async () => {
    const file = path.join(scratch, "earlier.json");
    const key = ["P", "p1", "kid", ""].join("\u0000");
    await writeFile(file, `${JSON.stringify({ version: 1, children: [entry("whole", "P")], links: [[key, "whole"]] })}\n`);
    const store = new exported.FileWorkflowChildCheckpointStore(file);
    expect(await store.childRunId("P", "p1", "kid")).toBe("whole");
    await store.deleteRun("P");
    expect(await store.size()).toBe(0);
  });
});

const leaf: AgentWorkflow = {
  id: "leaf", name: "Leaf", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "a", source: "in", target: "out" }]
};
function nested(depth: number): AgentWorkflow {
  let inner = leaf;
  for (let level = depth; level >= 1; level -= 1) {
    inner = {
      id: `level-${level}`, name: `Level ${level}`, entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: inner as unknown as JsonObject, inputFrom: "input" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.kid" } }],
      edges: [{ id: "a", source: "in", target: "kid" }, { id: "b", source: "kid", target: "out" }]
    };
  }
  return { ...inner, id: "top", name: "Top" };
}

describe("what a run writes to the child store while it runs", () => {
  it("keeps the history so far, at every depth, when the process dies after a grandchild's checkpoint", async () => {
    const store = new exported.InMemoryWorkflowChildCheckpointStore();
    const runs = new Map<string, string>();
    let died = false;
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }),
      childCheckpoints: store,
      durability: "sync",
      onCheckpoint: (item, context) => {
        runs.set(context.workflowId, context.workflowRunId);
        // The leaf is the grandchild of level-2: its first finished step is the last thing that is written before the death.
        if (context.workflowId === "leaf" && item.phase === "after_superstep" && !died) { died = true; throw new Error("the process died"); }
      }
    } as ConstructorParameters<typeof AgentWorkflowRunner>[0]);
    await expect(runner.run(nested(3), { input: "x" })).rejects.toThrow("the process died");
    expect(await store.size()).toBe(3);
    for (const id of ["level-2", "level-3", "leaf"]) {
      expect((await store.childCheckpoints(runs.get(id)!)).length, `the history of ${id}`).toBeGreaterThan(0);
    }
    // A parent's checkpoint holds a child only once the step that ran it finished, so no link to a child that was still
    // running exists yet; the entries themselves are what the death leaves, each under its own run id.
  });

  it("writes each child checkpoint once: a finished run's entries hold no duplicate ids", async () => {
    const store = new exported.InMemoryWorkflowChildCheckpointStore();
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }), childCheckpoints: store
    } as ConstructorParameters<typeof AgentWorkflowRunner>[0]).run(nested(3), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(await store.size()).toBe(3);
    const steps = (run.checkpoints.at(-1)!.state.steps ?? []) as unknown as Array<{ nodeId?: string; childRuns?: Array<{ runId: string }> }>;
    const mid = steps.find((step) => step.nodeId === "kid")!.childRuns!.at(-1)!.runId;
    const ids = (await store.childCheckpoints(mid)).map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("a run recorded under the id its caller names", () => {
  it("keys its links, and the parent of its first child, by that id, and deleting it removes both", async () => {
    const store = new exported.InMemoryWorkflowChildCheckpointStore();
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }), childCheckpoints: store, childCheckpointsRunId: "studio-run"
    } as ConstructorParameters<typeof AgentWorkflowRunner>[0]).run(nested(3), { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.id).not.toBe("studio-run");
    const last = run.checkpoints.at(-1)!;
    const steps = (last.state.steps ?? []) as unknown as Array<{ nodeId?: string; childRuns?: Array<{ runId: string }> }>;
    const mid = steps.find((step) => step.nodeId === "kid")!.childRuns!.at(-1)!.runId;
    expect(await store.childRunId("studio-run", last.id, "kid")).toBe(mid);
    expect(await store.childRunId(run.id, last.id, "kid")).toBeUndefined();
    expect(await store.size()).toBe(3);
    await store.deleteRun("studio-run");
    expect(await store.size()).toBe(0);
  });
});
