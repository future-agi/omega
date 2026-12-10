import { describe, expect, it, vi } from "vitest";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

// Dynamic import keeps the tests-first run at named failures, not a collection error.
const modulePath = "./vector-indexing.js";
const load = () => import(modulePath) as Promise<typeof import("./vector-indexing.js")>;
const doc = (pageContent: string, source = "a"): Doc => ({ pageContent, metadata: { source } });
const counts = (numAdded = 0, numUpdated = 0, numSkipped = 0, numDeleted = 0) =>
  ({ numAdded, numUpdated, numSkipped, numDeleted });
const key = (input: Doc) => sha256Hex(canonicalJson({ pageContent: input.pageContent, metadata: input.metadata }));
async function fixture() {
  const api = await load();
  let time = 10;
  const manager = new api.InMemoryRecordManager({ namespace: "test", clock: () => time });
  const embedBatch = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 0]));
  const store = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch } });
  return { ...api, manager, store, embedBatch, tick: () => { time += 10; } };
}

describe("InMemoryRecordManager", () => {
  it("tracks existence, groups, strict before timestamps and idempotent deletion", async () => {
    const { manager, tick } = await fixture();
    expect(manager.namespace).toBe("test");
    expect(await manager.now()).toBe(10);
    await manager.update(["a", "b"], { groupIds: ["one", null], timeAtLeast: 10 });
    expect(await manager.exists(["b", "absent", "a", "a"])).toEqual([true, false, true, true]);
    expect(await manager.listKeys({ before: 10 })).toEqual([]);
    expect(await manager.listKeys({ before: 11 })).toEqual(["a", "b"]);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["b"]);
    expect(await manager.listKeys({ groupIds: [] })).toEqual([]);
    tick();
    await manager.update(["a"], { groupIds: ["two"] });
    expect(await manager.listKeys({ before: 20 })).toEqual(["a", "b"]);
    expect(await manager.listKeys({ groupIds: ["one"] })).toEqual(["a"]);
    expect(await manager.listKeys({ groupIds: ["two"] })).toEqual(["a"]);
    await manager.deleteKeys(["b", "missing", "b"]);
    expect(await manager.listKeys({})).toEqual(["a"]);
  });

  it("retains independently timestamped memberships and deletes only matching references", async () => {
    const { manager, tick } = await fixture();
    await manager.update(["shared", "shared", "shared"], { groupIds: ["A", "B", "A"] });
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual(["shared"]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(["shared"]);
    expect(await manager.listKeys({})).toEqual(["shared"]);
    tick();
    await manager.update(["shared"], { groupIds: ["B"] });
    expect(await manager.listKeys({ before: 20, groupIds: ["A"] })).toEqual(["shared"]);
    expect(await manager.listKeys({ before: 20, groupIds: ["B"] })).toEqual([]);
    expect(await manager.listKeys({ before: 20, allMemberships: true })).toEqual([]);
    expect(await manager.listKeys({ groupIds: ["A"], allMemberships: true })).toEqual([]);
    expect(await manager.listKeys({ groupIds: ["A", "B"], allMemberships: true })).toEqual(["shared"]);
    await manager.deleteKeys(["shared"], { before: 20, groupIds: ["A", "B"] });
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([]);
    expect(await manager.exists(["shared"])).toEqual([true]);
    await manager.deleteKeys(["shared"], { groupIds: [] });
    expect(await manager.exists(["shared"])).toEqual([true]);
    await manager.deleteKeys(["shared"], { groupIds: ["B"] });
    expect(await manager.exists(["shared"])).toEqual([false]);
  });

  it("validates membership filters before deleting any records", async () => {
    const { manager } = await fixture();
    await manager.update(["shared", "shared"], { groupIds: ["A", null] });
    await expect(manager.deleteKeys(["shared"], { before: NaN })).rejects.toThrow(TypeError);
    await expect(manager.deleteKeys(["shared"], { groupIds: ["A", ""] })).rejects.toThrow(TypeError);
    await expect(manager.listKeys({ allMemberships: "yes" as unknown as boolean })).rejects.toThrow(TypeError);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["shared"]);
    await manager.deleteKeys(["shared"], { groupIds: [null] });
    expect(await manager.exists(["shared"])).toEqual([true]);
    await manager.deleteKeys(["shared"]);
    expect(await manager.exists(["shared"])).toEqual([false]);
  });

  it("isolates instances and snapshots mutable arrays", async () => {
    const { InMemoryRecordManager, manager } = await fixture();
    const keys = ["a"], groupIds = ["source"];
    const pending = manager.update(keys, { groupIds });
    keys[0] = "changed";
    groupIds[0] = "changed";
    await pending;
    const listed = await manager.listKeys({});
    listed.push("injected");
    expect(await manager.listKeys({ groupIds: ["source"] })).toEqual(["a"]);
    expect(await new InMemoryRecordManager({ namespace: "test" }).listKeys({})).toEqual([]);
  });

  it("validates whole updates and refuses clocks below timeAtLeast without writes", async () => {
    const { manager, InMemoryRecordManager } = await fixture();
    await expect(manager.update(["a"], { groupIds: [] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a", ""], { groupIds: [null, null] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: [null], timeAtLeast: 11 })).rejects.toThrow();
    expect(await manager.listKeys({})).toEqual([]);
    for (const time of [NaN, Infinity, -Infinity]) {
      const invalid = new InMemoryRecordManager({ namespace: "test", clock: () => time });
      await expect(invalid.now()).rejects.toThrow(TypeError);
      await expect(invalid.update(["a"], { groupIds: [null] })).rejects.toThrow(TypeError);
    }
  });

  it("refuses sparse or inherited array entries and ignores inherited option fields", async () => {
    const { manager } = await fixture();
    const inherited = new Array<string>(1);
    Object.setPrototypeOf(inherited, { 0: "a" });
    await expect(manager.exists(inherited)).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: new Array<string>(1) })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], Object.create({ groupIds: [null] }) as { groupIds: null[] })).rejects.toThrow(TypeError);
    await manager.update(["a"], { groupIds: [null] });
    await expect(manager.deleteKeys(["a", ""])).rejects.toThrow(TypeError);
    expect(await manager.listKeys(Object.create({ before: 0 }) as { before: number })).toEqual(["a"]);
  });
});

describe("indexDocuments", () => {
  it("adds then skips unchanged documents and refreshes timestamps without embedding", async () => {
    const { indexDocuments, manager, store, embedBatch, tick } = await fixture();
    const input = doc("first");
    expect(await indexDocuments([input], manager, store)).toEqual(counts(1));
    expect(await manager.listKeys({})).toEqual([key(input)]);
    expect((await store.similaritySearch("q"))[0]!.id).toBe(key(input));
    embedBatch.mockClear();
    tick();
    expect(await indexDocuments([input], manager, store, { cleanup: "full" })).toEqual(counts(0, 0, 1));
    expect(embedBatch).not.toHaveBeenCalled();
    expect(await manager.listKeys({ before: 20 })).toEqual([]);
  });

  it("counts changed content as added and deletes the stale hash only for that source", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("old"), doc("unrelated", "b")], manager, store, { sourceIdKey: "source" });
    tick();
    expect(await indexDocuments([doc("new")], manager, store, { cleanup: "incremental", sourceIdKey: "source" }))
      .toEqual(counts(1, 0, 0, 1));
    expect((await store.similaritySearch("q", 10)).map((d) => d.pageContent)).toEqual(["unrelated", "new"]);
    expect(await manager.exists([key(doc("old")), key(doc("unrelated", "b"))])).toEqual([false, true]);
  });

  it("preserves B's shared vector when only A replaces its content", async () => {
    const { indexDocuments, manager, store, embedBatch, tick } = await fixture();
    const sharedA = { id: "A", pageContent: "shared", metadata: {} };
    const sharedB = { ...sharedA, id: "B" };
    const options = { cleanup: "incremental" as const, sourceIdKey: (item: Doc) => item.id!, batchSize: 1 };
    expect(await indexDocuments([sharedA, sharedB, sharedA], manager, store, options)).toEqual(counts(1));
    expect(embedBatch).toHaveBeenCalledOnce();
    tick();
    const nextA = { ...sharedA, pageContent: "new" };
    expect(await indexDocuments([nextA], manager, store, options)).toEqual(counts(1));
    expect((await store.similaritySearch("q", 10)).map((item) => item.pageContent)).toEqual(["shared", "new"]);
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(nextA)]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual([key(sharedB)]);
    tick();
    expect(await indexDocuments([{ ...nextA, id: "B" }], manager, store, options)).toEqual(counts(0, 0, 1, 1));
    expect((await store.similaritySearch("q", 10)).map((item) => item.pageContent)).toEqual(["new"]);
    expect(await manager.exists([key(sharedA)])).toEqual([false]);
  });

  it.each([1, 100])("replaces both shared owners and deletes the old hash once with batchSize %s", async (batchSize) => {
    const { indexDocuments, manager, store, embedBatch, tick } = await fixture();
    const inputs = ["A", "B"].map((id) => ({ id, pageContent: "shared", metadata: {} }));
    const options = { cleanup: "incremental" as const, sourceIdKey: (item: Doc) => item.id!, batchSize };
    expect(await indexDocuments(inputs, manager, store, options)).toEqual(counts(1));
    tick();
    embedBatch.mockClear();
    const replacements = inputs.map((item) => ({ ...item, pageContent: "new" }));
    expect(await indexDocuments(replacements, manager, store, options)).toEqual(counts(1, 0, 0, 1));
    expect(embedBatch).toHaveBeenCalledOnce();
    expect((await store.similaritySearch("q", 10)).map((item) => item.pageContent)).toEqual(["new"]);
    for (const group of ["A", "B"]) {
      expect(await manager.listKeys({ groupIds: [group] })).toEqual([key(replacements[0]!)]);
    }
    expect(await manager.exists([key(inputs[0]!)])).toEqual([false]);
  });

  it("adds ownership of a skipped hash across runs without transferring its existing source", async () => {
    const { indexDocuments, manager, store, embedBatch, tick } = await fixture();
    const sharedA = { id: "A", pageContent: "shared", metadata: {} };
    const sharedB = { ...sharedA, id: "B" };
    const options = { sourceIdKey: (item: Doc) => item.id! };
    await indexDocuments([sharedA], manager, store, options);
    tick();
    embedBatch.mockClear();
    expect(await indexDocuments([sharedB, sharedB], manager, store, options)).toEqual(counts(0, 0, 1));
    expect(embedBatch).not.toHaveBeenCalled();
    for (const group of ["A", "B"]) {
      expect(await manager.listKeys({ groupIds: [group] })).toEqual([key(sharedA)]);
    }
    tick();
    const remove = vi.spyOn(store, "delete");
    expect(await indexDocuments([{ ...sharedB, pageContent: "new" }], manager, store,
      { ...options, cleanup: "incremental" })).toEqual(counts(1));
    expect(remove).not.toHaveBeenCalled();
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(sharedA)]);
  });

  it("full cleanup removes stale memberships without removing a refreshed shared hash", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    const sharedA = { id: "A", pageContent: "shared", metadata: {} };
    const sharedB = { ...sharedA, id: "B" };
    const options = { sourceIdKey: (item: Doc) => item.id! };
    await indexDocuments([sharedA, sharedB], manager, store, options);
    tick();
    expect(await indexDocuments([sharedB], manager, store, { ...options, cleanup: "full" })).toEqual(counts(0, 0, 1));
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual([key(sharedB)]);
    expect(await store.similaritySearch("q", 10)).toHaveLength(1);
    tick();
    expect(await indexDocuments([], manager, store, { cleanup: "full" })).toEqual(counts(0, 0, 0, 1));
  });

  it("full cleanup deletes removed sources, including an empty run", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("a"), doc("b", "b")], manager, store);
    tick();
    expect(await indexDocuments([doc("a")], manager, store, { cleanup: "full" })).toEqual(counts(0, 0, 1, 1));
    tick();
    expect(await indexDocuments([], manager, store, { cleanup: "full" })).toEqual(counts(0, 0, 0, 1));
    expect(await store.similaritySearch("q")).toEqual([]);
  });

  it("null cleanup never deletes and empty incremental input does nothing", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("old")], manager, store);
    tick();
    expect(await indexDocuments([doc("new")], manager, store, { cleanup: null })).toEqual(counts(1));
    expect(await indexDocuments([], manager, store, { cleanup: "incremental", sourceIdKey: "source" })).toEqual(counts());
    expect(await manager.listKeys({})).toHaveLength(2);
  });

  it("deduplicates globally across batches, ignores ids and canonicalizes object key order", async () => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    const first = { ...doc("a"), id: "ignored", metadata: { z: { b: 2, a: 1 }, source: "a" } };
    const same = { ...first, id: "different", metadata: { source: "a", z: { a: 1, b: 2 } } };
    expect(await indexDocuments([first, doc("b"), same, first], manager, store, { batchSize: 1 })).toEqual(counts(2));
    expect(embedBatch).toHaveBeenCalledTimes(2);
    expect(await manager.listKeys({})).toEqual([key(first), key(doc("b"))]);
  });

  it("forceUpdate counts only existing hashes as updated and embeds them again", async () => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    await indexDocuments([doc("a")], manager, store);
    embedBatch.mockClear();
    expect(await indexDocuments([doc("a"), doc("b"), doc("a")], manager, store, { forceUpdate: true })).toEqual(counts(1, 1));
    expect(embedBatch).toHaveBeenCalledOnce();
    expect(embedBatch).toHaveBeenCalledWith(["a", "b"], "document");
  });

  it("cleans incremental batches immediately but preserves this run's earlier batches", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("old-a"), doc("old-b", "b")], manager, store, { sourceIdKey: "source" });
    tick();
    const events: string[] = [];
    const add = store.addDocuments.bind(store), remove = store.delete.bind(store);
    vi.spyOn(store, "addDocuments").mockImplementation(async (docs, options) => {
      events.push(`add:${docs.map((d) => d.pageContent).join(",")}`);
      return add(docs, options);
    });
    vi.spyOn(store, "delete").mockImplementation(async (ids) => { events.push(`delete:${ids.length}`); await remove(ids); });
    expect(await indexDocuments([doc("one"), doc("two"), doc("three", "b")], manager, store,
      { cleanup: "incremental", sourceIdKey: "source", batchSize: 1 })).toEqual(counts(3, 0, 0, 2));
    expect(events).toEqual(["add:one", "delete:1", "add:two", "add:three", "delete:1"]);
    expect(await manager.listKeys({})).toHaveLength(3);
  });

  it("full cleanup runs only after the final batch and defaults batches to 100", async () => {
    const { indexDocuments, manager, store, embedBatch, tick } = await fixture();
    await indexDocuments([doc("old")], manager, store);
    tick();
    embedBatch.mockClear();
    const remove = vi.spyOn(store, "delete");
    const inputs = Array.from({ length: 101 }, (_, i) => doc(String(i)));
    expect(await indexDocuments(inputs, manager, store, { cleanup: "full" })).toEqual(counts(101, 0, 0, 1));
    expect(embedBatch.mock.calls.map(([texts]) => texts.length)).toEqual([100, 1]);
    expect(remove.mock.invocationCallOrder[0]).toBeGreaterThan(embedBatch.mock.invocationCallOrder[1]!);
  });

  it("retains records at exactly the run start time", async () => {
    const { indexDocuments, manager, store } = await fixture();
    await indexDocuments([doc("old")], manager, store);
    expect(await indexDocuments([], manager, store, { cleanup: "full" })).toEqual(counts());
    expect(await manager.listKeys({})).toHaveLength(1);
  });

  it("rejects a missing incremental source in a later batch before any writes", async () => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    const update = vi.spyOn(manager, "update");
    await expect(indexDocuments([doc("valid"), { pageContent: "invalid", metadata: {} }], manager, store,
      { cleanup: "incremental", sourceIdKey: "source", batchSize: 1 })).rejects.toThrow(/source/i);
    expect(update).not.toHaveBeenCalled();
    expect(embedBatch).not.toHaveBeenCalled();
    await expect(indexDocuments([], manager, store, { cleanup: "incremental" })).rejects.toThrow(/source/i);
  });

  it("does not read inherited source ids, document fields, options or array entries", async () => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    const getter = vi.fn(() => "inherited");
    const metadata = Object.create(Object.defineProperty({}, "source", { get: getter })) as Record<string, unknown>;
    await expect(indexDocuments([{ pageContent: "bad", metadata }], manager, store,
      { cleanup: "incremental", sourceIdKey: "source" })).rejects.toThrow(/source/i);
    expect(getter).not.toHaveBeenCalled();
    await expect(indexDocuments([Object.create(doc("bad")) as Doc], manager, store)).rejects.toThrow(TypeError);
    const sparse = new Array<Doc>(1);
    Object.setPrototypeOf(sparse, { 0: doc("bad") });
    await expect(indexDocuments(sparse, manager, store)).rejects.toThrow(TypeError);
    expect(embedBatch).not.toHaveBeenCalled();
    expect(await indexDocuments([doc("ok")], manager, store, Object.create({ cleanup: "incremental" }) as {})).toEqual(counts(1));
  });

  it("source callbacks get disposable snapshots, and caller mutation cannot change later batches", async () => {
    const { indexDocuments, manager, store } = await fixture();
    const inputs = [doc("one"), doc("two")];
    const pending = indexDocuments(inputs, manager, store, { batchSize: 1, cleanup: "incremental", sourceIdKey: (item) => {
      item.pageContent = "mutated";
      item.metadata.source = "mutated";
      return "a";
    } });
    inputs[1]!.pageContent = "caller mutation";
    inputs[1]!.metadata.source = "caller mutation";
    await pending;
    expect((await store.similaritySearch("q", 10)).map((d) => d.pageContent)).toEqual(["one", "two"]);
    expect(await manager.listKeys({ groupIds: ["a"] })).toHaveLength(2);
  });

  it.each([new Date(0), new Map([["x", 1]]), new Set([1]), undefined, NaN, Infinity, -0, 1n,
    new Array(1), Object.assign([1], { extra: true }), new Uint8Array([1]), new ArrayBuffer(1)])
  ("rejects non-JSON metadata rather than hash it lossily: %s", async (value) => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    await expect(indexDocuments([doc("valid"), { pageContent: "bad", metadata: { value } }], manager, store, { batchSize: 1 })).rejects.toThrow(TypeError);
    expect(embedBatch).not.toHaveBeenCalled();
    expect(await manager.listKeys({})).toEqual([]);
  });

  it("rejects cyclic metadata and inherited metadata array slots", async () => {
    const { indexDocuments, manager, store } = await fixture();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    await expect(indexDocuments([{ pageContent: "bad", metadata: cycle }], manager, store)).rejects.toThrow(TypeError);
    const value = new Array(1);
    Object.setPrototypeOf(value, { 0: 1 });
    await expect(indexDocuments([{ pageContent: "bad", metadata: { value } }], manager, store)).rejects.toThrow(TypeError);
  });

  it("evaluates metadata getters once and hashes exactly the stored snapshot", async () => {
    const { indexDocuments, manager, store } = await fixture();
    const getter = vi.fn().mockReturnValueOnce({ n: 1 }).mockReturnValue({ n: 2 });
    const metadata = Object.defineProperty({}, "value", { enumerable: true, get: getter });
    await indexDocuments([{ pageContent: "a", metadata }], manager, store);
    expect(getter).toHaveBeenCalledOnce();
    const stored = (await store.similaritySearch("q"))[0]!;
    expect(stored.metadata).toEqual({ value: { n: 1 } });
    expect(stored.id).toBe(key(stored));
  });

  it.each([0, -1, 1.5, Infinity, NaN])("rejects invalid batchSize %s before writes", async (batchSize) => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    await expect(indexDocuments([doc("a")], manager, store, { batchSize })).rejects.toThrow(TypeError);
    expect(embedBatch).not.toHaveBeenCalled();
  });

  it("stops before any deletion when the all-membership lookup fails", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("old")], manager, store, { sourceIdKey: "source" });
    tick();
    const list = manager.listKeys.bind(manager);
    vi.spyOn(manager, "listKeys").mockImplementation(async (options) => {
      if (options?.allMemberships) throw new Error("failed all-membership lookup");
      return list(options);
    });
    const remove = vi.spyOn(store, "delete"), deleteKeys = vi.spyOn(manager, "deleteKeys");
    await expect(indexDocuments([doc("new")], manager, store, { cleanup: "incremental", sourceIdKey: "source" }))
      .rejects.toThrow("failed all-membership lookup");
    expect(remove).not.toHaveBeenCalled();
    expect(deleteKeys).not.toHaveBeenCalled();
    expect(await manager.exists([key(doc("old")), key(doc("new"))])).toEqual([true, true]);
  });

  it.each(["exists", "add", "update", "list", "delete", "deleteKeys"] as const)
  ("stops at external %s failure without rollback or later operations", async (failure) => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("old")], manager, store, { sourceIdKey: "source" });
    tick();
    const events: string[] = [];
    const exists = manager.exists.bind(manager), add = store.addDocuments.bind(store), update = manager.update.bind(manager);
    const list = manager.listKeys.bind(manager), remove = store.delete.bind(store), deleteKeys = manager.deleteKeys.bind(manager);
    const step = (name: string) => { events.push(name); if (name === failure) throw new Error(`failed ${name}`); };
    vi.spyOn(manager, "exists").mockImplementation(async (...args) => { step("exists"); return exists(...args); });
    vi.spyOn(store, "addDocuments").mockImplementation(async (...args) => { step("add"); return add(...args); });
    vi.spyOn(manager, "update").mockImplementation(async (...args) => { step("update"); return update(...args); });
    vi.spyOn(manager, "listKeys").mockImplementation(async (...args) => { step("list"); return list(...args); });
    vi.spyOn(store, "delete").mockImplementation(async (...args) => { step("delete"); return remove(...args); });
    vi.spyOn(manager, "deleteKeys").mockImplementation(async (...args) => { step("deleteKeys"); return deleteKeys(...args); });
    await expect(indexDocuments([doc("new")], manager, store, { cleanup: "incremental", sourceIdKey: "source" }))
      .rejects.toThrow(`failed ${failure}`);
    const order = ["exists", "add", "update", "list", "list", "delete", "deleteKeys"];
    const failedAt = order.indexOf(failure);
    expect(events).toEqual(order.slice(0, failedAt + 1));
    expect(await exists([key(doc("new"))])).toEqual([failedAt > 2]);
    expect((await store.similaritySearch("q", 10)).map((d) => d.pageContent))
      .toEqual(failedAt <= 1 ? ["old"] : failedAt <= 5 ? ["old", "new"] : ["new"]);
  });
});

describe("indexDocuments scoped_full, streaming sources and cleanup batch size", () => {
  const src = (pageContent: string, source: string): Doc => ({ pageContent, metadata: { source } });
  async function* stream(docs: Doc[], seen?: number[]): AsyncGenerator<Doc> {
    for (const [index, item] of docs.entries()) { seen?.push(index); yield item; }
  }

  it("scoped_full deletes stale hashes only for the sources the run saw", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([src("a1", "A"), src("a2", "A"), src("b1", "B")], manager, store, { sourceIdKey: "source" });
    tick();
    const result = await indexDocuments([src("a1", "A")], manager, store, { cleanup: "scoped_full", sourceIdKey: "source" });
    expect(result).toEqual(counts(0, 0, 1, 1));
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(src("a1", "A"))]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual([key(src("b1", "B"))]);
    expect((await store.similaritySearch("q", 10)).map((item) => item.pageContent).sort()).toEqual(["a1", "b1"]);
  });

  it("scoped_full cleans after all batches, requires a source id and leaves an empty run alone", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    const first = src("moves", "A"), second = src("stays", "A");
    await indexDocuments([first, second], manager, store, { sourceIdKey: "source" });
    tick();
    // "moves" comes back in the last batch: a per-batch cleanup would delete it after batch 1 and add it again.
    const result = await indexDocuments([second, src("filler", "A"), first], manager, store,
      { cleanup: "scoped_full", sourceIdKey: "source", batchSize: 1 });
    expect(result).toEqual(counts(1, 0, 2, 0));
    tick();
    expect(await indexDocuments([], manager, store, { cleanup: "scoped_full", sourceIdKey: "source" })).toEqual(counts());
    await expect(indexDocuments([doc("x")], manager, store, { cleanup: "scoped_full" })).rejects.toThrow(/sourceIdKey/);
    await expect(indexDocuments([{ pageContent: "x", metadata: {} }], manager, store,
      { cleanup: "scoped_full", sourceIdKey: "source" })).rejects.toThrow(/source/i);
  });

  it("keeps a hash's memberships when a stream repeats it under another source in a later batch", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    const shared = (source: string): Doc => ({ pageContent: "shared", metadata: {}, id: source });
    const options = { sourceIdKey: (item: Doc) => item.id! };
    expect(await indexDocuments(stream([shared("A"), doc("filler"), shared("B"), shared("A")]) as never, manager, store,
      { ...options, batchSize: 1 })).toEqual(counts(2));
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(shared("A"))]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual([key(shared("A"))]);
    tick();
    expect(await indexDocuments(stream([shared("B")]) as never, manager, store, { ...options, cleanup: "scoped_full" })).toEqual(counts(0, 0, 1));
    expect((await store.similaritySearch("q", 10)).map((item) => item.pageContent).sort()).toEqual(["filler", "shared"]);
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(shared("A"))]); // A was not seen, so it is not cleaned
  });

  it("indexes an async iterable, an iterable and a loader function like the same array", async () => {
    for (const make of [
      (docs: Doc[]) => stream(docs),
      (docs: Doc[]) => new Set(docs),
      (docs: Doc[]) => async () => docs,
      (docs: Doc[]) => () => stream(docs)
    ]) {
      const { indexDocuments, manager, store, embedBatch } = await fixture();
      const docs = [doc("one"), doc("two"), doc("one")];
      expect(await indexDocuments(make(docs) as never, manager, store, { batchSize: 1 })).toEqual(counts(2));
      expect(embedBatch).toHaveBeenCalledTimes(2);
      expect(await manager.listKeys({})).toHaveLength(2);
    }
  });

  it("pulls a streaming source one batch at a time", async () => {
    const { indexDocuments, manager, store } = await fixture();
    const pulled: number[] = [];
    const atAdd: number[] = [];
    const real = store.addDocuments.bind(store);
    vi.spyOn(store, "addDocuments").mockImplementation(async (docs, options) => { atAdd.push(pulled.length); return real(docs, options); });
    await indexDocuments(stream([doc("a"), doc("b"), doc("c"), doc("d"), doc("e")], pulled) as never, manager, store, { batchSize: 2 });
    expect(atAdd).toEqual([2, 4, 5]);
  });

  it("streams with incremental cleanup and rejects a bad streamed document", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([src("old", "A")], manager, store, { sourceIdKey: "source" });
    tick();
    const options = { cleanup: "incremental" as const, sourceIdKey: "source" };
    expect(await indexDocuments(stream([src("new", "A")]) as never, manager, store, options)).toEqual(counts(1, 0, 0, 1));
    await expect(indexDocuments(stream([{ pageContent: 1 } as never]) as never, manager, store)).rejects.toThrow(TypeError);
    await expect(indexDocuments(42 as never, manager, store)).rejects.toThrow(TypeError);
    await expect(indexDocuments("text" as never, manager, store)).rejects.toThrow(TypeError);
  });

  it("checks an array (also from a loader) whole before any write, including a scoped_full source id", async () => {
    for (const wrap of [(docs: Doc[]) => docs, (docs: Doc[]) => () => docs]) {
      const { indexDocuments, manager, store, embedBatch } = await fixture();
      const update = vi.spyOn(manager, "update");
      await expect(indexDocuments(wrap([src("valid", "A"), { pageContent: "no source", metadata: {} }]) as never, manager, store,
        { cleanup: "scoped_full", sourceIdKey: "source", batchSize: 1 })).rejects.toThrow(/source/i);
      expect(update).not.toHaveBeenCalled();
      expect(embedBatch).not.toHaveBeenCalled();
    }
  });

  it("checks a streamed source one batch at a time, so earlier batches are written before a bad document stops the run", async () => {
    const { indexDocuments, manager, store, embedBatch } = await fixture();
    const update = vi.spyOn(manager, "update");
    await expect(indexDocuments(stream([src("valid", "A"), { pageContent: "no source", metadata: {} }]) as never, manager, store,
      { cleanup: "incremental", sourceIdKey: "source", batchSize: 1 })).rejects.toThrow(/source/i);
    expect(update).toHaveBeenCalledTimes(1);
    expect(embedBatch).toHaveBeenCalledTimes(1);
    expect(await manager.listKeys({ groupIds: ["A"] })).toEqual([key(src("valid", "A"))]);
  });

  it("deletes stale hashes in cleanupBatchSize chunks and validates the option", async () => {
    const { indexDocuments, manager, store, tick } = await fixture();
    await indexDocuments([doc("a"), doc("b", "b"), doc("c", "c"), doc("d", "d"), doc("e", "e")], manager, store);
    tick();
    const remove = vi.spyOn(manager, "deleteKeys");
    const vectors = vi.spyOn(store, "delete");
    expect(await indexDocuments([], manager, store, { cleanup: "full", cleanupBatchSize: 2 })).toEqual(counts(0, 0, 0, 5));
    expect(remove.mock.calls.map(([keysArg]) => keysArg.length)).toEqual([2, 2, 1]);
    expect(vectors.mock.calls.map(([ids]) => (ids as string[]).length)).toEqual([2, 2, 1]);
    for (const bad of [0, -1, 1.5, "2", Number.NaN]) {
      await expect(indexDocuments([], manager, store, { cleanupBatchSize: bad as never })).rejects.toThrow(/cleanupBatchSize/);
    }
  });
});
