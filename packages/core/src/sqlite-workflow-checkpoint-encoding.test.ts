// SqliteWorkflowRunStoreOptions.workflowCheckpointEncoding: "delta" writes a run's checkpoints delta-encoded into its
// row and every read decodes them; "full" (the default) writes the same bytes as SqliteWorkflowRunStore.open.
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EchoModelProvider, ToolRegistry, createOmega, defineTool } from "./index.js";
import { SqliteWorkflowRunStore, openSqliteWorkflowRunStore } from "./sqlite.js";
import { WORKFLOW_CHECKPOINT_DELTA_KEY } from "./workflow-checkpoint-delta.js";
import type { WorkflowRunCreate, WorkflowRunRecord } from "./workflow-runs.js";
import {
  createWorkflowCheckpointer,
  workflowThreadStateHistory,
} from "./workflow-thread-checkpointer.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput } from "./workflow.js";

const dirs: string[] = [];
const stores: SqliteWorkflowRunStore[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
});
afterEach(async () => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function databaseFile(name = "runs.sqlite"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-cp-encoding-"));
  dirs.push(dir);
  return path.join(dir, name);
}
async function opened<T extends SqliteWorkflowRunStore>(store: Promise<T>): Promise<T> {
  const value = await store;
  stores.push(value);
  return value;
}
const fullStore = (file: string) =>
  opened(SqliteWorkflowRunStore.open(file, { workflowRunOwnershipGuard: () => undefined }));
const deltaStore = (file: string) =>
  opened(
    openSqliteWorkflowRunStore(file, {
      workflowRunOwnershipGuard: () => undefined,
      workflowCheckpointEncoding: "delta",
    }),
  );

function rawPayload(file: string, id: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(id) as
      | { payload_json?: unknown }
      | undefined;
    if (typeof row?.payload_json !== "string") throw new Error(`no row for ${id}`);
    return row.payload_json;
  } finally {
    db.close();
  }
}
function checkpointRowCount(file: string, id: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(
      (
        db
          .prepare("SELECT count(*) AS n FROM omega_workflow_run_checkpoints WHERE run_id = ?")
          .get(id) as { n: number }
      ).n,
    );
  } finally {
    db.close();
  }
}
const deltaCount = (payload: string) =>
  (JSON.parse(payload) as WorkflowRunRecord).run.checkpoints.filter((checkpoint) =>
    Object.hasOwn(checkpoint.state, WORKFLOW_CHECKPOINT_DELTA_KEY),
  ).length;

function linearWorkflow(steps: number): AgentWorkflow {
  const nodes: AgentWorkflow["nodes"] = [{ id: "input", kind: "input" }];
  const edges: AgentWorkflow["edges"] = [];
  let prev = "input";
  for (let i = 0; i < steps; i += 1) {
    nodes.push({ id: `n${i}`, kind: "tool", config: { tool: "emit", input: { step: i } } });
    edges.push({ id: `e-${prev}-n${i}`, source: prev, target: `n${i}` });
    prev = `n${i}`;
  }
  nodes.push({ id: "final", kind: "output" });
  edges.push({ id: `e-${prev}-final`, source: prev, target: "final" });
  return {
    id: `linear-${steps}`,
    name: `Linear ${steps}`,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes,
    edges,
  };
}
function app() {
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "emit",
      description: "Returns a 1 KB payload",
      inputSchema: { type: "object", properties: { step: { type: "number" } } },
      annotations: { readOnlyHint: true, idempotentHint: true },
      async execute(input) {
        const step = (input as { step?: number }).step ?? 0;
        return { step, data: `${step}:${"x".repeat(1024)}` };
      },
    }),
  );
  return createOmega({ providers: [new EchoModelProvider()], tools });
}
async function completedRun(steps: number): Promise<WorkflowRunCreate> {
  const workflow = linearWorkflow(steps);
  const run = await app().runWorkflow(workflow, "go", { maxSupersteps: steps + 10 });
  expect(run.status).toBe("succeeded");
  return {
    workflow,
    input: { input: "go" },
    run: JSON.parse(JSON.stringify(run)) as AgentWorkflowRunOutput,
  };
}
const withMetadata = (
  create: WorkflowRunCreate,
  metadata: WorkflowRunCreate["metadata"],
): WorkflowRunCreate => ({ ...create, metadata });

describe("SqliteWorkflowRunStore workflowCheckpointEncoding", () => {
  for (const steps of [10, 30, 60]) {
    it(`a ${steps}-step run reads back the same from a delta row as from a full row, and its row is smaller`, async () => {
      const create = await completedRun(steps);
      const fullFile = await databaseFile(),
        deltaFile = await databaseFile();
      const full = await fullStore(fullFile),
        delta = await deltaStore(deltaFile);
      const savedFull = await full.save(create);
      const savedDelta = await delta.save(create);
      // save returns the record with full checkpoints in both modes; only the written row differs.
      expect(savedDelta).toStrictEqual(savedFull);
      expect(deltaCount(rawPayload(fullFile, create.run.id))).toBe(0);
      expect(deltaCount(rawPayload(deltaFile, create.run.id))).toBe(
        create.run.checkpoints.length - 1,
      );
      expect(rawPayload(deltaFile, create.run.id).length * 2).toBeLessThan(
        rawPayload(fullFile, create.run.id).length,
      );
      const fromDelta = await delta.get(create.run.id);
      expect(fromDelta?.run.checkpoints).toStrictEqual(create.run.checkpoints);
      expect(fromDelta).toStrictEqual(await full.get(create.run.id));
      expect((await delta.list())[0]).toStrictEqual(fromDelta);
    }, 60_000);
  }

  it('"full" and no option write the same bytes as SqliteWorkflowRunStore.open; another value throws', async () => {
    const create = await completedRun(5);
    const files = [await databaseFile(), await databaseFile(), await databaseFile()];
    await (await opened(SqliteWorkflowRunStore.open(files[0]!))).save(create);
    await (await opened(openSqliteWorkflowRunStore(files[1]!))).save(create);
    await (
      await opened(openSqliteWorkflowRunStore(files[2]!, { workflowCheckpointEncoding: "full" }))
    ).save(create);
    const bytes = files.map((file) => rawPayload(file, create.run.id));
    expect(bytes[1]).toBe(bytes[0]);
    expect(bytes[2]).toBe(bytes[0]);
    await expect(
      openSqliteWorkflowRunStore(await databaseFile(), {
        workflowCheckpointEncoding: "zstd" as never,
      }),
    ).rejects.toThrow(RangeError);
  });

  it("keeps a removed input removed and removed nodes removed through a delta row", async () => {
    const checkpoint = (
      superstep: number,
      state: AgentWorkflowCheckpoint["state"],
    ): AgentWorkflowCheckpoint => ({
      id: `cp-${superstep}`,
      phase: "after_superstep",
      superstep,
      createdAt: "2026-01-01T00:00:00Z",
      completedNodeIds: [],
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: [],
      state,
    });
    const checkpoints = [
      checkpoint(0, { input: "first", nodes: { a: 1 }, steps: ["a"] }),
      checkpoint(1, { nodes: { a: 1, b: 2 }, steps: ["a", "b"] }),
      checkpoint(2, { nodes: { b: 2 }, steps: ["a", "b"] }),
      checkpoint(3, { input: null, nodes: { b: 3, c: 4 }, steps: ["a", "b", "c"] }),
      checkpoint(4, { input: null, nodes: {}, steps: ["x"] }),
    ];
    const workflow = linearWorkflow(1);
    const create: WorkflowRunCreate = {
      workflow,
      input: { input: "first" },
      run: {
        id: "run-removed",
        workflowId: workflow.id,
        traceId: "trace-removed",
        status: "succeeded",
        startedAt: "2026-01-01T00:00:00Z",
        endedAt: "2026-01-01T00:00:01Z",
        supersteps: 5,
        output: null,
        steps: [],
        checkpoints,
      },
    };
    const file = await databaseFile();
    const delta = await deltaStore(file);
    await delta.save(create);
    expect(deltaCount(rawPayload(file, "run-removed"))).toBeGreaterThan(0);
    expect((await delta.get("run-removed"))?.run.checkpoints).toStrictEqual(checkpoints);
    expect((await (await fullStore(file)).get("run-removed"))?.run.checkpoints).toStrictEqual(
      checkpoints,
    );
  });

  it("one file holds full and delta rows, each store reads both, and a save by either rewrites a row in its own form", async () => {
    const file = await databaseFile();
    const full = await fullStore(file),
      delta = await deltaStore(file);
    const a = await completedRun(6),
      b = await completedRun(7);
    await full.save(a);
    await delta.save(b);
    expect(deltaCount(rawPayload(file, a.run.id))).toBe(0);
    expect(deltaCount(rawPayload(file, b.run.id))).toBeGreaterThan(0);
    for (const store of [full, delta]) {
      expect((await store.get(a.run.id))?.run.checkpoints).toStrictEqual(a.run.checkpoints);
      expect((await store.get(b.run.id))?.run.checkpoints).toStrictEqual(b.run.checkpoints);
      expect((await store.list()).map((record) => record.run.checkpoints)).toStrictEqual([
        a.run.checkpoints,
        b.run.checkpoints,
      ]);
    }
    await delta.saveIf(a.run.id, (current) =>
      current === undefined
        ? undefined
        : {
            workflow: current.workflow,
            input: current.input,
            run: current.run,
            createdAt: current.createdAt,
          },
    );
    await full.saveIf(b.run.id, (current) =>
      current === undefined
        ? undefined
        : {
            workflow: current.workflow,
            input: current.input,
            run: current.run,
            createdAt: current.createdAt,
          },
    );
    expect(deltaCount(rawPayload(file, a.run.id))).toBeGreaterThan(0);
    expect(deltaCount(rawPayload(file, b.run.id))).toBe(0);
    expect((await full.get(a.run.id))?.run.checkpoints).toStrictEqual(a.run.checkpoints);
    expect((await delta.get(b.run.id))?.run.checkpoints).toStrictEqual(b.run.checkpoints);
  });

  it("saveIf and saveIfOwned hand the builder full checkpoints, write a delta row, and return full checkpoints", async () => {
    const file = await databaseFile();
    const delta = await deltaStore(file);
    const create = await completedRun(8);
    await delta.save(create);
    let seen: readonly AgentWorkflowCheckpoint[] | undefined;
    const viaSaveIf = await delta.saveIf(create.run.id, (current) => {
      seen = current?.run.checkpoints;
      return create;
    });
    expect(seen).toStrictEqual(create.run.checkpoints);
    expect(viaSaveIf?.run.checkpoints).toStrictEqual(create.run.checkpoints);
    seen = undefined;
    const viaOwned = await delta.saveIfOwned(create.run.id, "owner-1", (current) => {
      seen = current?.run.checkpoints;
      return create;
    });
    expect(seen).toStrictEqual(create.run.checkpoints);
    expect(viaOwned?.run.checkpoints).toStrictEqual(create.run.checkpoints);
    expect(deltaCount(rawPayload(file, create.run.id))).toBe(create.run.checkpoints.length - 1);
    expect((await delta.get(create.run.id))?.run.checkpoints).toStrictEqual(create.run.checkpoints);
  });

  it("the thread checkpointer's appends and final save leave a delta head that reads back as the kept checkpoints", async () => {
    const file = await databaseFile();
    const delta = await deltaStore(file);
    const checkpointer = createWorkflowCheckpointer({ store: delta });
    const workflow = linearWorkflow(20);
    const run = await app().runWorkflow(workflow, "go", {
      threadId: "thread-ckpt",
      maxSupersteps: 30,
      checkpointer,
    });
    expect(run.status).toBe("succeeded");
    const stored = await delta.get(run.id);
    expect(stored?.run.checkpoints).toStrictEqual(
      JSON.parse(
        JSON.stringify(run.checkpoints.slice(-stored!.run.checkpoints.length)),
      ) as AgentWorkflowCheckpoint[],
    );
    expect(stored!.run.checkpoints.length).toBe(10);
    expect(checkpointRowCount(file, run.id)).toBe(0);
    expect(deltaCount(rawPayload(file, run.id))).toBe(9);
    const history = await workflowThreadStateHistory(checkpointer, "thread-ckpt");
    expect(history.map((entry) => entry.checkpointId)).toStrictEqual(
      stored!.run.checkpoints.map((checkpoint) => checkpoint.id).reverse(),
    );
    expect((history[0]!.state.steps as unknown[]).length).toBe(
      (stored!.run.checkpoints.at(-1)!.state.steps as unknown[]).length,
    );
  }, 30_000);

  it("listByThread, findByMetadata, pruneThread and deleteByThread work on delta rows", async () => {
    const file = await databaseFile();
    const delta = await deltaStore(file);
    const first = withMetadata(await completedRun(6), {
      threadId: "thread-1",
      conversationId: "conv-1",
    });
    vi.setSystemTime(new Date("2026-12-26T00:00:01.000Z"));
    const second = withMetadata(await completedRun(9), { threadId: "thread-1" });
    await delta.save(first);
    await delta.save(second);
    const listed = await delta.listByThread("thread-1");
    expect(listed.map((record) => record.id)).toStrictEqual([second.run.id, first.run.id]);
    expect(listed.map((record) => record.run.checkpoints)).toStrictEqual([
      second.run.checkpoints,
      first.run.checkpoints,
    ]);
    const found = await delta.findByMetadata("conversationId", "conv-1");
    expect(found.map((record) => record.run.checkpoints)).toStrictEqual([first.run.checkpoints]);
    const removed = await delta.pruneThread("thread-1", { keep: 2 });
    expect(removed).toBe(first.run.checkpoints.length - 2 + second.run.checkpoints.length - 2);
    expect((await delta.get(first.run.id))?.run.checkpoints).toStrictEqual(
      first.run.checkpoints.slice(-2),
    );
    expect((await delta.get(second.run.id))?.run.checkpoints).toStrictEqual(
      second.run.checkpoints.slice(-2),
    );
    expect(await delta.deleteByThread("thread-1")).toStrictEqual({ runs: 2, checkpoints: 4 });
    expect(await delta.get(first.run.id)).toBeUndefined();
  });
});
