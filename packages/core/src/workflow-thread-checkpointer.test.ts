// Thread-scoped workflow checkpoints: app.runWorkflow with threadId and checkpointer, app.getWorkflowState and
// app.getWorkflowStateHistory. Local tool steps only; no providers or network. Each test imports the new module first,
// so at the base commit every test fails by name on the missing module.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, waitStep } from "./framework.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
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
  const firstCalls: string[] = [];
  const first = tool({
    name: "first", description: "Run the first step.", inputSchema: { word: "string" },
    execute: ({ word }: { word: string }) => { firstCalls.push(word); return { seen: word }; }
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
  return { firstCalls, tools: [first, slowTool], graph };
}

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("workflow thread checkpointer", () => {
  const opened: Array<{ close(): void }> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (opened.length > 0) {
      try { opened.pop()?.close(); } catch { /* already closed by the test */ }
    }
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  async function sqlitePath(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-thread-checkpointer-"));
    dirs.push(dir);
    return path.join(dir, "runs.sqlite");
  }

  it("two invokes on one thread accumulate an append channel", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const { calls, note, graph } = notes();
    const checkpointer = createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore() });
    const app = createOmega({ tools: [note] });
    const first = await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
    expect(first.output).toEqual({ items: ["a"] });
    expect(second.status).toBe("succeeded");
    expect(second.output).toEqual({ items: ["a", "b"] });
    expect(second.id).not.toBe(first.id);
    expect(calls).toEqual(["a", "b"]);
  });

  it("a waiting run on the thread resumes on the next invoke, with that input as the answer", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega();
    const waiting = await app.runWorkflow(ask, { ticket: "T-1" }, { threadId: "t1", checkpointer });
    expect(waiting.status).toBe("waiting");
    const done = await app.runWorkflow(ask, "yes", { threadId: "t1", checkpointer });
    expect(done.status).toBe("succeeded");
    expect(done.output).toBe("yes");
    expect(done.id).toBe(waiting.id);
    const records = await store.list();
    expect(records.map((record) => [record.id, record.status, record.metadata?.threadId])).toEqual([[waiting.id, "succeeded", "t1"]]);
    expect(records[0]!.input.input).toEqual({ ticket: "T-1" });
  });

  it("two threads stay isolated", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const checkpointer = createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore() });
    const app = createOmega({ tools: [note] });
    await app.runWorkflow(graph, { word: "a" }, { threadId: "A", checkpointer });
    const other = await app.runWorkflow(graph, { word: "c" }, { threadId: "B", checkpointer });
    const again = await app.runWorkflow(graph, { word: "b" }, { threadId: "A", checkpointer });
    expect(other.output).toEqual({ items: ["c"] });
    expect(again.output).toEqual({ items: ["a", "b"] });
    expect((await app.getWorkflowState("B", { checkpointer }))?.values).toEqual({ items: ["c"] });
  });

  it("getWorkflowState returns the thread's latest state from the app's own checkpointer", async () => {
    await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    await app.runWorkflow(graph, { word: "a" }, { threadId: "t1" });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1" });
    const state = await app.getWorkflowState("t1");
    expect(state?.values).toEqual({ items: ["a", "b"] });
    expect(state?.status).toBe("succeeded");
    expect(state?.nextNodeIds).toEqual([]);
    expect(state?.runId).toBe(second.id);
    expect(state?.checkpointId).toBe(second.checkpoints.at(-1)!.id);
    expect(await app.getWorkflowState("t2")).toBeUndefined();
  });

  it("getWorkflowStateHistory lists the thread's checkpoints newest first, with a limit", async () => {
    await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const first = await app.runWorkflow(graph, { word: "a" }, { threadId: "t1" });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1" });
    const newestFirst = [...second.checkpoints].reverse().concat([...first.checkpoints].reverse()).map((checkpoint) => checkpoint.id);
    const all = await app.getWorkflowStateHistory("t1");
    expect(all.map((snapshot) => snapshot.checkpointId)).toEqual(newestFirst);
    expect(all.map((snapshot) => snapshot.runId)).toEqual([
      ...second.checkpoints.map(() => second.id), ...first.checkpoints.map(() => first.id)
    ]);
    const limit = second.checkpoints.length + 1;
    expect((await app.getWorkflowStateHistory("t1", { limit })).map((snapshot) => snapshot.checkpointId)).toEqual(newestFirst.slice(0, limit));
    await expect(app.getWorkflowStateHistory("t1", { limit: 0 })).rejects.toThrow(RangeError);
  });

  it("a stopped run resumes from its saved checkpoint, and a busy thread refuses a second run", async () => {
    const { createWorkflowCheckpointer, WorkflowThreadBusyError } = await import("./workflow-thread-checkpointer.js");
    const store = new InMemoryWorkflowRunStore();
    const reached = deferred();
    // The first process stops inside `slow`: its run is never awaited and never resumes.
    const stopped = stoppable(() => { reached.resolve(); return new Promise<{ done: boolean }>(() => undefined); });
    const firstCheckpointer = createWorkflowCheckpointer({ store });
    void createOmega({ tools: stopped.tools }).runWorkflow(stopped.graph, { word: "a" }, { threadId: "t1", checkpointer: firstCheckpointer });
    await reached.promise;
    const [saved] = await store.list();
    expect(saved?.status).toBe("failed");
    expect(saved?.run.checkpoints.at(-1)?.nextNodeIds).toEqual(["slow"]);
    await expect(createOmega({ tools: stopped.tools }).runWorkflow(stopped.graph, { word: "x" }, { threadId: "t1", checkpointer: firstCheckpointer }))
      .rejects.toBeInstanceOf(WorkflowThreadBusyError);

    // A second process: a new app and checkpointer over the same store.
    const later = stoppable(async () => ({ done: true }));
    const resumed = await createOmega({ tools: later.tools }).runWorkflow(later.graph, { word: "a" }, {
      threadId: "t1", checkpointer: createWorkflowCheckpointer({ store })
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual({ done: true });
    expect(resumed.id).toBe(saved!.id);
    expect(later.firstCalls).toEqual([]);
    expect(stopped.firstCalls).toEqual(["a"]);
    const records = await store.list();
    expect(records.map((record) => record.status)).toEqual(["succeeded"]);
    expect(records[0]!.metadata?.workflowCheckpointRunning).toBeUndefined();
  });

  it("exit durability writes nothing until the run ends", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const store = new InMemoryWorkflowRunStore();
    const reached = deferred();
    const stopped = stoppable(() => { reached.resolve(); return new Promise<{ done: boolean }>(() => undefined); });
    void createOmega({ tools: stopped.tools }).runWorkflow(stopped.graph, { word: "a" }, {
      threadId: "t1", checkpointer: createWorkflowCheckpointer({ store, durability: "exit" })
    });
    await reached.promise;
    expect(await store.list()).toEqual([]);
  });

  it("works with the SQLite run store across a reopen", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const dbPath = await sqlitePath();
    const { note, graph } = notes();
    const writer = await SqliteWorkflowRunStore.open(dbPath);
    opened.push(writer);
    const app = createOmega({ tools: [note] });
    await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer: createWorkflowCheckpointer({ store: writer }) });
    await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer: createWorkflowCheckpointer({ store: writer }) });
    writer.close();

    const reader = await SqliteWorkflowRunStore.open(dbPath);
    opened.push(reader);
    const checkpointer = createWorkflowCheckpointer({ store: reader });
    const fresh = createOmega({ tools: [note] });
    expect((await fresh.getWorkflowState("t1", { checkpointer }))?.values).toEqual({ items: ["a", "b"] });
    const third = await fresh.runWorkflow(graph, { word: "c" }, { threadId: "t1", checkpointer });
    expect(third.output).toEqual({ items: ["a", "b", "c"] });
    expect((await reader.listByThread!("t1", { limit: 2 })).map((record) => record.id)[0]).toBe(third.id);
  });

  it.each([
    ["InMemoryWorkflowRunStore", async () => new InMemoryWorkflowRunStore() as WorkflowRunStore],
    ["FileWorkflowRunStore", async () => new FileWorkflowRunStore(path.join(path.dirname(await sqlitePath()), "runs.json")) as WorkflowRunStore],
    ["SqliteWorkflowRunStore", async () => {
      const store = await SqliteWorkflowRunStore.open(await sqlitePath());
      opened.push(store);
      return store as WorkflowRunStore;
    }]
  ])("%s lists a thread's runs newest first, with a limit", async (_name, open) => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const store = await open();
    const { note, graph } = notes();
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega({ tools: [note] });
    const one = await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
    await app.runWorkflow(graph, { word: "z" }, { threadId: "t2", checkpointer });
    const two = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
    expect((await store.listByThread!("t1")).map((record) => record.id)).toEqual([two.id, one.id]);
    expect((await store.listByThread!("t1", { limit: 1 })).map((record) => record.id)).toEqual([two.id]);
    expect(await store.listByThread!("t3")).toEqual([]);
  });

  it("an aborted signal rejects before the thread is read", async () => {
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const { calls, note, graph } = notes();
    const store = new InMemoryWorkflowRunStore();
    const read = vi.spyOn(store, "listByThread");
    const controller = new AbortController();
    controller.abort();
    await expect(createOmega({ tools: [note] }).runWorkflow(graph, { word: "a" }, {
      threadId: "t1", checkpointer: createWorkflowCheckpointer({ store }), signal: controller.signal
    })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("without a threadId or checkpointer a run is unchanged and nothing is saved", async () => {
    await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const first = await app.runWorkflow(graph, { word: "a" });
    const second = await app.runWorkflow(graph, { word: "b" });
    expect(first.output).toEqual({ items: ["a"] });
    expect(second.output).toEqual({ items: ["b"] });
    expect(second.metadata?.threadId).toBeUndefined();
    expect(await app.getWorkflowState("t1")).toBeUndefined();
    expect(await app.getWorkflowStateHistory("t1")).toEqual([]);
    await expect(app.runWorkflow(graph, { word: "c" }, { threadId: "" })).rejects.toThrow(TypeError);
  });

  it("a finished run that still carries the running mark starts a new run on the thread", async () => {
    const { createWorkflowCheckpointer, WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY } = await import("./workflow-thread-checkpointer.js");
    const { note, graph } = notes();
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega({ tools: [note] });
    const first = await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
    // A run continued by hand (continueWorkflowRunRecord keeps the record's metadata) can end succeeded with the mark.
    const record = (await store.get(first.id))!;
    await store.save({
      workflow: record.workflow, input: record.input, run: record.run, createdAt: record.createdAt,
      metadata: { ...record.metadata, [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: "left" }
    });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
    expect(second.status).toBe("succeeded");
    expect(second.id).not.toBe(first.id);
    expect(second.output).toEqual({ items: ["a", "b"] });
  });
});
