import { describe, expect, it, vi } from "vitest";
import { InMemoryVectorStore, type Doc, type VectorStore } from "./vector-store.js";
import type { MultiVectorDocStore, MultiVectorRetrieverOptions } from "./multi-vector-retriever.js";

// Resolve inside each test so the tests-only RED commit reports individual failures.
const modulePath = "./multi-vector-retriever.js";
async function load() {
  const module = await import(modulePath).catch(() => undefined) as typeof import("./multi-vector-retriever.js") | undefined;
  expect(module?.createMultiVectorRetriever, "createMultiVectorRetriever must be implemented").toBeTypeOf("function");
  return module!.createMultiVectorRetriever;
}
const doc = (pageContent: string, metadata: Record<string, unknown> = {}, id?: string): Doc =>
  id === undefined ? { pageContent, metadata } : { id, pageContent, metadata };
const names = (docs: Doc[]) => docs.map((entry) => entry.pageContent);
function native() {
  const embedBatch = vi.fn(async (texts: readonly string[]) => texts.map((text) =>
    text === "near" ? [0.9, 0.1] : text === "diverse" ? [0, 1] : [1, 0]));
  return { store: new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch } }), embedBatch };
}
function documents() {
  const entries = new Map<string, Doc>();
  const store: MultiVectorDocStore = {
    mget: vi.fn(async (ids) => ids.map((id) => entries.get(id))),
    mset: vi.fn(async (pairs) => { for (const [id, value] of pairs) entries.set(id, value); }),
    mdelete: vi.fn(async (ids) => { for (const id of ids) entries.delete(id); })
  };
  return { entries, store };
}
function custom() {
  const entries = new Map<string, Doc>();
  const receivers: unknown[] = [];
  const store: VectorStore = {
    async addDocuments(docs, options) {
      receivers.push(this);
      const ids = options!.ids!;
      docs.forEach((value, index) => entries.set(ids[index]!, value));
      return ids;
    },
    async delete(ids) { receivers.push(this); ids.forEach((id) => entries.delete(id)); },
    async similaritySearch(_query, k = 4) { receivers.push(this); return [...entries.values()].slice(0, k); },
    async similaritySearchWithScore() { throw new Error("unused score search"); },
    async maxMarginalRelevanceSearch(_query, options) {
      receivers.push(this);
      return [...entries.values()].slice(0, Math.min(options.k, options.fetchK ?? 20));
    }
  };
  return { store, entries, receivers };
}

describe("createMultiVectorRetriever", () => {
  it("retrieves a full document through a summary without embedding the full document", async () => {
    const create = await load();
    const { store, embedBatch } = native();
    const retriever = create({ vectorStore: store });
    expect(await retriever.addDocuments([doc("full original", { source: "a" }, "a")])).toEqual(["a"]);
    expect(embedBatch).not.toHaveBeenCalled();
    expect(await retriever.invoke("query")).toEqual([]);
    await retriever.addVectors("a", [doc("summary")]);
    expect(await retriever.invoke("query")).toEqual([doc("full original", { source: "a" }, "a")]);
  });

  it.each([new Map(), new Date(0), new Set(), new Uint8Array(1)])("rejects non-record view metadata before writing (%s)", async (metadata) => {
    const create = await load();
    const { store, embedBatch } = native();
    const retriever = create({ vectorStore: store });
    await retriever.addDocuments([doc("full", {}, "a")]);
    await expect(retriever.addVectors("a", [doc("valid"), doc("invalid", metadata as unknown as Record<string, unknown>)])).rejects.toThrow("view metadata must be a record");
    expect(embedBatch).not.toHaveBeenCalled();
    expect(await store.similaritySearch("query")).toEqual([]);
    await retriever.addVectors("a", [doc("summary", { nested: metadata })]);
    expect(names(await retriever.invoke("query"))).toEqual(["full"]);
  });

  it.each(["similarity", "mmr"] as const)("fills k unique stored documents past many duplicate and missing views in %s mode", async (searchType) => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store, k: 3, fetchK: 2, searchType });
    await retriever.addDocuments([doc("A", {}, "a"), doc("B", {}, "b"), doc("C", {}, "c"), doc("D", {}, "d")]);
    await retriever.addVectors("missing", Array.from({ length: 35 }, () => doc("summary")));
    await retriever.addVectors("a", Array.from({ length: 50 }, () => doc("summary")));
    for (const id of ["b", "c", "d"]) await retriever.addVectors(id, [doc("summary")]);
    expect(names(await retriever.invoke("query"))).toEqual(["A", "B", "C"]);
  });

  it("deduplicates in first-hit order, defaults k to four and stops at exhaustion", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store });
    for (const id of ["b", "a", "c", "d", "e"]) {
      await retriever.addDocuments([doc(id, {}, id)]);
      await retriever.addVectors(id, [doc("summary"), doc("summary")]);
    }
    expect(names(await retriever.invoke("query"))).toEqual(["b", "a", "c", "d"]);
    await retriever.deleteDocuments(["a", "c", "d", "e"]);
    expect(names(await retriever.invoke("query"))).toEqual(["b"]);
  });

  it("delegates MMR to the captured method with a growing candidate pool", async () => {
    const create = await load();
    const { store } = custom();
    const mmr = vi.spyOn(store, "maxMarginalRelevanceSearch");
    const similarity = vi.spyOn(store, "similaritySearch");
    const retriever = create({ vectorStore: store, k: 2, fetchK: 3, searchType: "mmr" });
    await retriever.addDocuments([doc("A", {}, "a"), doc("B", {}, "b")]);
    await retriever.addVectors("a", Array.from({ length: 8 }, () => doc("summary")));
    await retriever.addVectors("b", [doc("diverse")]);
    expect(names(await retriever.invoke("query"))).toEqual(["A", "B"]);
    expect(similarity).not.toHaveBeenCalled();
    expect(mmr).toHaveBeenNthCalledWith(1, "query", { k: 3, fetchK: 3 });
    expect(mmr.mock.calls.at(-1)![1].fetchK).toBeGreaterThanOrEqual(9);
  });

  it("uses native MMR first-hit ordering rather than similarity ordering", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store, searchType: "mmr", fetchK: 3, k: 3 });
    for (const id of ["summary", "near", "diverse"]) {
      await retriever.addDocuments([doc(id, {}, id)]);
      await retriever.addVectors(id, [doc(id)]);
    }
    const expected = (await store.maxMarginalRelevanceSearch("query", { k: 3, fetchK: 3 })).map((view) => view.metadata.docId);
    expect((await retriever.invoke("query")).map((value) => value.id)).toEqual(expected);
  });

  it.each([{ k: 0 }, { fetchK: 0 }])("does not search when disabled with %j", async (options) => {
    const create = await load();
    const { store } = custom();
    const search = vi.spyOn(store, "similaritySearch");
    const retriever = create({ vectorStore: store, ...options });
    expect(await retriever.invoke("query")).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it("supports custom idKey including __proto__ without mutating view metadata", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store, idKey: "__proto__" });
    const view = doc("summary", { source: "view" }, "caller-id");
    await retriever.addDocuments([doc("full", {}, "a")]);
    const ids = await retriever.addVectors("a", [view]);
    expect(ids[0]).not.toBe("caller-id");
    expect(view).toEqual(doc("summary", { source: "view" }, "caller-id"));
    const stored = (await store.similaritySearch("query"))[0]!;
    expect(Object.hasOwn(stored.metadata, "__proto__")).toBe(true);
    expect(stored.metadata["__proto__"]).toBe("a");
    expect(names(await retriever.invoke("query"))).toEqual(["full"]);
  });

  it("tracks collision-free view ids across parents, repeated adds, replacements and repeated deletes", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store });
    await retriever.addDocuments([doc("old", {}, "a"), doc("B", {}, "b"), doc("latest", {}, "a")]);
    const first = await retriever.addVectors("a", [doc("summary", {}, "same")]);
    const second = await retriever.addVectors("a", [doc("summary", {}, "same")]);
    const third = await retriever.addVectors("b", [doc("summary", {}, "same")]);
    expect(new Set([...first, ...second, ...third]).size).toBe(3);
    await retriever.addDocuments([doc("updated", {}, "a")]);
    expect(names(await retriever.invoke("query"))).toEqual(["updated", "B"]);
    first[0] = third[0]!;
    await retriever.deleteDocuments(["a", "a", "unknown"]);
    await retriever.deleteDocuments(["a"]);
    expect((await store.similaritySearch("query", 20)).map((view) => view.id)).toEqual(third);
    await retriever.addDocuments([doc("new A", {}, "a")]);
    expect(names(await retriever.invoke("query"))).toEqual(["B"]);
    await retriever.addVectors("a", [doc("summary")]);
    expect(names(await retriever.invoke("query"))).toEqual(["B", "new A"]);
  });

  it("generates document ids, gives explicit ids precedence, and handles empty batches", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store });
    const ids = await retriever.addDocuments([doc("full"), doc("full")]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(await retriever.addDocuments([doc("chosen", {}, "ignored")], { ids: ["chosen"] })).toEqual(["chosen"]);
    await retriever.addVectors("chosen", [doc("summary")]);
    expect((await retriever.invoke("query"))[0]!.id).toBe("chosen");
    expect(await retriever.addDocuments([])).toEqual([]);
    expect(await retriever.addVectors("chosen", [])).toEqual([]);
    await retriever.deleteDocuments([]);
  });

  it("copies nested input and output metadata with the default document store", async () => {
    const create = await load();
    const { store } = native();
    const retriever = create({ vectorStore: store });
    const metadata: Record<string, unknown> = { nested: { value: 1 }, date: new Date(0), bytes: new Uint8Array([7]) };
    metadata.self = metadata;
    const input = doc("full", metadata, "a");
    const pending = retriever.addDocuments([input]);
    (metadata.nested as { value: number }).value = 2;
    await pending;
    await retriever.addVectors("a", [doc("summary")]);
    const first = (await retriever.invoke("query"))[0]!;
    expect(first.metadata.nested).toEqual({ value: 1 });
    expect(first.metadata.self).toBe(first.metadata);
    expect(first.metadata.date).toEqual(new Date(0));
    (first.metadata.bytes as Uint8Array)[0] = 9;
    (first.metadata.nested as { value: number }).value = 3;
    const second = (await retriever.invoke("query"))[0]!;
    expect(second.metadata.nested).toEqual({ value: 1 });
    expect(second.metadata.bytes).toEqual(new Uint8Array([7]));
  });

  it("copies at custom document and vector store boundaries", async () => {
    const create = await load();
    const vectors = custom();
    const docs = documents();
    const retriever = create({ vectorStore: vectors.store, docStore: docs.store });
    const input = doc("full", { nested: { value: 1 } }, "a");
    await retriever.addDocuments([input]);
    (input.metadata.nested as { value: number }).value = 2;
    expect(docs.entries.get("a")!.metadata.nested).toEqual({ value: 1 });
    const view = doc("summary", { nested: { value: 4 } });
    await retriever.addVectors("a", [view]);
    (view.metadata.nested as { value: number }).value = 5;
    expect([...vectors.entries.values()][0]!.metadata.nested).toEqual({ value: 4 });
    const result = (await retriever.invoke("query"))[0]!;
    (result.metadata.nested as { value: number }).value = 6;
    expect(docs.entries.get("a")!.metadata.nested).toEqual({ value: 1 });
    (docs.entries.get("a")!.metadata.nested as { value: number }).value = 7;
    expect(result.metadata.nested).toEqual({ value: 6 });
  });

  it("captures store methods and receivers without consulting function.call, apply or bind", async () => {
    const create = await load();
    const vectors = custom();
    const docs = documents();
    const docReceivers: unknown[] = [];
    for (const key of ["mget", "mset", "mdelete"] as const) {
      const original = docs.store[key];
      Object.defineProperty(docs.store, key, { value: function (...args: unknown[]) {
        docReceivers.push(this);
        return Reflect.apply(original, this, args);
      }, writable: true });
    }
    for (const method of [...Object.values(vectors.store), ...Object.values(docs.store)]) {
      for (const key of ["call", "apply", "bind"]) Object.defineProperty(method, key, { get() { throw new Error("poisoned function helper"); } });
    }
    const options: MultiVectorRetrieverOptions = { vectorStore: vectors.store, docStore: docs.store, k: 1 };
    const retriever = create(options);
    vectors.store.addDocuments = async () => { throw new Error("changed"); };
    vectors.store.similaritySearch = async () => { throw new Error("changed"); };
    vectors.store.delete = async () => { throw new Error("changed"); };
    docs.store.mget = async () => { throw new Error("changed"); };
    docs.store.mset = async () => { throw new Error("changed"); };
    docs.store.mdelete = async () => { throw new Error("changed"); };
    options.k = 0;
    await retriever.addDocuments([doc("full", {}, "a")]);
    await retriever.addVectors("a", [doc("summary")]);
    expect(names(await retriever.invoke("query"))).toEqual(["full"]);
    await retriever.deleteDocuments(["a"]);
    expect(vectors.receivers.length).toBeGreaterThanOrEqual(3);
    expect(vectors.receivers.every((receiver) => receiver === vectors.store)).toBe(true);
    expect(docReceivers.every((receiver) => receiver === docs.store)).toBe(true);
  });

  it("ignores inherited options and rejects inherited required fields and arbitrary store methods", async () => {
    const create = await load();
    const { store } = native();
    expect(() => create(Object.create({ vectorStore: store }) as MultiVectorRetrieverOptions)).toThrow(TypeError);
    expect(() => create({ vectorStore: Object.create(custom().store) as VectorStore })).toThrow(TypeError);
    expect(() => create({ vectorStore: store, docStore: Object.create(documents().store) as MultiVectorDocStore })).toThrow(TypeError);
    const options = Object.assign(Object.create({ k: 0, fetchK: 0, searchType: "bad", idKey: "other" }) as MultiVectorRetrieverOptions, { vectorStore: store });
    const retriever = create(options);
    await expect(retriever.addDocuments([Object.create(doc("inherited")) as Doc])).rejects.toThrow(TypeError);
    const metadata = Object.create({ ignored: "inherited" }) as Record<string, unknown>;
    await retriever.addDocuments([doc("full", metadata, "a")], Object.create({ ids: ["wrong"] }) as { ids?: string[] });
    await retriever.addVectors("a", [doc("summary")]);
    expect(await retriever.invoke("query")).toEqual([doc("full", {}, "a")]);
  });

  it("never resolves inherited parent links or inherited custom document fields", async () => {
    const create = await load();
    const vectors = custom();
    const docs = documents();
    const retriever = create({ vectorStore: vectors.store, docStore: docs.store });
    docs.entries.set("a", doc("full", {}, "a"));
    vectors.entries.set("bad", doc("summary", Object.create({ docId: "a" }) as Record<string, unknown>));
    expect(await retriever.invoke("query")).toEqual([]);
    vectors.entries.set("good", doc("summary", { docId: "a" }));
    docs.entries.set("a", Object.create(doc("inherited")) as Doc);
    await expect(retriever.invoke("query")).rejects.toThrow(TypeError);
  });

  it.each([
    ["buffer", () => new SharedArrayBuffer(8)],
    ["view", () => new Uint8Array(new SharedArrayBuffer(8))],
    ["map", () => new Map([["key", new SharedArrayBuffer(8)]])],
    ["set", () => new Set([new SharedArrayBuffer(8)])],
    ["error cause", () => new Error("shared", { cause: new SharedArrayBuffer(8) })],
    ["wasm", () => new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })]
  ] as const)("rejects shared memory in %s at input and custom output boundaries", async (_label, value) => {
    const create = await load();
    const vectors = custom();
    const docs = documents();
    const retriever = create({ vectorStore: vectors.store, docStore: docs.store });
    const unsafe = doc("unsafe", { nested: [value()] }, "a");
    await expect(retriever.addDocuments([doc("safe", {}, "safe"), unsafe])).rejects.toThrow(TypeError);
    expect(docs.entries.size).toBe(0);
    await expect(retriever.addVectors("a", [unsafe])).rejects.toThrow(TypeError);
    expect(vectors.entries.size).toBe(0);
    docs.entries.set("a", unsafe);
    vectors.entries.set("view", doc("summary", { docId: "a" }));
    await expect(retriever.invoke("query")).rejects.toThrow(TypeError);
  });

  it("evaluates metadata getters only once before checking the cloned snapshot", async () => {
    const create = await load();
    const { store } = custom();
    const retriever = create({ vectorStore: store });
    const get = vi.fn().mockReturnValueOnce(new SharedArrayBuffer(8)).mockReturnValue({});
    await expect(retriever.addDocuments([doc("full", Object.defineProperty({}, "value", { enumerable: true, get }))])).rejects.toThrow(TypeError);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid counts %s", async (value) => {
    const create = await load();
    const { store } = native();
    expect(() => create({ vectorStore: store, k: value })).toThrow(TypeError);
    expect(() => create({ vectorStore: store, fetchK: value })).toThrow(TypeError);
  });

  it("validates malformed options, documents, ids, sparse arrays and queries before writes", async () => {
    const create = await load();
    const { store, entries } = custom();
    for (const value of [null, [], {}, { vectorStore: store, idKey: "" }, { vectorStore: store, searchType: "bad" }]) {
      expect(() => create(value as MultiVectorRetrieverOptions)).toThrow(TypeError);
    }
    const docs = documents();
    const retriever = create({ vectorStore: store, docStore: docs.store });
    for (const options of [{ ids: [] }, { ids: [""] }, { ids: [1] }, { ids: new Array(1) }, null]) {
      await expect(retriever.addDocuments([doc("full")], options as { ids?: string[] })).rejects.toThrow(TypeError);
    }
    await expect(retriever.addDocuments(new Array(1) as Doc[])).rejects.toThrow(TypeError);
    await expect(retriever.addDocuments([doc("full", {}, "")])).rejects.toThrow(TypeError);
    await expect(retriever.addVectors("", [doc("summary")])).rejects.toThrow(TypeError);
    await expect(retriever.deleteDocuments(["a", 1] as string[])).rejects.toThrow(TypeError);
    await expect(retriever.invoke(1 as unknown as string)).rejects.toThrow(TypeError);
    expect(entries.size).toBe(0);
    expect(docs.entries.size).toBe(0);
  });

  it("orders concurrent writes so deletion cannot leave a late view behind", async () => {
    const create = await load();
    const { store, entries } = custom();
    const original = store.addDocuments;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    store.addDocuments = async function (docs, options) { await gate; return Reflect.apply(original, this, [docs, options]); };
    const retriever = create({ vectorStore: store });
    await retriever.addDocuments([doc("full", {}, "a")]);
    const adding = retriever.addVectors("a", [doc("summary")]);
    const deleting = retriever.deleteDocuments(["a"]);
    release();
    await Promise.all([adding, deleting]);
    expect(entries.size).toBe(0);
    expect(await retriever.invoke("query")).toEqual([]);
  });

  it("preserves tracking after failed deletes and permits retry", async () => {
    const create = await load();
    const { store, entries } = custom();
    const remove = store.delete;
    let fail = true;
    store.delete = async function (ids) {
      if (fail) throw new Error("delete failed");
      return Reflect.apply(remove, this, [ids]);
    };
    const retriever = create({ vectorStore: store });
    await retriever.addDocuments([doc("full", {}, "a")]);
    await retriever.addVectors("a", [doc("summary")]);
    await expect(retriever.deleteDocuments(["a"])).rejects.toThrow("delete failed");
    fail = false;
    await retriever.deleteDocuments(["a"]);
    expect(entries.size).toBe(0);
  });
});
