// Thread lookup, delete and prune through encryptedWorkflowRunStore: the encrypted store keeps thread_id semantics
// (LangGraph's EncryptedSerializer on a checkpointer). Local tool steps only; no providers or network. At the base commit
// the wrapper has no thread methods, so every test fails by its own name except the last one, which guards that the thread
// methods stay absent over an inner store that has none.
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOmega, tool } from "./framework.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { encryptedWorkflowRunStore, workflowCheckpointKeyRing, WorkflowCheckpointEncryptionError } from "./workflow-checkpoint-encryption.js";
import { createWorkflowCheckpointer, deleteWorkflowThread, pruneWorkflowThread, WorkflowThreadLifecycleUnsupportedError } from "./workflow-thread-checkpointer.js";
import { InMemoryWorkflowRunStore, type WorkflowRunStore } from "./workflow-runs.js";
import type { AgentWorkflow } from "./workflow.js";

const workflowRunThreadIdOf = (record: { metadata?: { threadId?: unknown } }): string | undefined => typeof record.metadata?.threadId === "string" ? record.metadata.threadId : undefined;
const THREAD = "thread-ledger-7f3a";
const OTHER = "thread-archive-91c2";

/** input -> note (adds the input word to the `items` append channel) -> final (the state). */
function notes() {
  const note = tool({
    name: "note", description: "Add a word to the notes.", inputSchema: { word: "string" }, returnsCommand: true,
    execute: ({ word }: { word: string }) => ({ omegaCommand: { update: { items: [word] } } })
  });
  const graph: AgentWorkflow = {
    id: "notes", name: "Notes", entryNodeIds: ["input"], outputNodeId: "final",
    state: { channels: { items: { reducer: "append" } } },
    nodes: [
      { id: "input", kind: "input" },
      { id: "note", kind: "tool", config: { tool: "note", arguments: { word: "{{input.word}}" } } },
      { id: "final", kind: "output", config: { inputFrom: "state" } }
    ],
    edges: [{ id: "input-note", source: "input", target: "note" }, { id: "note-final", source: "note", target: "final" }]
  };
  return { note, graph };
}

function ring(ids: readonly string[] = ["k1"], current: string = ids[0]!, bytes: Record<string, Uint8Array> = {}) {
  for (const id of ids) bytes[id] ??= new Uint8Array(randomBytes(32));
  return { bytes, keys: workflowCheckpointKeyRing({ currentKeyId: current, keys: bytes }) };
}

describe("encryptedWorkflowRunStore thread operations", () => {
  const opened: Array<{ close(): void }> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (opened.length > 0) { try { opened.pop()?.close(); } catch { /* closed by the test */ } }
    while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
  });
  async function sqlitePath(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-encrypted-thread-"));
    dirs.push(dir);
    return path.join(dir, "runs.sqlite");
  }
  async function openSqlite(file: string): Promise<SqliteWorkflowRunStore> {
    const store = await SqliteWorkflowRunStore.open(file);
    opened.push(store);
    return store;
  }

  it("finds a thread from a new store and checkpointer on the same database, and the next run continues it", async () => {
    const file = await sqlitePath();
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const first = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(await openSqlite(file), { keys }) });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: first });
    const second = await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer: first });

    const other = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(await openSqlite(file), { keys }) });
    const state = await createOmega({ tools: [note] }).getWorkflowState(THREAD, { checkpointer: other });
    expect(state?.values).toEqual({ items: ["a", "b"] });
    expect(state?.runId).toBe(second.id);
    const next = await createOmega({ tools: [note] }).runWorkflow(graph, { word: "c" }, { threadId: THREAD, checkpointer: other });
    expect(next.output).toEqual({ items: ["a", "b", "c"] });
    expect(await app.getWorkflowState("nobody", { checkpointer: other })).toBeUndefined();
  });

  it("listByThread returns decrypted runs newest first, isolates threads and honours limit", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const store = encryptedWorkflowRunStore(new InMemoryWorkflowRunStore(), { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    const a = await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    const b = await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "z" }, { threadId: OTHER, checkpointer });
    const listed = await store.listByThread!(THREAD);
    expect(listed.map((record) => record.id)).toEqual([b.id, a.id]);
    expect(listed.every((record) => record.metadata?.threadId === THREAD)).toBe(true);
    expect(listed[0]!.run.checkpoints.length).toBeGreaterThan(0);
    expect((await store.listByThread!(THREAD, { limit: 1 })).map((record) => record.id)).toEqual([b.id]);
    expect(await store.listByThread!("absent")).toEqual([]);
    await expect(store.listByThread!("")).rejects.toBeInstanceOf(TypeError);
    await expect(store.listByThread!(THREAD, { limit: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it("deleteWorkflowThread removes every run of the thread from the inner store, counts real checkpoints, and leaves other threads", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "c" }, { threadId: OTHER, checkpointer });
    await app.runWorkflow(graph, { word: "d" }, { checkpointer });
    const mine = (await store.list()).filter((record) => record.metadata?.threadId === THREAD);
    const checkpoints = mine.reduce((sum, record) => sum + record.run.checkpoints.length, 0);
    expect(mine).toHaveLength(2);
    expect(checkpoints).toBeGreaterThan(2);
    const innerBefore = (await inner.list()).length;

    const fresh = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys }) });
    expect(await deleteWorkflowThread(fresh, THREAD)).toEqual({ threadId: THREAD, runsDeleted: 2, checkpointsDeleted: checkpoints });
    expect((await inner.list()).length).toBe(innerBefore - 2);
    expect(await app.getWorkflowState(THREAD, { checkpointer: fresh })).toBeUndefined();
    expect((await app.getWorkflowState(OTHER, { checkpointer: fresh }))?.values).toEqual({ items: ["c"] });
    expect(await deleteWorkflowThread(fresh, THREAD)).toEqual({ threadId: THREAD, runsDeleted: 0, checkpointsDeleted: 0 });
  });

  it("pruneWorkflowThread trims the sealed checkpoints of each run, keeps the thread state and the next run, and leaves other threads", async () => {
    const file = await sqlitePath();
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const store = encryptedWorkflowRunStore(await openSqlite(file), { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "c" }, { threadId: OTHER, checkpointer });
    const before = await store.listByThread!(THREAD);
    const untouched = await store.listByThread!(OTHER);
    for (const record of before) expect(record.run.checkpoints.length).toBeGreaterThan(2);
    const expected = before.reduce((sum, record) => sum + record.run.checkpoints.length - 2, 0);

    const fresh = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(await openSqlite(file), { keys }) });
    expect(await pruneWorkflowThread(fresh, THREAD, { keep: 2 })).toEqual({ threadId: THREAD, runsDeleted: 0, checkpointsDeleted: expected });
    const after = await encryptedWorkflowRunStore(await openSqlite(file), { keys }).listByThread!(THREAD);
    expect(after.map((record) => record.id)).toEqual(before.map((record) => record.id));
    for (const [index, record] of after.entries()) {
      const was = before[index]!;
      expect(record.createdAt).toBe(was.createdAt);
      expect(record.status).toBe(was.status);
      expect(record.metadata).toEqual(was.metadata);
      expect(record.run.steps).toEqual(was.run.steps);
      expect(record.run.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(was.run.checkpoints.slice(-2).map((checkpoint) => checkpoint.id));
    }
    expect(await store.listByThread!(OTHER)).toEqual(untouched);
    // A second prune finds nothing more to trim.
    expect(await store.pruneThread!(THREAD, { keep: 2 })).toBe(0);
    expect((await app.getWorkflowState(THREAD, { checkpointer: fresh }))?.values).toEqual({ items: ["a", "b"] });
    const next = await app.runWorkflow(graph, { word: "d" }, { threadId: THREAD, checkpointer: fresh });
    expect(next.output).toEqual({ items: ["a", "b", "d"] });
    await expect(store.pruneThread!(THREAD, { keep: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it("the inner store never holds the thread id or the sealed fields in clear; only a keyed token of the thread id is readable", async () => {
    const { keys } = ring(["k1", "k2"], "k1");
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys }) });
    await app.runWorkflow(graph, { word: "sealed-word-5d1e" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "x" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "y" }, { threadId: OTHER, checkpointer });
    const raw = await inner.list();
    const text = JSON.stringify(raw);
    expect(text).not.toContain(THREAD);
    expect(text).not.toContain(OTHER);
    expect(text).not.toContain("sealed-word-5d1e");
    const tokens = raw.map((record) => (record.metadata as { threadId?: unknown } | undefined)?.threadId);
    expect(tokens.every((token) => typeof token === "string" && token.length > 0)).toBe(true);
    // The same thread gives the same token, another thread another one, and a token carries the key id it was made with.
    const mine = tokens.filter((token) => tokens.filter((other) => other === token).length === 2);
    expect(new Set(mine).size).toBe(1);
    expect(new Set(tokens).size).toBe(2);
    expect(String(tokens[0])).toContain("k1");
    // A different key gives a different token for the same thread: the token is not a plain hash anyone can recompute.
    const rotated = new InMemoryWorkflowRunStore();
    const other = ring(["k1"]);
    await createOmega({ tools: [note] }).runWorkflow(graph, { word: "x" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(rotated, { keys: other.keys }) }) });
    expect((await rotated.list())[0]!.metadata?.threadId).not.toBe(tokens[0]);
  });

  it("a row whose clear token was moved to another thread is not returned for that thread", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "b" }, { threadId: OTHER, checkpointer });
    const rows = await inner.list();
    const [mine, theirs] = rows;
    const moved = { ...mine!, metadata: { ...mine!.metadata, threadId: theirs!.metadata?.threadId } };
    await inner.save({ workflow: moved.workflow, input: moved.input, run: moved.run, createdAt: moved.createdAt, ...(moved.metadata === undefined ? {} : { metadata: moved.metadata }) });
    expect((await store.listByThread!(OTHER)).map((record) => record.metadata?.threadId)).toEqual([OTHER]);
    expect((await app.getWorkflowState(OTHER, { checkpointer }))?.values).toEqual({ items: ["b"] });
  });

  it("prune trims only runs whose sealed thread id matches and delete refuses, when the clear token was moved", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "b" }, { threadId: OTHER, checkpointer });
    const [mine, theirs] = await inner.list();
    // The run of THREAD now carries OTHER's token: a clear-field edit by a writer of the inner store.
    await inner.save({ workflow: mine!.workflow, input: mine!.input, run: mine!.run, createdAt: mine!.createdAt, metadata: { ...mine!.metadata, threadId: theirs!.metadata?.threadId } });
    const forged = (await store.list()).find((record) => record.metadata?.threadId === THREAD)!;
    const honest = (await store.list()).find((record) => record.metadata?.threadId === OTHER)!;
    expect(forged.run.checkpoints.length).toBeGreaterThan(1);
    // Prune of OTHER trims its own run and leaves the forged one whole.
    expect(await store.pruneThread!(OTHER, { keep: 1 })).toBe(honest.run.checkpoints.length - 1);
    expect((await store.get(forged.id))?.run.checkpoints).toEqual(forged.run.checkpoints);
    // Delete of OTHER would remove the moved row with the token, so it refuses before removing anything.
    const snapshot = JSON.stringify(await inner.list());
    await expect(store.deleteByThread!(OTHER)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
    expect(JSON.stringify(await inner.list())).toBe(snapshot);
  });

  it("delete keeps a row the thread's token selects that does not open and was sealed under another key, and reports it", async () => {
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const bytes: Record<string, Uint8Array> = {};
    const { keys } = ring(["k1"], "k1", bytes);
    const store = encryptedWorkflowRunStore(inner, { keys });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store }) });
    await app.runWorkflow(graph, { word: "b" }, { threadId: OTHER, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: ring(["g", "k1"], "g", bytes).keys }) }) });
    const mine = (await inner.list()).find((row) => String(row.metadata?.threadId).startsWith("omega-ti.k1."))!;
    const theirs = (await inner.list()).find((row) => row.id !== mine.id)!;
    // The run of OTHER, sealed under a key this store lacks, carries THREAD's k1 token.
    await inner.save({ workflow: theirs.workflow, input: theirs.input, run: theirs.run, createdAt: theirs.createdAt, metadata: { ...theirs.metadata, threadId: mine.metadata?.threadId } });
    const snapshot = JSON.stringify(await inner.list());
    await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
    expect(JSON.stringify(await inner.list())).toBe(snapshot);
  });

  it("delete keeps a row whose token matches but whose sealed thread id differs, and reports it with unattributed_record", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    await app.runWorkflow(graph, { word: "b" }, { threadId: OTHER, checkpointer });
    const [mine, theirs] = await inner.list();
    // The run of THREAD carries OTHER's token, so OTHER's token selects it while it opens to THREAD.
    await inner.save({ workflow: mine!.workflow, input: mine!.input, run: mine!.run, createdAt: mine!.createdAt, metadata: { ...mine!.metadata, threadId: theirs!.metadata?.threadId } });
    const snapshot = JSON.stringify(await inner.list());
    const failure = await store.deleteByThread!(OTHER).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect(failure).toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
    expect(await inner.get(mine!.id)).toBeDefined();
    expect(JSON.stringify(await inner.list())).toBe(snapshot);
  });

  it("finds runs sealed under a retired key that the ring still holds, listed or not, and a rotated key keeps finding new runs", async () => {
    const file = await sqlitePath();
    const bytes: Record<string, Uint8Array> = {};
    const before = ring(["k1"], "k1", bytes);
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(await openSqlite(file), { keys: before.keys }) }) });
    const rotated = ring(["k1", "k2"], "k2", bytes);
    const without = encryptedWorkflowRunStore(await openSqlite(file), { keys: rotated.keys });
    expect((await without.listByThread!(THREAD)).map((record) => record.metadata?.threadId)).toEqual([THREAD]);
    const withRetired = encryptedWorkflowRunStore(await openSqlite(file), { keys: rotated.keys, threadIndexKeyIds: ["k1"] });
    expect((await withRetired.listByThread!(THREAD)).map((record) => record.metadata?.threadId)).toEqual([THREAD]);
    const checkpointer = createWorkflowCheckpointer({ store: withRetired });
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
    expect((await withRetired.listByThread!(THREAD)).length).toBe(2);
    expect((await app.getWorkflowState(THREAD, { checkpointer }))?.values).toEqual({ items: ["a", "b"] });
    expect(await deleteWorkflowThread(checkpointer, THREAD)).toMatchObject({ runsDeleted: 2 });
  });

  it("after an in-process rotation with no threadIndexKeyIds, lookup and delete still reach runs sealed under the earlier key", async () => {
    const bytes: Record<string, Uint8Array> = {};
    const first = ring(["k1", "k2"], "k1", bytes);
    let current = "k1";
    const keys = { currentKey: () => ({ keyId: current, key: bytes[current]! }), keyFor: (id: string) => first.keys.keyFor(id) };
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys }) });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
    current = "k2";
    expect((await app.getWorkflowState(THREAD, { checkpointer }))?.values).toEqual({ items: ["a"] });
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
    expect((await app.getWorkflowState(THREAD, { checkpointer }))?.values).toEqual({ items: ["a", "b"] });
    expect(await deleteWorkflowThread(checkpointer, THREAD)).toMatchObject({ runsDeleted: 2 });
    expect(await inner.list()).toHaveLength(0);
  });

  it("fails closed when a run is sealed under a key the ring no longer holds: delete removes what it can and then throws, lookup throws", async () => {
    const bytes: Record<string, Uint8Array> = {};
    const before = ring(["k1"], "k1", bytes);
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: before.keys }) }) });
    const both = ring(["k1", "k2"], "k2", bytes);
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: both.keys }) }) });
    const after = ring(["k2"], "k2", { k2: bytes.k2! });
    const store = encryptedWorkflowRunStore(inner, { keys: after.keys });
    expect(await inner.list()).toHaveLength(2);
    await expect(store.listByThread!(THREAD)).rejects.toMatchObject({ code: "unknown_key" });
    await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unknown_key" });
    // The run the current ring can open is gone; the one under the missing key is reported, not silently kept.
    expect(await inner.list()).toHaveLength(1);
  });

  it("a delete that cannot erase runs under a missing key throws an error that names how many, and holds no thread id, content or key id", async () => {
    const bytes: Record<string, Uint8Array> = {};
    const before = ring(["k1"], "k1", bytes);
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const old = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: before.keys }) });
    await app.runWorkflow(graph, { word: "secret-note" }, { threadId: THREAD, checkpointer: old });
    await app.runWorkflow(graph, { word: "second-note" }, { threadId: THREAD, checkpointer: old });
    const store = encryptedWorkflowRunStore(inner, { keys: ring(["k2"], "k2").keys });
    const checkpointer = createWorkflowCheckpointer({ store });
    const failure = await deleteWorkflowThread(checkpointer, THREAD).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(WorkflowCheckpointEncryptionError);
    expect(failure).toMatchObject({ code: "unknown_key", undeletableRuns: 2 });
    const text = `${JSON.stringify(failure)} ${(failure as Error).message}`;
    for (const secret of [THREAD, "k1", "secret-note", "second-note"]) expect(text).not.toContain(secret);
    const listing = await store.listByThread!(THREAD).then(() => undefined, (error: unknown) => error);
    expect(Object.keys(listing as object).filter((key) => key !== "name").sort()).toEqual(["code"]);
    expect((listing as WorkflowCheckpointEncryptionError).code).toBe("unknown_key");
  });

  it("the app's deleteWorkflowThread rejects instead of reporting success when runs cannot be erased", async () => {
    const bytes: Record<string, Uint8Array> = {};
    const before = ring(["k1"], "k1", bytes);
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: before.keys }) }) });
    const checkpointer = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: ring(["k2"], "k2").keys }) });
    await expect(app.deleteWorkflowThread(THREAD, { checkpointer })).rejects.toMatchObject({ code: "unknown_key", undeletableRuns: 1 });
    expect(await inner.list()).toHaveLength(1);
  });

  it("with allowPlaintextReads, delete removes the thread's plaintext rows with its sealed rows, counted in the inner store", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "plain" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: inner }) });
    await app.runWorkflow(graph, { word: "other" }, { threadId: OTHER, checkpointer: createWorkflowCheckpointer({ store: inner }) });
    const store = encryptedWorkflowRunStore(inner, { keys, allowPlaintextReads: true });
    await app.runWorkflow(graph, { word: "sealed" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store }) });
    const clearRows = async (threadId: string) => (await inner.list()).filter((record) => record.metadata?.threadId === threadId);
    expect(await clearRows(THREAD)).toHaveLength(1);
    expect(await inner.list()).toHaveLength(3);

    const receipt = await deleteWorkflowThread(createWorkflowCheckpointer({ store }), THREAD);
    expect(receipt.runsDeleted).toBe(2);
    expect(receipt.checkpointsDeleted).toBeGreaterThan(0);
    expect(await clearRows(THREAD)).toHaveLength(0);
    const rest = await inner.list();
    expect(rest).toHaveLength(1);
    expect(rest[0]?.metadata?.threadId).toBe(OTHER);
  });

  it("with allowPlaintextReads, listByThread returns the thread's plaintext runs with its sealed runs", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "plain" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: inner }) });
    const store = encryptedWorkflowRunStore(inner, { keys, allowPlaintextReads: true });
    await app.runWorkflow(graph, { word: "sealed" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store }) });
    expect(await store.listByThread!(THREAD)).toHaveLength(2);
  });

  it("delete does not report a complete delete while a plaintext row of the thread remains, whatever allowPlaintextReads says", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "plain" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: inner }) });
    const store = encryptedWorkflowRunStore(inner, { keys });
    const outcome = await store.deleteByThread!(THREAD).then((receipt) => receipt, (error: unknown) => error);
    const left = (await inner.list()).filter((record) => record.metadata?.threadId === THREAD);
    // Every row is gone, and the receipt counts it.
    expect(outcome).toMatchObject({ runs: 1 });
    expect(left).toHaveLength(0);
  });

  it("delete given the keyed token of another thread removes nothing", async () => {
    const { keys } = ring();
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    const store = encryptedWorkflowRunStore(inner, { keys, allowPlaintextReads: true });
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store }) });
    const token = workflowRunThreadIdOf((await inner.list())[0]!);
    expect(token).toMatch(/^omega-ti\./);
    expect(await store.deleteByThread!(token!)).toEqual({ runs: 0, checkpoints: 0 });
    expect(await inner.list()).toHaveLength(1);
  });

  it("pruneThread fails closed on a run under a missing key, before it trims anything", async () => {
    const bytes: Record<string, Uint8Array> = {};
    const before = ring(["k1"], "k1", bytes);
    const { note, graph } = notes();
    const app = createOmega({ tools: [note] });
    const inner = new InMemoryWorkflowRunStore();
    await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: before.keys }) }) });
    const both = ring(["k1", "k2"], "k2", bytes);
    const current = createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: both.keys }) });
    await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer: current });
    const store = encryptedWorkflowRunStore(inner, { keys: ring(["k2"], "k2", { k2: bytes.k2! }).keys });
    const sizes = async () => (await inner.list()).map((record) => record.run.checkpoints.length);
    const snapshot = await sizes();
    const rowsBefore = JSON.stringify(await inner.list());
    await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unknown_key", undeletableRuns: 1 });
    expect(await sizes()).toEqual(snapshot);
    expect(JSON.stringify(await inner.list())).toBe(rowsBefore);
    await expect(pruneWorkflowThread(createWorkflowCheckpointer({ store }), THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unknown_key" });
  });

  describe("rows the thread token cannot attribute, plaintext rows in prune, and the token key", () => {
    // A row written before thread tokens: sealed, with no `metadata.threadId` in clear.
    async function stripToken(inner: InMemoryWorkflowRunStore, row: Awaited<ReturnType<InMemoryWorkflowRunStore["list"]>>[number]): Promise<void> {
      const { threadId: _token, ...metadata } = (row.metadata ?? {}) as Record<string, unknown>;
      await inner.save({ workflow: row.workflow, input: row.input, run: row.run, createdAt: row.createdAt, metadata: metadata as never });
    }

    it("delete refuses before removing anything when a sealed row without a token belongs to the thread, and names how many", async () => {
      const { keys } = ring();
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      const store = encryptedWorkflowRunStore(inner, { keys });
      const checkpointer = createWorkflowCheckpointer({ store });
      await app.runWorkflow(graph, { word: "old-secret" }, { threadId: THREAD, checkpointer });
      await app.runWorkflow(graph, { word: "new" }, { threadId: THREAD, checkpointer });
      await app.runWorkflow(graph, { word: "other" }, { threadId: OTHER, checkpointer });
      const oldest = (await inner.list()).find(async () => true)!;
      let target = oldest;
      for (const row of await inner.list()) if ((await store.get(row.id))?.metadata?.threadId === THREAD) { target = row; break; }
      await stripToken(inner, target);
      const snapshot = JSON.stringify(await inner.list());
      const failure = await deleteWorkflowThread(checkpointer, THREAD).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(WorkflowCheckpointEncryptionError);
      expect(failure).toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
      const text = `${JSON.stringify(failure)} ${(failure as Error).message}`;
      for (const secret of [THREAD, OTHER, "k1", "old-secret"]) expect(text).not.toContain(secret);
      expect(JSON.stringify(await inner.list())).toBe(snapshot);
      await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
      expect(JSON.stringify(await inner.list())).toBe(snapshot);
    });

    it("a sealed row without a token that opens to another thread or to none does not block a delete", async () => {
      const { keys } = ring();
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      const store = encryptedWorkflowRunStore(inner, { keys });
      const checkpointer = createWorkflowCheckpointer({ store });
      await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
      await app.runWorkflow(graph, { word: "b" }, { threadId: OTHER, checkpointer });
      await app.runWorkflow(graph, { word: "c" });
      for (const row of await inner.list()) if ((await store.get(row.id))?.metadata?.threadId !== THREAD) await stripToken(inner, row);
      expect(await store.deleteByThread!(THREAD)).toMatchObject({ runs: 1 });
      expect(await inner.list()).toHaveLength(1);
    });

    it("delete reports the same error and keeps the row when a sealed row without a token cannot be opened", async () => {
      const bytes: Record<string, Uint8Array> = {};
      const before = ring(["k1"], "k1", bytes);
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: encryptedWorkflowRunStore(inner, { keys: before.keys }) }) });
      await stripToken(inner, (await inner.list())[0]!);
      const store = encryptedWorkflowRunStore(inner, { keys: ring(["k2"], "k2").keys });
      await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
      expect(await inner.list()).toHaveLength(1);
    });

    it("prune trims the thread's plaintext rows like delete removes them, whatever allowPlaintextReads says", async () => {
      const { keys } = ring();
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      await app.runWorkflow(graph, { word: "plain" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: inner }) });
      const before = (await inner.list())[0]!.run.checkpoints.length;
      expect(before).toBeGreaterThan(1);
      const store = encryptedWorkflowRunStore(inner, { keys });
      expect(await store.pruneThread!(THREAD, { keep: 1 })).toBe(before - 1);
      expect((await inner.list())[0]!.run.checkpoints).toHaveLength(1);
    });

    it("prune over sealed and plaintext rows of one thread sums both and leaves another thread's plaintext rows", async () => {
      const { keys } = ring();
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      await app.runWorkflow(graph, { word: "p" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store: inner }) });
      await app.runWorkflow(graph, { word: "q" }, { threadId: OTHER, checkpointer: createWorkflowCheckpointer({ store: inner }) });
      const store = encryptedWorkflowRunStore(inner, { keys });
      await app.runWorkflow(graph, { word: "s" }, { threadId: THREAD, checkpointer: createWorkflowCheckpointer({ store }) });
      const sizes = async () => Object.fromEntries((await inner.list()).map((row) => [row.id, row.run.checkpoints.length]));
      const before = await sizes();
      const sealedBefore = (await store.listByThread!(THREAD)).map((row) => row.run.checkpoints.length).reduce((sum, n) => sum + n, 0);
      const removed = await store.pruneThread!(THREAD, { keep: 1 });
      const after = await sizes();
      const other = (await inner.list()).find((row) => row.metadata?.threadId === OTHER)!;
      expect(after[other.id]).toBe(before[other.id]);
      const plainTrimmed = before[(await inner.list()).find((row) => row.metadata?.threadId === THREAD)!.id]! - 1;
      expect(plainTrimmed).toBeGreaterThan(0);
      expect(sealedBefore).toBeGreaterThan(1);
      // One plaintext run and one sealed run, each trimmed to one checkpoint, both counted.
      expect(removed).toBe(plainTrimmed + (sealedBefore - 1));
    });

    it("the thread token is not an HMAC under the data key, and a token made that way still selects its rows", async () => {
      const bytes: Record<string, Uint8Array> = {};
      const { keys } = ring(["k1"], "k1", bytes);
      const { note, graph } = notes();
      const app = createOmega({ tools: [note] });
      const inner = new InMemoryWorkflowRunStore();
      const store = encryptedWorkflowRunStore(inner, { keys });
      const checkpointer = createWorkflowCheckpointer({ store });
      await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
      const row = (await inner.list())[0]!;
      const token = (row.metadata as { threadId: string }).threadId;
      const legacy = `omega-ti.k1.${createHmac("sha256", bytes.k1!).update(JSON.stringify(["omega.workflow-thread-index", 1, THREAD])).digest("hex")}`;
      expect(token).toMatch(/^omega-ti\.k1\.[0-9a-f]{64}$/);
      expect(token).not.toBe(legacy);
      await inner.save({ workflow: row.workflow, input: row.input, run: row.run, createdAt: row.createdAt, metadata: { ...row.metadata, threadId: legacy } });
      expect((await store.listByThread!(THREAD)).map((record) => record.id)).toEqual([row.id]);
      expect(await store.deleteByThread!(THREAD)).toMatchObject({ runs: 1 });
      expect(await inner.list()).toHaveLength(0);
    });

    describe("a sealed row without a token that cannot be opened, and the work of the scan", () => {
      type Row = Awaited<ReturnType<InMemoryWorkflowRunStore["list"]>>[number];
      // A sealed copy of a run under a new id; metadata without a thread id leaves it without a token.
      async function sealedCopy(store: WorkflowRunStore, id: string, runId: string, metadata: Record<string, unknown>, from: WorkflowRunStore = store): Promise<void> {
        const record = (await from.get(runId))!;
        await store.save({ workflow: record.workflow, input: record.input, run: { ...record.run, id }, streamEvents: record.streamEvents, createdAt: record.createdAt, metadata: metadata as never });
      }
      // The same row with a tag that does not authenticate it, so it fails to open with any key.
      async function corrupt(inner: InMemoryWorkflowRunStore, row: Row, clear: Record<string, unknown> = {}): Promise<void> {
        const metadata = row.metadata as Record<string, unknown> & { omegaEncrypted: Record<string, unknown> };
        const tag = Buffer.from(String(metadata.omegaEncrypted.tag), "base64");
        tag[0] = tag[0]! ^ 0xff;
        await inner.save({ workflow: row.workflow, input: row.input, run: row.run, createdAt: row.createdAt, metadata: { ...metadata, omegaEncrypted: { ...metadata.omegaEncrypted, tag: tag.toString("base64") }, ...clear } as never });
      }
      function counting(keys: ReturnType<typeof ring>["keys"]) {
        const calls = { keyFor: 0 };
        return { calls, keys: { currentKey: () => keys.currentKey(), keyFor: (id: string) => { calls.keyFor++; return keys.keyFor(id); } } };
      }
      // Two runs of THREAD and one of OTHER with tokens, a sealed run of OTHER and one of no thread without a token,
      // and one sealed run without a token whose tag fails.
      async function fixture(keys: ReturnType<typeof ring>["keys"] = ring().keys) {
        const { note, graph } = notes();
        const app = createOmega({ tools: [note] });
        const inner = new InMemoryWorkflowRunStore();
        const store = encryptedWorkflowRunStore(inner, { keys });
        const checkpointer = createWorkflowCheckpointer({ store });
        await app.runWorkflow(graph, { word: "a" }, { threadId: THREAD, checkpointer });
        await app.runWorkflow(graph, { word: "b" }, { threadId: THREAD, checkpointer });
        await app.runWorkflow(graph, { word: "c" }, { threadId: OTHER, checkpointer });
        const threadIds = (await inner.list()).filter((row) => row.metadata?.threadId !== undefined).map((row) => row.id);
        const seed = threadIds[0]!;
        await sealedCopy(store, "run-other-untokened", seed, { threadId: OTHER });
        await stripToken(inner, (await inner.get("run-other-untokened"))!);
        await sealedCopy(store, "run-no-thread", seed, {});
        await sealedCopy(store, "run-unopenable", seed, {});
        await corrupt(inner, (await inner.get("run-unopenable"))!);
        const own: string[] = [];
        for (const id of threadIds) if ((await store.get(id))?.metadata?.threadId === THREAD) own.push(id);
        expect(own).toHaveLength(2);
        return { keys, inner, store, checkpointer, own };
      }

      it("delete erases the thread's other rows past a sealed row without a token that cannot be opened, and reports 1 undeletable", async () => {
        const { inner, store, own } = await fixture();
        const before = (await inner.list()).map((row) => row.id).sort();
        const failure = await store.deleteByThread!(THREAD).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(WorkflowCheckpointEncryptionError);
        expect(failure).toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
        expect(Object.keys(failure as object).filter((key) => key !== "name").sort()).toEqual(["code", "undeletableRuns"]);
        const text = `${JSON.stringify(failure)} ${(failure as Error).message}`;
        for (const secret of [THREAD, OTHER, "k1", "run-unopenable"]) expect(text).not.toContain(secret);
        // The thread's own rows are gone; the unopenable row and every row of another thread or of none stay.
        expect((await inner.list()).map((row) => row.id).sort()).toEqual(before.filter((id) => !own.includes(id)));
        expect(await inner.get("run-unopenable")).toBeDefined();
      });

      it("the app's deleteWorkflowThread erases the rest and still rejects with the count", async () => {
        const { inner, checkpointer, own } = await fixture();
        await expect(deleteWorkflowThread(checkpointer, THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
        for (const id of own) expect(await inner.get(id)).toBeUndefined();
      });

      it("prune trims the thread's other rows past a sealed row without a token that cannot be opened, and reports 1 undeletable", async () => {
        const { inner, store, own } = await fixture();
        const sizes = async () => Object.fromEntries(await Promise.all((await inner.list()).map(async (row) => [row.id, row.metadata?.omegaEncrypted === undefined || row.id === "run-unopenable" ? -1 : (await store.get(row.id))!.run.checkpoints.length] as const)));
        const before = await sizes();
        for (const id of own) expect(before[id]).toBeGreaterThan(1);
        const unopenable = JSON.stringify(await inner.get("run-unopenable"));
        await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
        const after = await sizes();
        for (const id of own) expect(after[id]).toBe(1);
        for (const id of Object.keys(before).filter((id) => !own.includes(id))) expect(after[id]).toBe(before[id]);
        expect(JSON.stringify(await inner.get("run-unopenable"))).toBe(unopenable);
      });

      it("the key provider is asked once per key id for a delete or prune, however many sealed rows have no token", async () => {
        async function calls(extra: number, operation: "delete" | "prune"): Promise<number> {
          const { keys, inner, own } = await fixture();
          for (let index = 0; index < extra; index++) await sealedCopy(encryptedWorkflowRunStore(inner, { keys }), `run-no-thread-${index}`, own[0]!, {});
          const counted = counting(keys);
          const store = encryptedWorkflowRunStore(inner, { keys: counted.keys });
          const settled = operation === "delete" ? store.deleteByThread!(THREAD) : store.pruneThread!(THREAD, { keep: 1 });
          await settled.then(() => undefined, () => undefined);
          return counted.calls.keyFor;
        }
        expect(await calls(6, "delete")).toBe(await calls(0, "delete"));
        expect(await calls(6, "prune")).toBe(await calls(0, "prune"));
        expect(await calls(0, "delete")).toBe(1);
        expect(await calls(0, "prune")).toBe(1);
      });

      it("with runs under a missing key as well, delete erases the rest and prune trims nothing, both with unknown_key counting both", async () => {
        const { inner, store, own } = await fixture();
        await sealedCopy(encryptedWorkflowRunStore(inner, { keys: ring(["k0"]).keys }), "run-gone-key", own[0]!, { threadId: THREAD }, store);
        const snapshot = JSON.stringify(await inner.list());
        await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unknown_key", undeletableRuns: 2 });
        expect(JSON.stringify(await inner.list())).toBe(snapshot);
        await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unknown_key", undeletableRuns: 2 });
        for (const id of own) expect(await inner.get(id)).toBeUndefined();
        expect(await inner.get("run-gone-key")).toBeDefined();
        expect(await inner.get("run-unopenable")).toBeDefined();
      });

      it("a sealed row without a token that opens to the thread refuses before anything changes, counted with the row that cannot be opened", async () => {
        const { inner, store, own } = await fixture();
        await stripToken(inner, (await inner.get(own[0]!))!);
        const snapshot = JSON.stringify(await inner.list());
        await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 2 });
        expect(JSON.stringify(await inner.list())).toBe(snapshot);
        await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 2 });
        expect(JSON.stringify(await inner.list())).toBe(snapshot);
      });

      it("with rows under two key ids, the key provider is asked once for each, however many sealed rows have no token", async () => {
        async function calls(extra: number, operation: "delete" | "prune"): Promise<number> {
          const bytes: Record<string, Uint8Array> = {};
          const { inner, store, own } = await fixture(ring(["k1", "k2"], "k1", bytes).keys);
          const rotated = ring(["k1", "k2"], "k2", bytes).keys;
          const later = encryptedWorkflowRunStore(inner, { keys: rotated });
          await sealedCopy(later, "run-thread-k2", own[0]!, { threadId: THREAD }, store);
          for (let index = 0; index < extra; index++) await sealedCopy(later, `run-no-thread-k2-${index}`, own[0]!, {}, store);
          const counted = counting(rotated);
          const reader = encryptedWorkflowRunStore(inner, { keys: counted.keys });
          const settled = operation === "delete" ? reader.deleteByThread!(THREAD) : reader.pruneThread!(THREAD, { keep: 1 });
          await expect(settled).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
          expect(await inner.get("run-thread-k2")).toSatisfy((row) => operation === "prune" ? row !== undefined : row === undefined);
          return counted.calls.keyFor;
        }
        expect(await calls(0, "delete")).toBe(2);
        expect(await calls(4, "delete")).toBe(2);
        expect(await calls(0, "prune")).toBe(2);
        expect(await calls(4, "prune")).toBe(2);
      });

      it("keys and attributions last for one call: a later call asks the provider again and opens a rewritten row again", async () => {
        const { keys, inner, own } = await fixture();
        await inner.save({ ...(await inner.get("run-unopenable"))!, metadata: { ...(await inner.get("run-unopenable"))!.metadata, threadId: OTHER } as never });
        const plainKeys = encryptedWorkflowRunStore(inner, { keys });
        const counted = counting(keys);
        const store = encryptedWorkflowRunStore(inner, { keys: counted.keys });
        expect(await store.deleteByThread!(THREAD)).toMatchObject({ runs: 2 });
        expect(counted.calls.keyFor).toBe(1);
        for (const id of own) expect(await inner.get(id)).toBeUndefined();
        // The run with no thread opened to none; saved again as a run of THREAD without a token, the next call opens it again.
        await sealedCopy(plainKeys, "run-no-thread", "run-other-untokened", { threadId: THREAD });
        await stripToken(inner, (await inner.get("run-no-thread"))!);
        const snapshot = JSON.stringify(await inner.list());
        await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 1 });
        expect(counted.calls.keyFor).toBe(2);
        expect(JSON.stringify(await inner.list())).toBe(snapshot);
      });

      it("a sealed row whose clear thread id names another thread is matched by it and not opened for this thread", async () => {
        const { inner, store, own } = await fixture();
        await inner.save({ ...(await inner.get("run-unopenable"))!, metadata: { ...(await inner.get("run-unopenable"))!.metadata, threadId: OTHER } as never });
        expect(await store.deleteByThread!(THREAD)).toMatchObject({ runs: 2 });
        for (const id of own) expect(await inner.get(id)).toBeUndefined();
        expect(await inner.get("run-unopenable")).toBeDefined();
      });

      it("a sealed row of the thread whose clear thread value is malformed is opened and counted, not skipped", async () => {
        for (const value of ["omega-ti.k1.not-a-token", `omega-ti.k1.${"g".repeat(64)}`, "omega-ti.", "", "x".repeat(300), "a\0b"]) {
          const { inner, store, own } = await fixture();
          const row = (await inner.get(own[0]!))!;
          await inner.save({ ...row, metadata: { ...row.metadata, threadId: value } as never });
          const snapshot = JSON.stringify(await inner.list());
          // The malformed row opens to THREAD, so the delete refuses before anything changes, counted with the row that cannot be opened.
          await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 2 });
          expect(JSON.stringify(await inner.list())).toBe(snapshot);
          await expect(store.pruneThread!(THREAD, { keep: 1 })).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 2 });
          expect(JSON.stringify(await inner.list())).toBe(snapshot);
        }
      });

      it("a sealed row of the thread whose clear value is a token of another key is opened and counted, not skipped", async () => {
        const bytes: Record<string, Uint8Array> = {};
        const { inner, store, own } = await fixture(ring(["k1", "k2"], "k1", bytes).keys);
        // A k2 token of OTHER, on a row sealed under k1 that opens to THREAD.
        await sealedCopy(encryptedWorkflowRunStore(inner, { keys: ring(["k1", "k2"], "k2", bytes).keys }), "run-other-k2", own[0]!, { threadId: OTHER }, store);
        const k2Token = (await inner.get("run-other-k2"))!.metadata?.threadId;
        expect(k2Token).toMatch(/^omega-ti\.k2\.[0-9a-f]{64}$/);
        const row = (await inner.get(own[0]!))!;
        await inner.save({ ...row, metadata: { ...row.metadata, threadId: k2Token } as never });
        const snapshot = JSON.stringify(await inner.list());
        await expect(store.deleteByThread!(THREAD)).rejects.toMatchObject({ code: "unattributed_record", undeletableRuns: 2 });
        expect(JSON.stringify(await inner.list())).toBe(snapshot);
      });

      // A guard for the change above: this row was not counted before it either, and opening more rows must not count it.
      it("an unopenable row clearly attributed to another thread by its token is not counted for this thread", async () => {
        const { inner, store, own } = await fixture();
        // The tag of the row fails, and its clear value is OTHER's well-formed token under the key that sealed it.
        const theirs = (await inner.list()).find((row) => row.metadata?.threadId !== undefined && !own.includes(row.id))!;
        await inner.save({ ...(await inner.get("run-unopenable"))!, metadata: { ...(await inner.get("run-unopenable"))!.metadata, threadId: theirs.metadata?.threadId } as never });
        expect(await store.deleteByThread!(THREAD)).toMatchObject({ runs: 2 });
        for (const id of own) expect(await inner.get(id)).toBeUndefined();
        expect(await inner.get("run-unopenable")).toBeDefined();
      });
    });
  });

  it("an inner store without thread methods leaves the encrypted store without them, and the checkpointer refuses with the typed error", async () => {
    const { keys } = ring();
    const inner = new InMemoryWorkflowRunStore();
    const plain: WorkflowRunStore = { save: (record) => inner.save(record), get: (id) => inner.get(id), list: (status) => inner.list(status) };
    const store = encryptedWorkflowRunStore(plain, { keys });
    expect(store.listByThread).toBeUndefined();
    expect(store.deleteByThread).toBeUndefined();
    expect(store.pruneThread).toBeUndefined();
    const refused = await deleteWorkflowThread(createWorkflowCheckpointer({ store }), THREAD).then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(WorkflowThreadLifecycleUnsupportedError);
  });
});
