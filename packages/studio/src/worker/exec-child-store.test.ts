// A worker process writes a run's descendants to the Studio store file. A store with no file (:memory:) is the parent's alone,
// so the worker sends each write over its channel and the parent records it: nested history works on an in-memory store too.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentWorkflow, JsonObject } from "@omega/core";
import { InMemoryWorkflowChildCheckpointStore, SqliteWorkflowChildCheckpointStore } from "@omega/core";
import { executeWorkerAttempt } from "./exec.js";
import { StudioRemoteAttempts } from "./attempts.js";
import { applyStudioChildStoreCall } from "./child-store-channel.js";

const leaf: AgentWorkflow = {
  id: "leaf", name: "Leaf", outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }],
  edges: [{ id: "a", source: "in", target: "out" }]
};
const flat = leaf;
const nesting: AgentWorkflow = {
  id: "nesting", name: "Nesting", outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "kid", kind: "workflow", config: { workflow: leaf as unknown as JsonObject } }, { id: "final", kind: "output", config: { inputFrom: "nodes.kid" } }],
  edges: [{ id: "a", source: "input", target: "kid" }, { id: "b", source: "kid", target: "final" }]
};

const run = (workflow: AgentWorkflow, extra: Record<string, unknown>, childStore?: (message: { attempt: string; op: string; args: unknown[] }) => Promise<unknown>) => executeWorkerAttempt({
  fixtures: new Map([["entry", { workflow }]]),
  sendEvent: async () => ({}),
  askTool: async () => ({ approved: false, reason: "No tools in this fixture." }),
  ...(childStore === undefined ? {} : { childStore })
} as Parameters<typeof executeWorkerAttempt>[0], { entryId: "entry", attempt: `attempt-${Math.random()}`, input: { value: 1 }, context: {}, liveBreakpoints: false, ...extra } as Parameters<typeof executeWorkerAttempt>[1]);

describe("a worker run on a store with no file", () => {
  it("sends the descendants' history to the parent, which records it", async () => {
    const parentStore = new InMemoryWorkflowChildCheckpointStore();
    const seen: string[] = [];
    const finished = await run(nesting, { childCheckpointsUnreachable: true }, async (message) => {
      seen.push(message.op);
      return applyStudioChildStoreCall(parentStore, message as never);
    });
    expect(finished.status).toBe("succeeded");
    expect(await parentStore.size()).toBe(1);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("answers a nested run that has no channel to the parent with a fixed, client-side code, not an internal error", async () => {
    await expect(run(nesting, { childCheckpointsUnreachable: true })).rejects.toMatchObject({ status: 409, code: "child_store_unreachable" });
  });

  it("runs a workflow that nests nothing", async () => {
    expect((await run(flat, { childCheckpointsUnreachable: true })).status).toBe("succeeded");
  });

  it("runs a nesting workflow when the store has a file or no child store is asked for", async () => {
    expect((await run(nesting, {})).status).toBe("succeeded");
  });

  it("finds a nested workflow held by a top-level node of any kind, not only by a workflow node", async () => {
    const deep: AgentWorkflow = {
      id: "deep", name: "Deep", outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "wrap", kind: "decision", config: { workflow: nesting as unknown as JsonObject } }, { id: "out", kind: "output", config: { inputFrom: "nodes.in" } }],
      edges: [{ id: "a", source: "in", target: "wrap" }, { id: "b", source: "wrap", target: "out" }]
    };
    await expect(run(deep, { childCheckpointsUnreachable: true })).rejects.toMatchObject({ code: "child_store_unreachable" });
  });
});

describe("the attempt message a store without a file produces", () => {
  async function sent(childCheckpoints: unknown): Promise<Record<string, unknown>> {
    const calls: Array<Record<string, unknown>> = [];
    const ipc = {
      call: async (_name: string, params: Record<string, unknown>) => { calls.push(params); return { id: "run", status: "succeeded", steps: [], checkpoints: [] }; },
      notify: () => undefined, handle: () => undefined
    };
    const attempts = new StudioRemoteAttempts(() => undefined, true);
    await attempts.run(ipc as never, 1, { entryId: "entry", input: {}, options: { childCheckpoints } as never });
    return calls[0]!;
  }

  it("says the child store is unreachable when it names no file, and names the file when it has one", async () => {
    const sqliteModule = "node:sqlite";
    const { DatabaseSync } = await import(sqliteModule) as { DatabaseSync: new (location: string) => never };
    const noFile = await sent(new SqliteWorkflowChildCheckpointStore(new DatabaseSync(":memory:")));
    expect(noFile.childCheckpointsUnreachable).toBe(true);
    expect(noFile.childCheckpointsLocation).toBeUndefined();
    const withFile = await sent(new SqliteWorkflowChildCheckpointStore(new DatabaseSync(":memory:"), { location: "/tmp/studio.sqlite" }));
    expect(withFile.childCheckpointsLocation).toBe("/tmp/studio.sqlite");
    expect(withFile.childCheckpointsUnreachable).toBeUndefined();
    expect((await sent(undefined)).childCheckpointsUnreachable).toBeUndefined();
  });
});

describe("a worker run recorded under the id its caller names", () => {
  const dirs: string[] = [];
  afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

  it("writes its descendants' rows under that id", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-run-id-"));
    dirs.push(dir);
    const location = path.join(dir, "studio.sqlite");
    const sqliteModule = "node:sqlite";
    const { DatabaseSync } = await import(sqliteModule) as { DatabaseSync: new (file: string) => { exec(sql: string): void; prepare(sql: string): { all(): unknown[] }; close(): void } };
    const seed = new DatabaseSync(location);
    new SqliteWorkflowChildCheckpointStore(seed as never);
    seed.close();
    const finished = await run(nesting, { childCheckpointsLocation: location, childCheckpointsRunId: "studio-run" });
    expect(finished.status).toBe("succeeded");
    const db = new DatabaseSync(location);
    try {
      const parents = (db.prepare("SELECT parent_run_id FROM omega_child_checkpoint_runs").all() as Array<{ parent_run_id: string }>).map((row) => row.parent_run_id);
      expect(parents).toEqual(["studio-run"]);
    } finally { db.close(); }
  });

  it("is carried in the attempt message when the app run names it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ipc = {
      call: async (_name: string, params: Record<string, unknown>) => { calls.push(params); return { id: "run", status: "succeeded", steps: [], checkpoints: [] }; },
      notify: () => undefined, handle: () => undefined
    };
    await new StudioRemoteAttempts(() => undefined, true).run(ipc as never, 1, { entryId: "entry", input: {}, options: { childCheckpointsRunId: "studio-run" } as never });
    expect(calls[0]!.childCheckpointsRunId).toBe("studio-run");
  });
});

describe("the parent's answer to a worker's child store call", () => {
  it("applies a call to the store of the attempt in flight, and refuses a call for an attempt it does not have", async () => {
    const handlers = new Map<string, (message: never) => Promise<unknown>>();
    const store = new InMemoryWorkflowChildCheckpointStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let attemptId = "";
    const ipc = {
      handle: (name: string, handler: (message: never) => Promise<unknown>) => { handlers.set(name, handler); },
      notify: () => undefined,
      call: async (_name: string, params: Record<string, unknown>) => { attemptId = params.attempt as string; await gate; return { id: "run", status: "succeeded", steps: [], checkpoints: [] }; }
    };
    const attempts = new StudioRemoteAttempts(() => undefined, true);
    attempts.bind(ipc as never);
    const running = attempts.run(ipc as never, 1, { entryId: "entry", input: {}, options: { childCheckpoints: store } as never });
    while (attemptId === "") await new Promise((resolve) => setTimeout(resolve, 1));
    const handle = handlers.get("childStore")!;
    await handle({ attempt: attemptId, op: "recordChild", args: [{ childRunId: "c", workflowId: "w", parentRunId: "p", nodeId: "kid", checkpoints: [] }] } as never);
    expect(await store.size()).toBe(1);
    await expect(handle({ attempt: "another", op: "size", args: [] } as never)).rejects.toThrow(/no attempt/i);
    release();
    await running;
  });
});
