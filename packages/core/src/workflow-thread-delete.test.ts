// Deleting a workflow thread and pruning its old checkpoints: deleteWorkflowThread, pruneWorkflowThread and the
// matching app methods. Local tool steps only; no providers or network. Each test imports the module first, so at the
// base commit every test fails by its own name on the missing function.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, waitStep } from "./framework.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { encryptedWorkflowRunStore, workflowCheckpointKeyRing } from "./workflow-checkpoint-encryption.js";
import { FileWorkflowRunStore, InMemoryWorkflowRunStore, type WorkflowRunStore } from "./workflow-runs.js";
import type { AgentWorkflow } from "./workflow.js";

/** input -> note (adds the input word to the `items` append channel) -> final (the state). */
function notes() {
  const calls: string[] = [];
  const note = tool({ returnsCommand: true,
    name: "note",
    description: "Add a word to the notes.",
    inputSchema: { word: "string" },
    execute: ({ word }: { word: string }) => {
      calls.push(word);
      return { omegaCommand: { update: { items: [word] } } };
    }
  });
  const graph: AgentWorkflow = {
    id: "notes", name: "Notes", entryNodeIds: ["input"], outputNodeId: "final",
    state: { channels: { items: { reducer: "append" } } },
    nodes: [
      { id: "input", kind: "input" },
      { id: "note", kind: "tool", config: { tool: "note", arguments: { word: "{{input.word}}" } } },
      { id: "final", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [
      { id: "input-note", source: "input", target: "note" },
      { id: "note-final", source: "note", target: "final" }
    ]
  };
  return { calls, note, graph };
}

/** input -> reply (waits) -> final (the reply's value). */
const ask = defineWorkflow({
  id: "ask", name: "Ask", outputNodeId: "final",
  steps: [inputStep(), waitStep("reply", { reason: "Waiting for a reply." }), outputStep("final", { inputFrom: "nodes.reply.value" })]
});

/** input -> first -> slow -> final; `slow` is the step a stopped process was running. */
function stoppable(slow: () => Promise<{ done: boolean }>) {
  const first = tool({
    name: "first", description: "Run the first step.", inputSchema: { word: "string" },
    execute: ({ word }: { word: string }) => ({ seen: word })
  });
  const slowTool = tool({ name: "slow", description: "Run the slow step.", inputSchema: {}, execute: slow });
  const graph: AgentWorkflow = {
    id: "stoppable", name: "Stoppable", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "first", kind: "tool", config: { tool: "first", arguments: { word: "{{input.word}}" } } },
      { id: "slow", kind: "tool", config: { tool: "slow", arguments: {} } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.slow.content" } }
    ],
    edges: [
      { id: "input-first", source: "input", target: "first" },
      { id: "first-slow", source: "first", target: "slow" },
      { id: "slow-final", source: "slow", target: "final" }
    ]
  };
  return { tools: [first, slowTool], graph };
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("workflow thread delete and prune", () => {
  const opened: Array<{ close(): void }> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (opened.length > 0) {
      try { opened.pop()?.close(); } catch { /* already closed by the test */ }
    }
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-delete-"));
    dirs.push(dir);
    return dir;
  }
  async function sqlitePath(): Promise<string> {
    return path.join(await tempDir(), "runs.sqlite");
  }
  /** The three stores that support thread lifecycle calls, each fresh. */
  async function eachStore(): Promise<Array<{ name: string; store: WorkflowRunStore }>> {
    const sqlite = await SqliteWorkflowRunStore.open(await sqlitePath());
    opened.push(sqlite);
    return [
      { name: "memory", store: new InMemoryWorkflowRunStore() },
      { name: "file", store: new FileWorkflowRunStore(path.join(await tempDir(), "runs.json")) },
      { name: "sqlite", store: sqlite }
    ];
  }
  function threadOf(record: { readonly metadata?: { readonly threadId?: unknown } | undefined }): unknown {
    return record.metadata?.threadId;
  }

  it("deleteWorkflowThread removes every run of the thread so getWorkflowState returns undefined", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    for (const { name, store } of await eachStore()) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
      expect((await store.list()).filter((record) => threadOf(record) === "t1"), name).toHaveLength(2);
      await mod.deleteWorkflowThread(checkpointer, "t1");
      expect((await store.list()).filter((record) => threadOf(record) === "t1"), name).toEqual([]);
      expect(await app.getWorkflowState("t1", { checkpointer }), name).toBeUndefined();
      expect(await app.getWorkflowStateHistory("t1", { checkpointer }), name).toEqual([]);
    }
  });

  it("deleting one thread leaves other threads and runs without a thread untouched", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    for (const { name, store } of await eachStore()) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "A", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "B", checkpointer });
      await app.runWorkflow(graph, { word: "c" }, { checkpointer });
      const before = await store.list();
      const keep = before.filter((record) => threadOf(record) !== "A").map((record) => record.id).sort();
      expect(keep, name).toHaveLength(2);
      await mod.deleteWorkflowThread(checkpointer, "A");
      const after = await store.list();
      expect(after.map((record) => record.id).sort(), name).toEqual(keep);
      expect(after.find((record) => threadOf(record) === "B")?.run.checkpoints, name)
        .toEqual(before.find((record) => threadOf(record) === "B")?.run.checkpoints);
      expect((await app.getWorkflowState("B", { checkpointer }))?.values, name).toEqual({ items: ["b"] });
    }
  });

  it("the delete receipt counts the runs and checkpoints removed", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    for (const { name, store } of await eachStore()) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
      await app.runWorkflow(graph, { word: "c" }, { threadId: "other", checkpointer });
      const mine = (await store.list()).filter((record) => threadOf(record) === "t1");
      const checkpoints = mine.reduce((sum, record) => sum + record.run.checkpoints.length, 0);
      expect(checkpoints, name).toBeGreaterThan(2);
      expect(await mod.deleteWorkflowThread(checkpointer, "t1"), name).toEqual({ threadId: "t1", runsDeleted: 2, checkpointsDeleted: checkpoints });
      expect(await mod.deleteWorkflowThread(checkpointer, "t1"), name).toEqual({ threadId: "t1", runsDeleted: 0, checkpointsDeleted: 0 });
    }
  });

  it("a thread whose run is still going in this process refuses delete and prune with run_in_progress", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    const store = new InMemoryWorkflowRunStore();
    const reached = deferred();
    const stopped = stoppable(() => { reached.resolve(); return new Promise<{ done: boolean }>(() => undefined); });
    const checkpointer = mod.createWorkflowCheckpointer({ store });
    void createOmega({ tools: stopped.tools }).runWorkflow(stopped.graph, { word: "a" }, { threadId: "t1", checkpointer });
    await reached.promise;
    const [saved] = await store.list();
    expect(saved?.status).toBe("failed");
    const deleting = await mod.deleteWorkflowThread(checkpointer, "t1").then(() => undefined, (error: unknown) => error);
    expect(deleting).toBeInstanceOf(mod.WorkflowThreadBusyError);
    expect((deleting as InstanceType<typeof mod.WorkflowThreadBusyError>).reason).toBe("run_in_progress");
    const pruning = await mod.pruneWorkflowThread(checkpointer, "t1", { keep: "latest" }).then(() => undefined, (error: unknown) => error);
    expect(pruning).toBeInstanceOf(mod.WorkflowThreadBusyError);
    expect((pruning as InstanceType<typeof mod.WorkflowThreadBusyError>).reason).toBe("run_in_progress");
    expect(await store.get(saved!.id)).toEqual(saved);
    // Another thread on the same checkpointer is not busy.
    expect(await mod.deleteWorkflowThread(checkpointer, "elsewhere")).toEqual({ threadId: "elsewhere", runsDeleted: 0, checkpointsDeleted: 0 });
  });

  it("pruneWorkflowThread with keep latest leaves one checkpoint per finished run and the next run on the thread keeps its state", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    for (const { name, store } of await eachStore()) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      const before = (await store.list()).filter((record) => threadOf(record) === "t1");
      const removed = before.reduce((sum, record) => sum + record.run.checkpoints.length - 1, 0);
      expect(removed, name).toBeGreaterThan(0);
      const receipt = await mod.pruneWorkflowThread(checkpointer, "t1", { keep: "latest" });
      expect(receipt, name).toEqual({ threadId: "t1", runsDeleted: 0, checkpointsDeleted: removed });
      const after = (await store.list()).filter((record) => threadOf(record) === "t1");
      expect(after.map((record) => record.run.checkpoints.length), name).toEqual([1]);
      expect(after[0]!.run.checkpoints[0]!.id, name).toBe(before[0]!.run.checkpoints.at(-1)!.id);
      expect((await app.getWorkflowState("t1", { checkpointer }))?.values, name).toEqual({ items: ["a"] });
      const next = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
      expect(next.output, name).toEqual({ items: ["a", "b"] });
    }
  });

  it("pruning a waiting run keeps the checkpoint it resumes from, and the next call on the thread resumes it", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    for (const { name, store } of await eachStore()) {
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega();
      const waiting = await app.runWorkflow(ask, { ticket: "T-1" }, { threadId: "t1", checkpointer });
      expect(waiting.status, name).toBe("waiting");
      await mod.pruneWorkflowThread(checkpointer, "t1", { keep: "latest" });
      const [record] = await store.list();
      expect(record!.status, name).toBe("waiting");
      expect(record!.run.checkpoints.length, name).toBeGreaterThanOrEqual(1);
      const done = await app.runWorkflow(ask, "yes", { threadId: "t1", checkpointer });
      expect(done.status, name).toBe("succeeded");
      expect(done.output, name).toBe("yes");
      expect(done.id, name).toBe(waiting.id);
    }
  });

  it("pruneWorkflowThread with a number keeps that many newest checkpoints and leaves createdAt and the thread order unchanged", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    const dbPath = await sqlitePath();
    const writer = await SqliteWorkflowRunStore.open(dbPath);
    opened.push(writer);
    const stores: Array<{ name: string; store: WorkflowRunStore }> = [
      { name: "memory", store: new InMemoryWorkflowRunStore() },
      { name: "file", store: new FileWorkflowRunStore(path.join(await tempDir(), "runs.json")) },
      { name: "sqlite", store: writer }
    ];
    for (const { name, store } of stores) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
      const before = await store.listByThread!("t1");
      expect(before, name).toHaveLength(2);
      for (const record of before) expect(record.run.checkpoints.length, name).toBeGreaterThan(2);
      const expectedRemoved = before.reduce((sum, record) => sum + record.run.checkpoints.length - 2, 0);
      const receipt = await mod.pruneWorkflowThread(checkpointer, "t1", { keep: 2 });
      expect(receipt.checkpointsDeleted, name).toBe(expectedRemoved);
      const check = async (reader: WorkflowRunStore) => {
        const after = await reader.listByThread!("t1");
        expect(after.map((record) => record.id), name).toEqual(before.map((record) => record.id));
        for (const [index, record] of after.entries()) {
          const was = before[index]!;
          expect(record.createdAt, name).toBe(was.createdAt);
          expect(record.updatedAt, name).toBe(was.updatedAt);
          expect(record.metadata, name).toEqual(was.metadata);
          expect(record.run.steps, name).toEqual(was.run.steps);
          expect(record.run.checkpoints.map((checkpoint) => checkpoint.id), name).toEqual(was.run.checkpoints.slice(-2).map((checkpoint) => checkpoint.id));
        }
      };
      await check(store);
    }
    // SQLite: the pruned rows survive a reopen, and the checkpoint count column follows.
    writer.close();
    const reader = await SqliteWorkflowRunStore.open(dbPath);
    opened.push(reader);
    const reread = await reader.listByThread!("t1");
    expect(reread.map((record) => record.run.checkpoints.length)).toEqual([2, 2]);
  });

  it("a store without the method, and the encrypted run store over one, refuse with the typed unsupported error before anything is removed", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    const inner = new InMemoryWorkflowRunStore();
    const plain: WorkflowRunStore = {
      save: (record) => inner.save(record),
      get: (id) => inner.get(id),
      list: (status) => inner.list(status)
    };
    // The encrypted store has the thread methods exactly when its inner store has them (see workflow-checkpoint-encryption-thread.test.ts).
    const encryptedBacking = new InMemoryWorkflowRunStore();
    const encryptedInner: WorkflowRunStore = {
      save: (record) => encryptedBacking.save(record),
      get: (id) => encryptedBacking.get(id),
      list: (status) => encryptedBacking.list(status)
    };
    const encrypted = encryptedWorkflowRunStore(encryptedInner, {
      keys: workflowCheckpointKeyRing({ currentKeyId: "k1", keys: { k1: new Uint8Array(32).fill(7) } })
    });
    for (const [name, store, backing] of [["plain", plain, inner], ["encrypted", encrypted, encryptedBacking]] as const) {
      const { note, graph } = notes();
      const checkpointer = mod.createWorkflowCheckpointer({ store });
      const app = createOmega({ tools: [note] });
      await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      const before = await backing.list();
      expect(before, name).toHaveLength(1);
      const refusedDelete = await mod.deleteWorkflowThread(checkpointer, "t1").then(() => undefined, (error: unknown) => error);
      expect(refusedDelete, name).toBeInstanceOf(mod.WorkflowThreadLifecycleUnsupportedError);
      expect((refusedDelete as InstanceType<typeof mod.WorkflowThreadLifecycleUnsupportedError>).operation, name).toBe("delete");
      expect((refusedDelete as InstanceType<typeof mod.WorkflowThreadLifecycleUnsupportedError>).code, name).toBe("workflow_thread_lifecycle_unsupported");
      const refusedPrune = await mod.pruneWorkflowThread(checkpointer, "t1", { keep: "latest" }).then(() => undefined, (error: unknown) => error);
      expect(refusedPrune, name).toBeInstanceOf(mod.WorkflowThreadLifecycleUnsupportedError);
      expect((refusedPrune as InstanceType<typeof mod.WorkflowThreadLifecycleUnsupportedError>).operation, name).toBe("prune");
      expect(await backing.list(), name).toEqual(before);
    }
  });

  it("invalid keep values throw RangeError and a foreign checkpointer throws TypeError", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = mod.createWorkflowCheckpointer({ store });
    for (const keep of [0, -1, 1.5, "all", Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(mod.pruneWorkflowThread(checkpointer, "t1", { keep } as never), String(keep)).rejects.toBeInstanceOf(RangeError);
    }
    await expect(mod.pruneWorkflowThread(checkpointer, "t1", null as never)).rejects.toBeInstanceOf(TypeError);
    await expect(mod.pruneWorkflowThread(checkpointer, "", { keep: "latest" })).rejects.toBeInstanceOf(TypeError);
    await expect(mod.deleteWorkflowThread(checkpointer, "")).rejects.toBeInstanceOf(TypeError);
    await expect(mod.deleteWorkflowThread({ store } as never, "t1")).rejects.toBeInstanceOf(TypeError);
    await expect(mod.pruneWorkflowThread({ store } as never, "t1", { keep: "latest" })).rejects.toBeInstanceOf(TypeError);
  });

  it("app.deleteWorkflowThread and app.pruneWorkflowThread use the app's own checkpointer when none is given", async () => {
    await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    expect(typeof app.deleteWorkflowThread).toBe("function");
    expect(typeof app.pruneWorkflowThread).toBe("function");
    await app.runWorkflow(graph, { word: "a" }, { threadId: "t1" });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1" });
    const pruned = await app.pruneWorkflowThread("t1", { keep: "latest" });
    expect(pruned.runsDeleted).toBe(0);
    expect(pruned.checkpointsDeleted).toBeGreaterThan(0);
    const state = await app.getWorkflowState("t1");
    expect(state?.values).toEqual({ items: ["a", "b"] });
    expect(state?.runId).toBe(second.id);
    const deleted = await app.deleteWorkflowThread("t1");
    expect(deleted).toMatchObject({ threadId: "t1", runsDeleted: 2 });
    expect(await app.getWorkflowState("t1")).toBeUndefined();
  });

  it("a thread whose run has no saved round yet (durability exit) refuses delete and prune with run_in_progress", async () => {
    const mod = await import("./workflow-thread-checkpointer.js");
    expect(typeof mod.deleteWorkflowThread).toBe("function");
    expect(typeof mod.pruneWorkflowThread).toBe("function");
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = mod.createWorkflowCheckpointer({ store, durability: "exit" });
    const { note, graph } = notes();
    await createOmega({ tools: [note] }).runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
    const before = await store.list();
    expect(before).toHaveLength(1);
    const reached = deferred();
    const stopped = stoppable(() => { reached.resolve(); return new Promise<{ done: boolean }>(() => undefined); });
    void createOmega({ tools: stopped.tools }).runWorkflow(stopped.graph, { word: "b" }, { threadId: "t1", checkpointer });
    await reached.promise;
    // Under exit the running call has written nothing yet: only the finished run's row is stored.
    expect(await store.list()).toEqual(before);
    const deleting = await mod.deleteWorkflowThread(checkpointer, "t1").then(() => undefined, (error: unknown) => error);
    expect(deleting).toBeInstanceOf(mod.WorkflowThreadBusyError);
    expect((deleting as InstanceType<typeof mod.WorkflowThreadBusyError>).reason).toBe("run_in_progress");
    const pruning = await mod.pruneWorkflowThread(checkpointer, "t1", { keep: "latest" }).then(() => undefined, (error: unknown) => error);
    expect(pruning).toBeInstanceOf(mod.WorkflowThreadBusyError);
    expect((pruning as InstanceType<typeof mod.WorkflowThreadBusyError>).reason).toBe("run_in_progress");
    expect(await store.list()).toEqual(before);
  });

  it("app.pruneWorkflowThread with no options object throws the options TypeError", async () => {
    await import("./workflow-thread-checkpointer.js");
    const app = createOmega();
    expect(typeof app.pruneWorkflowThread).toBe("function");
    const refused = await app.pruneWorkflowThread("t1", undefined as never).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as TypeError).message).toBe("pruneThread options must be an object.");
  });
});
