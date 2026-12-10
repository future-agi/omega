import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, MemoryWriteBlockedError, type MemoryEmbedder, type MemoryRecord, type MemoryStore } from "@omega/memory";
import { PgVectorMemoryStore } from "@omega/memory/backends";
import * as adapter from "./index.js";
import type { LangGraphStoreLike } from "./index.js";

const directory = mkdtempSync(join(tmpdir(), "omega-langgraph-store-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let counter = 0;
const BACKENDS: ReadonlyArray<readonly [string, (options?: { tenancy?: "multi-tenant"; embedder?: MemoryEmbedder | null }) => MemoryStore & { list(): Promise<unknown[]> }]> = [
  ["InMemoryMemoryStore", (options) => new InMemoryMemoryStore(options)],
  ["FileMemoryStore", (options) => new FileMemoryStore(join(directory, `store-${counter += 1}.json`), options)]
];

// A fixed concept-axis embedder: synonym pairs share an axis (car/automobile, repair/maintenance, ocean/sea); any other
// word, JSON punctuation and the namespace and key labels add nothing; vectors are L2-normalised; no concept gives the
// zero vector. The STEP 0 native run (LangGraph.js 1.7.4 InMemoryStore, `index: { dims: 3, embeddings, fields: ["text"] }`)
// used this same function through embedDocuments and embedQuery.
const CONCEPT_AXES: ReadonlyArray<readonly string[]> = [["car", "automobile"], ["repair", "maintenance"], ["ocean", "sea"]];
const conceptEmbedder: MemoryEmbedder = {
  id: "test-concept-axes",
  embed(text: string): number[] {
    const vector = CONCEPT_AXES.map(() => 0);
    for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) CONCEPT_AXES.forEach((group, axis) => { if (group.includes(word)) vector[axis]! += 1; });
    const norm = Math.hypot(...vector);
    return norm === 0 ? vector : vector.map((value) => value / norm);
  }
};
// What LangGraph.js 1.7.4 returns for `search(["ns"], { query: "car maintenance" })` over A "automobile repair" and B
// "sea voyage" (both indexed on `text`): A scores 1 and B scores 0. Native also lists zero-score and unembedded items;
// Omega returns only the hits the store's semantic leg scored above zero, so the comparison is over native hits with a
// score above zero. With limit 1 native returns [A]; with offset 1 it returns only zero-score items.
const NATIVE_POSITIVE = { plain: ["A"], limit1: ["A"], offset1: [] as string[], filtered: ["A"] };

const wait = (ms = 12) => new Promise((resolve) => setTimeout(resolve, ms));
const SECRET_KEY_BLOCK = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";
const SECRET_TOKEN = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";

function build(memory: MemoryStore, options?: Parameters<typeof adapter.toLangGraphStore>[1]): LangGraphStoreLike {
  return adapter.toLangGraphStore(memory, options);
}

describe.each(BACKENDS)("Omega memory as a LangGraph store (%s)", (_name, makeBackend) => {
  const fresh = () => {
    const memory = makeBackend();
    return { memory, store: build(memory) };
  };

  it("round-trips nested values through put and get", async () => {
    const { store } = fresh();
    const value = { name: "Ada", nested: { list: [1, 2, { deep: true }], none: null, text: "multi\nline" }, count: 3 };
    await store.put(["users", "ada"], "profile", value);
    const item = await store.get(["users", "ada"], "profile");
    expect(item).not.toBeNull();
    expect(item?.value).toEqual(value);
    expect(item?.namespace).toEqual(["users", "ada"]);
    expect(item?.key).toBe("profile");
    expect(item?.createdAt).toBeInstanceOf(Date);
    expect(item?.updatedAt).toBeInstanceOf(Date);
  });

  it("returns null for a missing key and for a key under another namespace", async () => {
    const { store } = fresh();
    expect(await store.get(["a"], "missing")).toBeNull();
    await store.put(["a"], "k", { v: 1 });
    expect(await store.get(["b"], "k")).toBeNull();
    expect(await store.get(["a"], "other")).toBeNull();
  });

  it("deletes an item with put of null and with delete", async () => {
    const { store } = fresh();
    await store.put(["a"], "one", { v: 1 });
    await store.put(["a"], "two", { v: 2 });
    await store.put(["a"], "one", null as unknown as Record<string, unknown>);
    expect(await store.get(["a"], "one")).toBeNull();
    await store.delete(["a"], "two");
    expect(await store.get(["a"], "two")).toBeNull();
    await store.delete(["a"], "never-existed");
    expect(await store.search(["a"])).toEqual([]);
  });

  it("keeps one record per namespace and key and keeps createdAt on update", async () => {
    const { memory, store } = fresh();
    await store.put(["a"], "k", { v: 1 });
    const first = await store.get(["a"], "k");
    await wait();
    await store.put(["a"], "k", { v: 2 });
    const second = await store.get(["a"], "k");
    expect(second?.value).toEqual({ v: 2 });
    expect(second?.createdAt.getTime()).toBe(first?.createdAt.getTime());
    expect(second?.updatedAt.getTime()).toBeGreaterThan(first?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY);
    expect(await memory.list()).toHaveLength(1);
  });

  it("searches by namespace prefix in updatedAt descending then key order", async () => {
    const { store } = fresh();
    await store.put(["docs", "x"], "b", { n: 1 });
    await wait();
    await store.put(["docs", "x"], "a", { n: 2 });
    await wait();
    await store.put(["docs", "y"], "c", { n: 3 });
    await store.put(["other"], "z", { n: 4 });
    const all = await store.search(["docs"]);
    expect(all.map((item) => item.key)).toEqual(["c", "a", "b"]);
    const narrow = await store.search(["docs", "x"]);
    expect(narrow.map((item) => item.key)).toEqual(["a", "b"]);
    expect((await store.search([])).map((item) => item.key)).toHaveLength(4);
    expect(narrow[0]?.score).toBeUndefined();
  });

  it("breaks updatedAt ties by key", async () => {
    const { store } = fresh();
    await store.put(["t"], "b", { n: 1 });
    await store.put(["t"], "a", { n: 1 });
    const found = await store.search(["t"]);
    const sorted = [...found].sort((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime() || (x.key < y.key ? -1 : 1));
    expect(found.map((item) => item.key)).toEqual(sorted.map((item) => item.key));
  });

  it("ranks a query search with scores and restricts it to the prefix", async () => {
    const { store } = fresh();
    await store.put(["notes", "a"], "k1", { text: "the quick brown fox jumps over the lazy dog" });
    await store.put(["notes", "a"], "k2", { text: "a quick note about gardening" });
    await store.put(["notes", "b"], "k3", { text: "quick fox in another namespace" });
    await store.put(["unrelated"], "k4", { text: "quick brown fox outside the prefix" });
    const hits = await store.search(["notes", "a"], { query: "quick brown fox" });
    expect(hits.map((item) => item.key)).toEqual(["k1", "k2"]);
    expect(hits[0]?.score).toBeTypeOf("number");
    expect(hits[0]?.score ?? 0).toBeGreaterThan(hits[1]?.score ?? Number.POSITIVE_INFINITY);
    const wide = await store.search(["notes"], { query: "quick brown fox" });
    expect(wide.map((item) => item.key).sort()).toEqual(["k1", "k2", "k3"]);
    expect(wide.every((item) => item.namespace[0] === "notes")).toBe(true);
    expect(await store.search(["notes"], { query: "zebra" })).toEqual([]);
  });

  it("filters by exact match and by each comparison operator", async () => {
    const { store } = fresh();
    await store.put(["f"], "a", { color: "red", size: 1 });
    await store.put(["f"], "b", { color: "blue", size: 5 });
    await store.put(["f"], "c", { color: "red", size: 9 });
    const keys = async (filter: Record<string, unknown>) =>
      (await store.search(["f"], { filter })).map((item) => item.key).sort();
    expect(await keys({ color: "red" })).toEqual(["a", "c"]);
    expect(await keys({ color: "red", size: 9 })).toEqual(["c"]);
    expect(await keys({ size: { $eq: 5 } })).toEqual(["b"]);
    expect(await keys({ size: { $ne: 5 } })).toEqual(["a", "c"]);
    expect(await keys({ size: { $gt: 1 } })).toEqual(["b", "c"]);
    expect(await keys({ size: { $gte: 5 } })).toEqual(["b", "c"]);
    expect(await keys({ size: { $lt: 5 } })).toEqual(["a"]);
    expect(await keys({ size: { $lte: 5 } })).toEqual(["a", "b"]);
    expect(await keys({ color: "red", size: { $gt: 1 } })).toEqual(["c"]);
    expect(await keys({ missing: "x" })).toEqual([]);
  });

  it("applies limit and offset after filtering, with defaults of 10 and 0", async () => {
    const { store } = fresh();
    for (let index = 0; index < 12; index += 1) {
      await store.put(["p"], `k${String(index).padStart(2, "0")}`, { parity: index % 2 === 0 ? "even" : "odd", index });
    }
    expect(await store.search(["p"])).toHaveLength(10);
    const even = await store.search(["p"], { filter: { parity: "even" }, limit: 100 });
    expect(even).toHaveLength(6);
    const page = await store.search(["p"], { filter: { parity: "even" }, limit: 2, offset: 2 });
    expect(page.map((item) => item.key)).toEqual(even.slice(2, 4).map((item) => item.key));
    expect(await store.search(["p"], { filter: { parity: "even" }, limit: 5, offset: 4 })).toHaveLength(2);
    expect(await store.search(["p"], { offset: 11, limit: 5 })).toHaveLength(1);
  });

  it("excludes index false items from a query search and finds them by prefix and filter", async () => {
    const { store } = fresh();
    await store.put(["i"], "hidden", { text: "orchid greenhouse secrets", tag: "h" }, false);
    await store.put(["i"], "shown", { text: "orchid greenhouse tour", tag: "s" });
    const ranked = await store.search(["i"], { query: "orchid greenhouse" });
    expect(ranked.map((item) => item.key)).toEqual(["shown"]);
    expect((await store.search(["i"])).map((item) => item.key).sort()).toEqual(["hidden", "shown"]);
    expect((await store.search(["i"], { filter: { tag: "h" } })).map((item) => item.key)).toEqual(["hidden"]);
    expect((await store.get(["i"], "hidden"))?.value).toEqual({ text: "orchid greenhouse secrets", tag: "h" });
  });

  const semantic = (embedder: MemoryEmbedder | null = conceptEmbedder) => build(makeBackend({ embedder }));
  async function putSemanticPair(store: LangGraphStoreLike): Promise<void> {
    await store.put(["ns"], "A", { text: "automobile repair", note: "zzz" }, ["text"]);
    await store.put(["ns"], "B", { text: "sea voyage", note: "zzz" }, ["text"]);
  }
  const keys = (items: ReadonlyArray<{ key: string }>) => items.map((item) => item.key);

  it("INDEX-SEMANTIC-NO-SHARED-WORD-RETURNED: an indexed item the embedder matched is returned without a shared word", async () => {
    const store = semantic();
    await putSemanticPair(store);
    const hits = await store.search(["ns"], { query: "car maintenance" });
    expect(keys(hits)).toEqual(NATIVE_POSITIVE.plain);
    expect(hits[0]?.score ?? 0).toBeGreaterThan(0);
    // A filter narrows the semantic hits like the native store: B and A match the filter, only A scores above zero.
    expect(keys(await store.search(["ns"], { query: "car maintenance", filter: { note: "zzz" } }))).toEqual(NATIVE_POSITIVE.filtered);
    expect(await store.search(["ns"], { query: "car maintenance", filter: { note: "none" } })).toEqual([]);
  });

  it("INDEX-SEMANTIC-LIMIT-OFFSET-MATCH-NATIVE: limit and offset page the semantic hits like the native store", async () => {
    const store = semantic();
    await putSemanticPair(store);
    expect(keys(await store.search(["ns"], { query: "car maintenance", limit: 1 }))).toEqual(NATIVE_POSITIVE.limit1);
    expect(keys(await store.search(["ns"], { query: "car maintenance", offset: 1 }))).toEqual(NATIVE_POSITIVE.offset1);
  });

  it("NO-EMBEDDER-LEXICAL-UNCHANGED: without an embedder an indexed item needs a shared word", async () => {
    const store = semantic(null);
    await putSemanticPair(store);
    expect(await store.search(["ns"], { query: "car maintenance" })).toEqual([]);
    await store.put(["ns"], "L", { text: "car maintenance schedule", note: "zzz" }, ["text"]);
    expect(keys(await store.search(["ns"], { query: "car maintenance" }))).toEqual(["L"]);
  });

  it("INDEX-FALSE-UNCHANGED: an index false item stays out of a semantic query and is found by prefix and filter", async () => {
    const store = semantic();
    await store.put(["ns"], "K", { text: "car maintenance log", note: "zzz" }, ["text"]);
    await store.put(["ns"], "D", { text: "car maintenance", tag: "d" }, false);
    expect(keys(await store.search(["ns"], { query: "car maintenance" }))).toEqual(["K"]);
    expect(keys(await store.search(["ns"])).sort()).toEqual(["D", "K"]);
    expect(keys(await store.search(["ns"], { filter: { tag: "d" } }))).toEqual(["D"]);
  });

  it("FILTER-UNCHANGED: a filter narrows the semantic results exactly", async () => {
    const store = semantic();
    await store.put(["ns"], "X", { text: "car maintenance one", tag: "x" }, ["text"]);
    await store.put(["ns"], "Y", { text: "car maintenance two", tag: "y" }, ["text"]);
    expect(keys(await store.search(["ns"], { query: "car maintenance", filter: { tag: "x" } }))).toEqual(["X"]);
    expect(keys(await store.search(["ns"], { query: "car maintenance", filter: { tag: "y" } }))).toEqual(["Y"]);
    expect(await store.search(["ns"], { query: "car maintenance", filter: { tag: "none" } })).toEqual([]);
  });

  it("UNINDEXED-ITEM-UNCHANGED: an item put without index paths ranks by the store's semantic search as before", async () => {
    const store = semantic();
    await store.put(["ns"], "U", { text: "automobile repair", note: "zzz" });
    await store.put(["ns"], "V", { text: "sea voyage", note: "zzz" });
    expect(keys(await store.search(["ns"], { query: "car maintenance" }))).toEqual(["U"]);
  });

  it("indexes only the listed value paths for a query search", async () => {
    const { store } = fresh();
    await store.put(["ix"], "k", { title: "telescope maintenance", body: "completely unrelated words", meta: { topic: "astronomy" } }, ["title", "meta.topic"]);
    expect((await store.search(["ix"], { query: "telescope" })).map((item) => item.key)).toEqual(["k"]);
    expect((await store.search(["ix"], { query: "astronomy" })).map((item) => item.key)).toEqual(["k"]);
    expect(await store.search(["ix"], { query: "unrelated" })).toEqual([]);
    expect((await store.get(["ix"], "k"))?.value.body).toBe("completely unrelated words");
  });

  it("lists namespaces with prefix, suffix, maxDepth, limit and offset", async () => {
    const { store } = fresh();
    await store.put(["a", "b", "c"], "k", { v: 1 });
    await store.put(["a", "b", "d"], "k", { v: 1 });
    await store.put(["a", "x"], "k", { v: 1 });
    await store.put(["z"], "k", { v: 1 });
    expect(await store.listNamespaces()).toEqual([["a", "b", "c"], ["a", "b", "d"], ["a", "x"], ["z"]]);
    expect(await store.listNamespaces({ prefix: ["a"] })).toEqual([["a", "b", "c"], ["a", "b", "d"], ["a", "x"]]);
    expect(await store.listNamespaces({ prefix: ["a", "b"] })).toEqual([["a", "b", "c"], ["a", "b", "d"]]);
    expect(await store.listNamespaces({ suffix: ["d"] })).toEqual([["a", "b", "d"]]);
    expect(await store.listNamespaces({ prefix: ["a"], suffix: ["x"] })).toEqual([["a", "x"]]);
    expect(await store.listNamespaces({ maxDepth: 2 })).toEqual([["a", "b"], ["a", "x"], ["z"]]);
    expect(await store.listNamespaces({ maxDepth: 1 })).toEqual([["a"], ["z"]]);
    expect(await store.listNamespaces({ limit: 2 })).toEqual([["a", "b", "c"], ["a", "b", "d"]]);
    expect(await store.listNamespaces({ limit: 2, offset: 2 })).toEqual([["a", "x"], ["z"]]);
    expect(await store.listNamespaces({ prefix: ["nothing"] })).toEqual([]);
  });

  it("drops a namespace from listNamespaces once its last item is deleted", async () => {
    const { store } = fresh();
    await store.put(["gone"], "k", { v: 1 });
    await store.delete(["gone"], "k");
    expect(await store.listNamespaces()).toEqual([]);
  });

  it("runs batch operations in order and returns one result per operation", async () => {
    const { store } = fresh();
    const results = await store.batch([
      { namespace: ["b"], key: "k", value: { v: 1 } },
      { namespace: ["b"], key: "k" },
      { namespacePrefix: ["b"], filter: { v: 1 }, limit: 5, offset: 0 },
      { matchConditions: [{ matchType: "prefix", path: ["b"] }], limit: 10, offset: 0 },
      { namespace: ["b"], key: "k", value: null },
      { namespace: ["b"], key: "k" }
    ]);
    expect(results).toHaveLength(6);
    expect(results[0] ?? null).toBeNull();
    expect((results[1] as { value: unknown }).value).toEqual({ v: 1 });
    expect((results[2] as Array<{ key: string }>).map((item) => item.key)).toEqual(["k"]);
    expect(results[3]).toEqual([["b"]]);
    expect(results[4] ?? null).toBeNull();
    expect(results[5]).toBeNull();
  });

  it("rejects an empty namespace label and a label containing a period", async () => {
    const { store } = fresh();
    await expect(store.put(["ok", ""], "k", { v: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["has.dot"], "k", { v: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["has.dot"], "k", { v: 1 })).rejects.toThrow(/namespace/i);
    await expect(store.get(["a", ""], "k")).rejects.toBeInstanceOf(TypeError);
    await expect(store.search(["a.b"])).rejects.toBeInstanceOf(TypeError);
    await expect(store.delete([""], "k")).rejects.toBeInstanceOf(TypeError);
    await expect(store.put([], "k", { v: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put([1 as unknown as string], "k", { v: 1 })).rejects.toBeInstanceOf(TypeError);
  });

  it("start and stop are no-ops that resolve", async () => {
    const { store } = fresh();
    await expect(store.start()).resolves.toBeUndefined();
    await expect(store.stop()).resolves.toBeUndefined();
  });

  it("rejects a put whose value carries a secret and writes nothing", async () => {
    const { memory, store } = fresh();
    await expect(store.put(["s"], "k", { note: SECRET_KEY_BLOCK })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    await expect(store.put(["s"], "k2", { token: SECRET_TOKEN })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    await expect(store.put(["s"], "k3", { note: "fine" }, ["note"])).resolves.toBeUndefined();
    expect(await store.get(["s"], "k")).toBeNull();
    expect(await store.get(["s"], "k2")).toBeNull();
    expect(await memory.list()).toHaveLength(1);
  });

  it("rejects a secret in a later put and keeps the earlier value", async () => {
    const { store } = fresh();
    await store.put(["s"], "k", { note: "first" });
    await expect(store.put(["s"], "k", { note: SECRET_TOKEN })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect((await store.get(["s"], "k"))?.value).toEqual({ note: "first" });
  });

  it("rejects a secret in an indexed path, an unindexed field and a namespace label", async () => {
    const { memory, store } = fresh();
    await expect(store.put(["s"], "a", { public: "ok", hidden: SECRET_TOKEN }, ["public"])).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    await expect(store.put(["s"], "b", { hidden: SECRET_TOKEN }, false)).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    // A label is refused with a TypeError naming the field: the key and label design stores no rewritten key.
    await expect(store.put([SECRET_TOKEN], "c", { v: 1 })).rejects.toBeInstanceOf(TypeError);
    expect(await memory.list()).toHaveLength(0);
  });

  it("rejects a value that JSON cannot represent exactly", async () => {
    const { memory, store } = fresh();
    await expect(store.put(["j"], "k", { when: new Date(0) })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["j"], "k", { n: Number.NaN })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["j"], "k", { u: undefined })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["j"], "k", { f: () => 1 })).rejects.toBeInstanceOf(TypeError);
    expect(await memory.list()).toHaveLength(0);
  });
});

describe.each(BACKENDS)("tenancy of the LangGraph store (%s)", (_name, makeBackend) => {
  it("refuses a multi-tenant store with no identity at construction and names the fix", () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    expect(() => adapter.toLangGraphStore(memory)).toThrow(TypeError);
    expect(() => adapter.toLangGraphStore(memory)).toThrow(/identity/);
    expect(() => adapter.toLangGraphStore(memory, { identity: {} })).toThrow(/orgId/);
    expect(() => adapter.toLangGraphStore(memory, { identity: { ownerId: "u1" } })).toThrow(TypeError);
  });

  it("keeps two organizations on one multi-tenant store apart for get, search and listNamespaces", async () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    const acme = adapter.toLangGraphStore(memory, { identity: { orgId: "acme" } });
    const globex = adapter.toLangGraphStore(memory, { identity: { orgId: "globex" } });
    await acme.put(["shared", "ns"], "k", { owner: "acme", text: "launch plan for the comet" });
    await globex.put(["globex-only"], "k", { owner: "globex", text: "launch plan for the nebula" });

    expect((await acme.get(["shared", "ns"], "k"))?.value.owner).toBe("acme");
    expect(await globex.get(["shared", "ns"], "k")).toBeNull();
    expect(await acme.get(["globex-only"], "k")).toBeNull();

    expect((await acme.search([])).map((item) => item.value.owner)).toEqual(["acme"]);
    expect((await globex.search([])).map((item) => item.value.owner)).toEqual(["globex"]);
    expect((await acme.search([], { query: "launch plan" })).map((item) => item.value.owner)).toEqual(["acme"]);
    expect((await globex.search([], { query: "launch plan" })).map((item) => item.value.owner)).toEqual(["globex"]);

    expect(await acme.listNamespaces()).toEqual([["shared", "ns"]]);
    expect(await globex.listNamespaces()).toEqual([["globex-only"]]);
  });

  it("writes the same namespace and key for two organizations as two separate items", async () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    const acme = adapter.toLangGraphStore(memory, { identity: { orgId: "acme" } });
    const globex = adapter.toLangGraphStore(memory, { identity: { orgId: "globex" } });
    await acme.put(["same"], "k", { owner: "acme" });
    await globex.put(["same"], "k", { owner: "globex" });
    expect((await acme.get(["same"], "k"))?.value).toEqual({ owner: "acme" });
    expect((await globex.get(["same"], "k"))?.value).toEqual({ owner: "globex" });
    await globex.delete(["same"], "k");
    expect(await globex.get(["same"], "k")).toBeNull();
    expect((await acme.get(["same"], "k"))?.value).toEqual({ owner: "acme" });
  });

  it("stores each item under the adapter's organization and scope and never as a global record", async () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    const store = adapter.toLangGraphStore(memory, { identity: { orgId: "acme", ownerId: "u1" }, scope: "user", kind: "preference" });
    await store.put(["prefs"], "k", { theme: "dark" });
    const records = (await memory.list(undefined, { identity: { orgId: "acme", ownerId: "u1" } } as never)) as Array<{ scope: string; orgId?: string; ownerId?: string; kind?: string }>;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ scope: "user", orgId: "acme", ownerId: "u1", kind: "preference" });
  });

  it("refuses a scope that its identity cannot satisfy at construction", () => {
    const memory = makeBackend();
    expect(() => adapter.toLangGraphStore(memory, { scope: "org" })).toThrow(/orgId/);
    expect(() => adapter.toLangGraphStore(memory, { scope: "user", identity: { orgId: "acme" } })).toThrow(/ownerId/);
  });

  it("in a single-org store an adapter with no identity sees only its own global items, not other records", async () => {
    const memory = makeBackend();
    await memory.put({ scope: "global", content: "unrelated note", tags: [], importance: 0.5 });
    await memory.put({ scope: "org", orgId: "acme", content: "org note", tags: [], importance: 0.5 });
    const store = adapter.toLangGraphStore(memory);
    await store.put(["n"], "k", { v: 1 });
    expect((await store.search([])).map((item) => item.key)).toEqual(["k"]);
    expect(await store.listNamespaces()).toEqual([["n"]]);
  });
});

describe("LangGraph store module hygiene", () => {
  it("exports toLangGraphStore and does not import any @langchain package", () => {
    expect(adapter.toLangGraphStore).toBeTypeOf("function");
    const source = join(import.meta.dirname, "langgraph-store.ts");
    expect(readdirSync(import.meta.dirname)).toContain("langgraph-store.ts");
    const text = readFileSync(source, "utf8");
    expect(text).not.toMatch(/@langchain\//);
    expect(text).not.toMatch(/@langchain\/langgraph/);
  });

  it("reads its options as own data properties only", async () => {
    const inherited = Object.create({ identity: { orgId: "acme" }, scope: "org", kind: "episodic" }) as Record<string, unknown>;
    const memory = new InMemoryMemoryStore();
    const store = adapter.toLangGraphStore(memory, inherited as never);
    await store.put(["n"], "k", { v: 1 });
    const records = await memory.list();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ scope: "global" });
    expect(records[0]?.orgId).toBeUndefined();
    expect(records[0]?.kind).not.toBe("episodic");
    const searchOptions = Object.create({ limit: 1, filter: { v: 99 } }) as Record<string, unknown>;
    await store.put(["n"], "k2", { v: 2 });
    expect(await store.search(["n"], searchOptions as never)).toHaveLength(2);
  });

  it("serialises concurrent puts of one key into one record", async () => {
    const memory = new InMemoryMemoryStore();
    const store = adapter.toLangGraphStore(memory);
    await Promise.all(Array.from({ length: 8 }, (_, index) => store.put(["c"], "k", { index })));
    expect(await memory.list()).toHaveLength(1);
    expect(await store.search(["c"])).toHaveLength(1);
  });
});

describe.each(BACKENDS)("LangGraph store review fixes: stored values stay valid and screened (%s)", (_name, makeBackend) => {
  const fresh = () => {
    const memory = makeBackend();
    return { memory, store: build(memory) };
  };

  it("stores a Luhn-valid 16-digit string masked at the leaf, as valid JSON that get reads", async () => {
    const { memory, store } = fresh();
    await store.put(["m"], "k", { account: "4111111111111111", other: 7 });
    const item = await store.get(["m"], "k");
    expect(item).not.toBeNull();
    expect(item?.value.account).toMatch(/^\[REDACTED:pii\.credit-card\]$/);
    expect(item?.value.other).toBe(7);
    const [record] = (await memory.list()) as Array<{ content: string }>;
    expect(() => JSON.parse(record?.content ?? "")).not.toThrow();
  });

  it("stores an email after an escaped newline masked at the leaf, as valid JSON that get reads", async () => {
    const { memory, store } = fresh();
    await store.put(["m"], "k", { text: "Contact:\nbob@example.com" });
    const item = await store.get(["m"], "k");
    expect(item?.value).toEqual({ text: "Contact:\n[REDACTED:pii.email]" });
    const [record] = (await memory.list()) as Array<{ content: string }>;
    expect(JSON.parse(record?.content ?? "")).toEqual([["m"], "k", { text: "Contact:\n[REDACTED:pii.email]" }]);
  });

  it("updates a readable value with a masked one and keeps the item readable, deletable and overwritable", async () => {
    const { memory, store } = fresh();
    await store.put(["m"], "k", { text: "plain" });
    await store.put(["m"], "k", { text: "Contact:\nbob@example.com", account: "4111111111111111" });
    expect((await store.get(["m"], "k"))?.value).toEqual({ text: "Contact:\n[REDACTED:pii.email]", account: "[REDACTED:pii.credit-card]" });
    await store.put(["m"], "k", { text: "again" });
    expect((await store.get(["m"], "k"))?.value).toEqual({ text: "again" });
    await store.delete(["m"], "k");
    expect(await store.get(["m"], "k")).toBeNull();
    expect(await memory.list()).toHaveLength(0);
  });

  it("refuses an assigned secret behind an escaped quote and writes nothing", async () => {
    const { memory, store } = fresh();
    await expect(store.put(["cfg"], "db", { env: 'DB_PASSWORD="Xk3mQ9pL2zR7"' })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect(await memory.list()).toHaveLength(0);
  });

  it("refuses an assigned secret behind an escaped newline and keeps the earlier value", async () => {
    const { memory, store } = fresh();
    await store.put(["cfg"], "db", { yaml: "ok" });
    await expect(store.put(["cfg"], "db", { yaml: "password:\n  Xk3mQ9pL2zR7" })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
    expect((await store.get(["cfg"], "db"))?.value).toEqual({ yaml: "ok" });
    expect(await memory.list()).toHaveLength(1);
  });
});

describe.each(BACKENDS)("LangGraph store review fixes: keys and namespace labels round-trip exactly (%s)", (_name, makeBackend) => {
  it("refuses a namespace label with personal data and a key with personal data, naming the field and not the value", async () => {
    const memory = makeBackend();
    const store = build(memory);
    const label = store.put(["users", "+14155552671"], "prefs", { theme: "dark" });
    await expect(label).rejects.toBeInstanceOf(TypeError);
    await expect(label).rejects.toThrow(/namespace label/);
    await expect(label).rejects.not.toThrow(/14155552671/);
    const key = store.put(["users"], "jane@acme.com", { v: 1 });
    await expect(key).rejects.toBeInstanceOf(TypeError);
    await expect(key).rejects.toThrow(/key/);
    await expect(key).rejects.not.toThrow(/jane@acme/);
    expect(await memory.list()).toHaveLength(0);
    expect(await store.listNamespaces()).toEqual([]);
  });

  it("refuses a namespace label or key that carries a secret with a TypeError", async () => {
    const memory = makeBackend();
    const store = build(memory);
    await expect(store.put([SECRET_TOKEN], "k", { v: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(store.put(["s"], SECRET_TOKEN, { v: 1 })).rejects.toBeInstanceOf(TypeError);
    expect(await memory.list()).toHaveLength(0);
  });

  it("keeps a clean key and label exactly as written", async () => {
    const store = build(makeBackend());
    await store.put(["users", "ada-lovelace"], "prefs/1", { theme: "dark" });
    expect(await store.listNamespaces()).toEqual([["users", "ada-lovelace"]]);
    expect((await store.search(["users", "ada-lovelace"])).map((item) => item.key)).toEqual(["prefs/1"]);
  });
});

describe.each(BACKENDS)("LangGraph store review fixes: refused deletes reject (%s)", (_name, makeBackend) => {
  it("rejects delete and put of null when a multi-tenant session-scope store refuses the delete, and keeps the item", async () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    const store = build(memory, { identity: { orgId: "acme", sessionId: "s1" }, scope: "session" });
    await store.put(["ns"], "k", { v: 1 });
    await expect(store.delete(["ns"], "k")).rejects.toThrow(/delete/);
    await expect(store.put(["ns"], "k", null as unknown as Record<string, unknown>)).rejects.toThrow(/delete/);
    expect((await store.get(["ns"], "k"))?.value).toEqual({ v: 1 });
  });

  it("still resolves when the item is already absent", async () => {
    const store = build(makeBackend());
    await expect(store.delete(["ns"], "absent")).resolves.toBeUndefined();
  });
});

describe.each(BACKENDS)("LangGraph store review fixes: two records for one key reconcile (%s)", (_name, makeBackend) => {
  /** An older and a newer record for ("d", "k"), as two racing adapters leave them. */
  async function duplicated() {
    const memory = makeBackend();
    const store = build(memory);
    await store.put(["d"], "k", { v: 1 });
    const [first] = (await memory.list()) as MemoryRecord[];
    await wait();
    await memory.put({
      scope: first!.scope,
      kind: first!.kind,
      content: JSON.stringify([["d"], "k", { v: 2 }]),
      tags: first!.tags,
      importance: first!.importance,
      metadata: first!.metadata
    });
    expect(await memory.list()).toHaveLength(2);
    return { memory, store };
  }

  it("returns one item, the newest, from get and search", async () => {
    const { store } = await duplicated();
    expect((await store.get(["d"], "k"))?.value).toEqual({ v: 2 });
    const found = await store.search(["d"]);
    expect(found).toHaveLength(1);
    expect(found[0]?.value).toEqual({ v: 2 });
    expect(await store.listNamespaces()).toEqual([["d"]]);
  });

  it("deletes every copy", async () => {
    const { memory, store } = await duplicated();
    await store.delete(["d"], "k");
    expect(await store.get(["d"], "k")).toBeNull();
    expect(await memory.list()).toHaveLength(0);
  });

  it("updates the newest copy and removes the rest on put", async () => {
    const { memory, store } = await duplicated();
    await store.put(["d"], "k", { v: 3 });
    expect((await store.get(["d"], "k"))?.value).toEqual({ v: 3 });
    expect(await memory.list()).toHaveLength(1);
  });
});

describe.each(BACKENDS)("LangGraph store review fixes: query search is not crowded out (%s)", (_name, makeBackend) => {
  it("finds a matching item when other records of the same scope rank above it", async () => {
    const memory = makeBackend();
    const store = build(memory, { identity: { orgId: "acme" }, scope: "org" });
    await store.put(["prefs"], "tea", { text: "green tea in the morning" });
    await store.put(["prefs"], "coffee", { text: "coffee with oat milk" });
    await store.put(["prefs"], "juice", { text: "orange juice" });
    for (let index = 0; index < 20; index += 1) {
      await memory.put({
        scope: "org",
        orgId: "acme",
        kind: "semantic",
        content: `coffee coffee coffee note ${index}: coffee is on the office menu`,
        tags: [],
        importance: 0.9
      });
    }
    const hits = await store.search(["prefs"], { query: "coffee" });
    expect(hits.map((item) => item.key)).toEqual(["coffee"]);
    expect(hits[0]?.score).toBeTypeOf("number");
  });

  it("widens the store's limit when non-adapter records carry the adapter's tag", async () => {
    const memory = makeBackend();
    const store = build(memory, { identity: { orgId: "acme" }, scope: "org" });
    await store.put(["prefs"], "coffee", { text: "coffee with oat milk" });
    for (let index = 0; index < 20; index += 1) {
      await memory.put({
        scope: "org",
        orgId: "acme",
        kind: "semantic",
        content: `coffee coffee coffee note ${index}: coffee is on the office menu`,
        tags: ["langgraph"],
        importance: 0.9
      });
    }
    const hits = await store.search(["prefs"], { query: "coffee" });
    expect(hits.map((item) => item.key)).toEqual(["coffee"]);
  });
});

describe.each(BACKENDS)("LangGraph store fix round 2: the store's own gate (%s)", (name, makeBackend) => {
  const keepPersonalData = (): MemoryStore & { list(): Promise<unknown[]> } =>
    name === "InMemoryMemoryStore"
      ? new InMemoryMemoryStore({ writeGate: { redactPii: false } })
      : new FileMemoryStore(join(directory, `keep-${counter += 1}.json`), { writeGate: { redactPii: false } });

  it("keeps an email leaf and an email key unmasked on a store built with redactPii: false", async () => {
    const memory = keepPersonalData();
    const store = build(memory);
    await store.put(["contacts", "bob@example"], "bob@example.com", { email: "bob@example.com" });
    const item = await store.get(["contacts", "bob@example"], "bob@example.com");
    expect(item?.value).toEqual({ email: "bob@example.com" });
    await store.put(["contacts", "bob@example"], "bob@example.com", { email: "bob@example.org" });
    expect((await store.get(["contacts", "bob@example"], "bob@example.com"))?.value).toEqual({ email: "bob@example.org" });
  });

  it("still refuses a secret on a store built with redactPii: false", async () => {
    const store = build(keepPersonalData());
    await expect(store.put(["m"], "k", { token: SECRET_TOKEN })).rejects.toBeInstanceOf(MemoryWriteBlockedError);
  });

  it("masks an email leaf and refuses an email key on a default-gated store", async () => {
    const { store } = { store: build(makeBackend()) };
    await store.put(["contacts"], "c1", { email: "bob@example.com" });
    expect((await store.get(["contacts"], "c1"))?.value).toEqual({ email: "[REDACTED:pii.email]" });
    await expect(store.put(["contacts"], "bob@example.com", { a: 1 })).rejects.toBeInstanceOf(TypeError);
  });

  it("lets options.writeGate override the store's gate when passed explicitly", async () => {
    const store = build(keepPersonalData(), { writeGate: {} });
    await store.put(["contacts"], "c1", { email: "bob@example.com" });
    expect((await store.get(["contacts"], "c1"))?.value).toEqual({ email: "[REDACTED:pii.email]" });
  });

  it("stores as given on a store built with writeGate: false", async () => {
    const memory = name === "InMemoryMemoryStore"
      ? new InMemoryMemoryStore({ writeGate: false })
      : new FileMemoryStore(join(directory, `off-${counter += 1}.json`), { writeGate: false });
    const store = build(memory);
    await store.put(["m"], "k", { email: "bob@example.com", token: SECRET_TOKEN });
    expect((await store.get(["m"], "k"))?.value).toEqual({ email: "bob@example.com", token: SECRET_TOKEN });
  });

  it("uses the default gate for a connector that does not expose its gate", async () => {
    const inner = keepPersonalData();
    const bare: MemoryStore = {
      put: (record, ...rest) => inner.put(record, ...rest),
      search: (query, ...rest) => inner.search(query, ...rest),
      list: (...args: Parameters<MemoryStore["list"]>) => inner.list(...args),
      delete: (...args: Parameters<MemoryStore["delete"]>) => inner.delete(...args)
    } as unknown as MemoryStore;
    const store = build(bare);
    await store.put(["contacts"], "c1", { email: "bob@example.com" });
    expect((await store.get(["contacts"], "c1"))?.value).toEqual({ email: "[REDACTED:pii.email]" });
  });
});

describe.each(BACKENDS)("LangGraph store fix round 2: concurrent delete of a gone record (%s)", (_name, makeBackend) => {
  it("resolves both deletes when two adapters over one store delete the same key at once", async () => {
    const memory = makeBackend();
    const first = build(memory);
    const second = build(memory);
    await first.put(["m"], "k", { v: 1 });
    await expect(Promise.all([first.delete(["m"], "k"), second.delete(["m"], "k")])).resolves.toEqual([undefined, undefined]);
    expect(await memory.list()).toHaveLength(0);
  });

  it("resolves both puts of null when two adapters race", async () => {
    const memory = makeBackend();
    const first = build(memory);
    const second = build(memory);
    await first.put(["m"], "k", { v: 1 });
    const gone = null as unknown as Record<string, unknown>;
    await expect(Promise.all([first.put(["m"], "k", gone), second.put(["m"], "k", gone)])).resolves.toEqual([undefined, undefined]);
  });
});

describe.each(BACKENDS)("LangGraph store fix round 2: numbers keep their type (%s)", (name, makeBackend) => {
  const EPOCH_MS = 1763640000008; // Luhn-valid 13 digits

  it("keeps a card-shaped number a number on a store that keeps personal data, so range filters match it", async () => {
    const memory = name === "InMemoryMemoryStore"
      ? new InMemoryMemoryStore({ writeGate: { redactPii: false } })
      : new FileMemoryStore(join(directory, `num-${counter += 1}.json`), { writeGate: { redactPii: false } });
    const store = build(memory);
    await store.put(["events"], "e1", { at: EPOCH_MS, kind: "login" });
    expect((await store.get(["events"], "e1"))?.value).toEqual({ at: EPOCH_MS, kind: "login" });
    expect(await store.search(["events"], { filter: { at: { $gte: 1763600000000 } } })).toHaveLength(1);
    expect(await store.search(["events"], { filter: { at: { $lt: 1763700000000 } } })).toHaveLength(1);
    expect(await store.search(["events"], { filter: { at: EPOCH_MS } })).toHaveLength(1);
  });

  it("refuses a number the default gate would mask with a TypeError naming the field, and stores nothing", async () => {
    const memory = makeBackend();
    const store = build(memory);
    await expect(store.put(["events"], "e1", { nested: { at: EPOCH_MS } })).rejects.toThrow(/value\.nested\.at/);
    await expect(store.put(["events"], "e1", { at: EPOCH_MS })).rejects.toBeInstanceOf(TypeError);
    expect(await memory.list()).toHaveLength(0);
  });

  it("keeps an ordinary number a number on a default-gated store", async () => {
    const store = build(makeBackend());
    await store.put(["events"], "e1", { at: 1763640000001, n: [1, 2.5] });
    expect((await store.get(["events"], "e1"))?.value).toEqual({ at: 1763640000001, n: [1, 2.5] });
    expect(await store.search(["events"], { filter: { at: { $gt: 1763600000000 } } })).toHaveLength(1);
  });

  it("masks a card-shaped string leaf", async () => {
    const store = build(makeBackend());
    await store.put(["events"], "e1", { card: String(EPOCH_MS) });
    expect((await store.get(["events"], "e1"))?.value).toEqual({ card: "[REDACTED:pii.credit-card]" });
  });
});

describe.each(BACKENDS)("LangGraph store fix round 2: the rollback tells the truth (%s)", (_name, makeBackend) => {
  it("reports a record it could not remove, by id and without the value, and not 'removed'", async () => {
    const memory = makeBackend({ tenancy: "multi-tenant" });
    // The adapter's gate is looser than the store's, so the store rewrites the email and the post-write check fails.
    const store = build(memory, { identity: { orgId: "acme", sessionId: "s1" }, scope: "session", writeGate: { redactPii: false } });
    let message = "";
    try {
      await store.put(["m"], "k", { email: "bob@example.com" });
    } catch (error) {
      message = (error as Error).message;
    }
    const [record] = (await (memory as MemoryStore).list("session", { identity: { orgId: "acme", sessionId: "s1" } })) as MemoryRecord[];
    expect(message).toMatch(/could not be removed/);
    expect(message).not.toMatch(/the new record was removed/);
    expect(message).not.toContain("bob@example.com");
    expect(record).toBeDefined();
    expect(message).toContain(record!.id);
  });

  it("still says the record was removed when the delete succeeds", async () => {
    const memory = makeBackend();
    const store = build(memory, { writeGate: { redactPii: false } });
    await expect(store.put(["m"], "k", { email: "bob@example.com" })).rejects.toThrow(/the new record was removed/);
    expect(await memory.list()).toHaveLength(0);
  });
});

describe.each(BACKENDS)("LangGraph store fix round 3: errors carry no screened text (%s)", (_name, makeBackend) => {
  const EPOCH_MS = 1763640000008; // Luhn-valid 13 digits

  it("names no object key text the gate masks in the number refusal", async () => {
    const memory = makeBackend();
    const store = build(memory);
    const error = await store.put(["users"], "seen", { lastSeen: { "bob@example.com": EPOCH_MS } }).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TypeError);
    const message = (error as Error).message;
    expect(message).not.toContain("bob@example.com");
    expect(message).not.toContain("bob");
    expect(message).not.toContain("example");
    expect(message).toContain("value.lastSeen.<key#0>");
    expect(await memory.list()).toHaveLength(0);
  });

  it("names no secret-shaped key the gate masks when secrets are masked and not blocked", async () => {
    const store = build(makeBackend(), { writeGate: { blockOn: { secrets: false }, redactSecrets: true } });
    const error = await store.put(["users"], "seen", { second: 1, tokens: { first: 1, [SECRET_TOKEN]: EPOCH_MS } }).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).not.toContain("sk-ant");
    expect((error as Error).message).toContain("value.tokens.<key#1>");
  });

  it("keeps a key the gate passes unchanged in the path, and an array index", async () => {
    const store = build(makeBackend());
    const error = await store.put(["users"], "seen", { events: [{ at: EPOCH_MS }] }).then(() => undefined, (thrown: unknown) => thrown);
    expect((error as Error).message).toContain("value.events[0].at");
  });
});

describe("LangGraph store fix round 3: the pgvector store declares its gate", () => {
  const EPOCH_MS = 1763640000008;
  const client = { async query(): Promise<unknown> { return undefined; } };

  it("accepts a card-shaped number on a pgvector store built with redactPii: false", async () => {
    const pg = await PgVectorMemoryStore.open({ client, embedder: null, writeGate: { redactPii: false } });
    const store = build(pg, { scope: "workspace", identity: { workspaceId: "acme" } });
    await expect(store.put(["events"], "e1", { at: EPOCH_MS })).resolves.toBeUndefined();
  });

  it("stores a secret-shaped key as given on a pgvector store whose gate is off", async () => {
    const off = await PgVectorMemoryStore.open({ client, embedder: null, writeGate: false });
    await expect(build(off, { scope: "workspace", identity: { workspaceId: "acme" } }).put(["events"], "e1", { [SECRET_TOKEN]: 1 })).resolves.toBeUndefined();
  });

  it("says in the number refusal to build the memory store with writeGate, not to pass options.writeGate alone", async () => {
    const store = build(new InMemoryMemoryStore());
    const error = await store.put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(/writeGate/);
    expect((error as Error).message).not.toMatch(/options\.writeGate/);
    expect((error as Error).message).not.toMatch(/personal data/);
  });
});

describe.each(BACKENDS)("LangGraph store fix round 4: the number refusal gives advice that works (%s)", (_name, makeBackend) => {
  const EPOCH_MS = 1763640000008; // Luhn-valid 13 digits

  it("does not suggest options.writeGate alone on a default store, and names the store's writeGate", async () => {
    const store = build(makeBackend());
    const error = await store.put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    const message = (error as Error).message;
    expect(error).toBeInstanceOf(TypeError);
    expect(message).toMatch(/writeGate: \{ redactPii: false \}/);
    expect(message).toMatch(/memory store/);
    expect(message).not.toMatch(/options\.writeGate/);
    expect(message).not.toMatch(/would mask or refuse/);
  });

  it("stores the number when the memory store itself keeps personal data and the adapter passes no gate", async () => {
    const memory = _name === "InMemoryMemoryStore"
      ? new InMemoryMemoryStore({ writeGate: { redactPii: false } })
      : new FileMemoryStore(join(directory, `num4-${counter += 1}.json`), { writeGate: { redactPii: false } });
    const store = build(memory);
    await store.put(["events"], "e1", { at: EPOCH_MS });
    expect((await store.get(["events"], "e1"))?.value).toEqual({ at: EPOCH_MS });
  });

  it("names both gates when options.writeGate is given and still masks the number", async () => {
    const store = build(makeBackend(), { writeGate: { redactSecrets: true } });
    const error = await store.put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    const message = (error as Error).message;
    expect(error).toBeInstanceOf(TypeError);
    expect(message).toMatch(/options\.writeGate/);
    expect(message).toMatch(/memory store/);
    expect(message).toMatch(/also/);
  });
});

describe.each(BACKENDS)("LangGraph store fix round 4: the error path carries no text assembled from keys (%s)", (_name, makeBackend) => {
  const EPOCH_MS = 1763640000008;
  const message = async (value: Record<string, unknown>): Promise<string> => {
    const error = await build(makeBackend()).put(["users"], "seen", value).then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(TypeError);
    return (error as Error).message;
  };

  it("does not print an email that only forms when the keys are joined with a dot", async () => {
    const text = await message({ "zed@example": { org: EPOCH_MS } });
    expect(text).not.toContain("zed@example.org");
    expect(text).not.toContain("zed@example");
  });

  it("does not print a JWT that only forms when the keys are joined with dots", async () => {
    const text = await message({ eyJabcdef: { ghijklmn: { opqrstuv: EPOCH_MS } } });
    expect(text).not.toContain("eyJabcdef.ghijklmn.opqrstuv");
    expect(text).not.toContain("eyJabcdef");
  });

  it("still names plain keys", async () => {
    const text = await message({ settings: { limits: { at: EPOCH_MS } } });
    expect(text).toContain("value.settings.limits.at");
  });
});

describe("LangGraph store: the number refusal on a store that does not declare its write gate", () => {
  const EPOCH_MS = 1763640000008; // Luhn-valid 13 digits

  // A connector that forwards the four store calls and exposes no write gate, so the adapter screens with the default.
  const undeclared = (): MemoryStore => {
    const inner = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
    return {
      put: (record, ...rest) => inner.put(record, ...rest),
      search: (query, ...rest) => inner.search(query, ...rest),
      list: (...args: Parameters<MemoryStore["list"]>) => inner.list(...args),
      delete: (...args: Parameters<MemoryStore["delete"]>) => inner.delete(...args)
    } as unknown as MemoryStore;
  };

  it("names options.writeGate as the remedy, and following it stores the number", async () => {
    const connector = undeclared();
    const error = await build(connector).put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    const message = (error as Error).message;
    expect(error).toBeInstanceOf(TypeError);
    expect(message).toMatch(/options\.writeGate/);
    expect(message).toMatch(/redactPii: false/);
    expect(message).toMatch(/store it as a string/);
    const store = build(connector, { writeGate: { redactPii: false } });
    await store.put(["events"], "e1", { at: EPOCH_MS });
    expect((await store.get(["events"], "e1"))?.value).toEqual({ at: EPOCH_MS });
  });

  it("CONTROL: a store that declares its gate keeps the wording that names the memory store, not options.writeGate", async () => {
    const error = await build(new InMemoryMemoryStore()).put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(/memory store/);
    expect((error as Error).message).not.toMatch(/options\.writeGate/);
  });

  it("CONTROL: with options.writeGate given on an undeclared store, the existing wording and the set-too note stay", async () => {
    const error = await build(undeclared(), { writeGate: {} }).put(["events"], "e1", { at: EPOCH_MS }).then(() => undefined, (thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(/options\.writeGate is also set/);
  });
});
