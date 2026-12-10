import { describe, expect, it, vi } from "vitest";
import type { Doc, VectorStore, VectorStoreFilter } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

// Keep the RED run at named test failures rather than an unresolved-import suite error.
const modulePath = "./vector-store.js";
const load = () => import(modulePath) as Promise<typeof import("./vector-store.js")>;
type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
const vectors: Record<string, number[]> = {
  query: [1, 0], best: [1, 0], near: [0.99, 0.1], diverse: [0, 1],
  opposite: [-1, 0], zero: [0, 0], huge: [1e308, 1e308], tiny: [1e-300, 1e-300]
};
const doc = (pageContent: string, metadata: Record<string, unknown> = {}, id?: string): Doc =>
  id === undefined ? { pageContent, metadata } : { id, pageContent, metadata };
const names = (docs: Doc[]) => docs.map((item) => item.pageContent);
function fake(): Embedder {
  return {
    dimensions: 2,
    embedBatch: vi.fn(async (texts: readonly string[]) => texts.map((text) => [...vectors[text]!]))
  };
}
async function fixture() {
  const { InMemoryVectorStore } = await load();
  const embedder = fake();
  const store: VectorStore = new InMemoryVectorStore({ embedder });
  await store.addDocuments([
    doc("near", { group: "a", rank: 2 }, "near"),
    doc("best", { group: "b", rank: 1 }, "best"),
    doc("diverse", { group: "a", rank: 3 }, "diverse"),
    doc("opposite", { group: "b", rank: 4 }, "opposite"),
    doc("zero", {}, "zero")
  ]);
  return { store, embedder };
}

describe("InMemoryVectorStore", () => {
  it("ranks by cosine, returns scores, defaults k to four and embeds by kind", async () => {
    const { store, embedder } = await fixture();
    const results = await store.similaritySearchWithScore("query");
    expect(names(results.map(([item]) => item))).toEqual(["best", "near", "diverse", "zero"]);
    expect(results[0]![1]).toBe(1);
    expect(results[1]![1]).toBeCloseTo(0.99 / Math.hypot(0.99, 0.1));
    expect(results[2]![1]).toBe(0);
    expect(await store.similaritySearchWithScore("query", 10)).toHaveLength(5);
    expect(embedder.embedBatch).toHaveBeenNthCalledWith(1, ["near", "best", "diverse", "opposite", "zero"], "document");
    expect(embedder.embedBatch).toHaveBeenLastCalledWith(["query"], "query");
  });

  it("returns empty searches without embedding for empty stores and k zero", async () => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    expect(await store.addDocuments([])).toEqual([]);
    expect(await store.similaritySearch("query")).toEqual([]);
    await store.addDocuments([doc("best")]);
    expect(await store.similaritySearch("query", 0)).toEqual([]);
    expect(await store.maxMarginalRelevanceSearch("query", { k: 0 })).toEqual([]);
    expect(embedder.embedBatch).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid k %s", async (k) => {
    const { store } = await fixture();
    await expect(store.similaritySearch("query", k)).rejects.toThrow(TypeError);
    await expect(store.maxMarginalRelevanceSearch("query", { k })).rejects.toThrow(TypeError);
  });

  it("filters by own metadata strict equality or an isolated callback", async () => {
    const { store } = await fixture();
    expect(names(await store.similaritySearch("query", 10, { group: "a" }))).toEqual(["near", "diverse"]);
    expect(await store.similaritySearch("query", 10, { rank: "1" })).toEqual([]);
    expect(names(await store.similaritySearch("query", 10, (item) => item.metadata.group === "b"))).toEqual(["best", "opposite"]);
    const mutated = await store.similaritySearch("query", 1, (item) => {
      item.pageContent = "changed";
      item.metadata.group = "changed";
      return true;
    });
    expect(names(mutated)).toEqual(["best"]);
    expect((await store.similaritySearch("query", 1))[0]!.metadata.group).toBe("b");
  });

  it("never matches inherited metadata or inherited filter keys", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    const metadata = Object.assign(Object.create({ group: "inherited" }) as Record<string, unknown>, { rank: 1 });
    await store.addDocuments([doc("best", metadata)]);
    expect(await store.similaritySearch("query", 1, { group: "inherited" })).toEqual([]);
    expect(await store.similaritySearch("query", 1, { toString: Object.prototype.toString })).toEqual([]);
    expect(await store.similaritySearch("query", 1, { absent: undefined })).toEqual([]);
    await expect(store.similaritySearch("query", 1, Object.create({ rank: 1 }) as VectorStoreFilter)).rejects.toThrow(TypeError);
    const nullFilter = Object.assign(Object.create(null) as Record<string, unknown>, { rank: 1 });
    expect(await store.similaritySearch("query", 1, nullFilter)).toHaveLength(1);
  });

  it("generates ids, prefers options.ids, and replaces ids without moving their tie position", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    const generated = await store.addDocuments([doc("best")]);
    expect(generated[0]).toMatch(/^.+_.+$/);
    expect((await store.similaritySearch("query"))[0]!.id).toBe(generated[0]);
    await store.delete(generated);
    expect(await store.addDocuments([doc("best", {}, "ignored"), doc("best", {}, "b")], { ids: ["a", "b"] })).toEqual(["a", "b"]);
    await store.addDocuments([doc("best", { version: 2 }, "a")]);
    expect((await store.similaritySearch("query")).map((item) => item.id)).toEqual(["a", "b"]);
    expect((await store.similaritySearch("query"))[0]!.metadata.version).toBe(2);
    await store.delete(["a", "missing", "a"]);
    await store.addDocuments([doc("best", {}, "a")]);
    expect((await store.similaritySearch("query")).map((item) => item.id)).toEqual(["b", "a"]);
  });

  it("uses last duplicate-id content but preserves first insertion position", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    expect(await store.addDocuments([doc("near", {}, "a"), doc("best", {}, "b"), doc("best", { last: true }, "a")])).toEqual(["a", "b", "a"]);
    const results = await store.similaritySearch("query");
    expect(results.map((item) => item.id)).toEqual(["a", "b"]);
    expect(results[0]!.metadata.last).toBe(true);
  });

  it("clones stored inputs and every returned document deeply", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    const source = doc("best", { nested: { value: 1 }, date: new Date(0) }, "a");
    await store.addDocuments([source]);
    (source.metadata.nested as { value: number }).value = 2;
    const first = (await store.similaritySearchWithScore("query"))[0]![0];
    expect(first.metadata).toEqual({ nested: { value: 1 }, date: new Date(0) });
    (first.metadata.nested as { value: number }).value = 3;
    const second = (await store.maxMarginalRelevanceSearch("query", { k: 1 }))[0]!;
    expect(second.metadata.nested).toEqual({ value: 1 });
    second.metadata.nested = null;
    expect((await store.similaritySearch("query"))[0]!.metadata.nested).toEqual({ value: 1 });
  });

  it.each([
    ["root buffer", (buffer: SharedArrayBuffer) => buffer],
    ["direct field", (buffer: SharedArrayBuffer) => ({ buffer })],
    ["nested array and object", (buffer: SharedArrayBuffer) => ({ nested: [{ buffer }] })],
    ["root typed view", (buffer: SharedArrayBuffer) => new Uint8Array(buffer)],
    ["nested typed view", (buffer: SharedArrayBuffer) => ({ nested: [new Uint8Array(buffer)] })],
    ["nested data view", (buffer: SharedArrayBuffer) => ({ nested: new DataView(buffer) })],
    ["map key", (buffer: SharedArrayBuffer) => ({ map: new Map([[buffer, "value"]]) })],
    ["map value", (buffer: SharedArrayBuffer) => ({ map: new Map([["key", { buffer }]]) })],
    ["set member", (buffer: SharedArrayBuffer) => ({ set: new Set([new DataView(buffer)]) })],
    ["error cause", (buffer: SharedArrayBuffer) => ({ error: new Error("cause", { cause: buffer }) })],
    ["cycle", (buffer: SharedArrayBuffer) => {
      const metadata: Record<string, unknown> = {};
      metadata.self = metadata;
      metadata.nested = { buffer };
      return metadata;
    }]
  ] as const)("rejects shared memory in %s atomically before embedding", async (_label, wrap) => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    const original = doc("best", { version: 1 }, "old");
    await store.addDocuments([original]);
    const metadata = wrap(new SharedArrayBuffer(8)) as unknown as Record<string, unknown>;
    await expect(store.addDocuments([
      doc("near", { version: 2 }, "old"),
      doc("diverse", {}, "new"),
      doc("best", metadata, "shared")
    ])).rejects.toThrow(TypeError);
    expect(embedder.embedBatch).toHaveBeenCalledTimes(1);
    expect(await store.similaritySearch("query", 10)).toEqual([original]);
  });

  it("rejects shared WebAssembly.Memory atomically without embedding or storing documents", async () => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    await expect(store.addDocuments([
      doc("near", {}, "ordinary"),
      doc("best", { memory }, "shared")
    ])).rejects.toThrow(new TypeError("document.metadata must not contain shared backing memory"));
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    expect(await store.similaritySearch("query")).toEqual([]);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("preserves structuredClone rejection for non-shared WebAssembly.Memory and isolates its ordinary buffer", async () => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    expect(() => structuredClone(memory)).toThrow(expect.objectContaining({ name: "DataCloneError" }));
    await expect(store.addDocuments([doc("best", { memory })])).rejects.toMatchObject({ name: "DataCloneError" });
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    expect(await store.similaritySearch("query")).toEqual([]);

    const view = new Uint8Array(memory.buffer);
    view[0] = 7;
    await store.addDocuments([doc("best", { buffer: memory.buffer })]);
    view[0] = 8;
    const first = (await store.similaritySearch("query"))[0]!;
    expect(new Uint8Array(first.metadata.buffer as ArrayBuffer)[0]).toBe(7);
    new Uint8Array(first.metadata.buffer as ArrayBuffer)[0] = 9;
    expect(new Uint8Array((await store.similaritySearch("query"))[0]!.metadata.buffer as ArrayBuffer)[0]).toBe(7);
  });

  it("validates the cloned snapshot without rereading metadata accessors", async () => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    const shared = new SharedArrayBuffer(8);
    const unsafe = vi.fn().mockReturnValueOnce(shared).mockReturnValue({});
    const metadata = Object.defineProperty({}, "value", { enumerable: true, get: unsafe });
    await expect(store.addDocuments([doc("best", metadata)])).rejects.toThrow(TypeError);
    expect(unsafe).toHaveBeenCalledTimes(1);
    expect(embedder.embedBatch).not.toHaveBeenCalled();

    const safe = vi.fn().mockReturnValueOnce(new ArrayBuffer(8)).mockReturnValue(shared);
    await store.addDocuments([doc("best", Object.defineProperty({}, "value", { enumerable: true, get: safe }))]);
    expect(safe).toHaveBeenCalledTimes(1);
    expect((await store.similaritySearch("query"))[0]!.metadata.value).toBeInstanceOf(ArrayBuffer);
  });

  it("isolates ordinary ArrayBuffer storage, search outputs and filter callbacks", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    const buffer = new ArrayBuffer(8);
    const view = new Uint8Array(buffer);
    view[0] = 7;
    await store.addDocuments([doc("best", { buffer, view, data: new DataView(buffer) })]);
    view[0] = 8;
    const first = (await store.similaritySearchWithScore("query"))[0]![0];
    expect(new Uint8Array(first.metadata.buffer as ArrayBuffer)[0]).toBe(7);
    expect((first.metadata.view as Uint8Array).buffer).toBe(first.metadata.buffer);
    (first.metadata.data as DataView).setUint8(0, 9);
    const second = (await store.maxMarginalRelevanceSearch("query", { k: 1, filter: (item) => {
      (item.metadata.view as Uint8Array)[0] = 10;
      return true;
    } }))[0]!;
    expect((second.metadata.view as Uint8Array)[0]).toBe(7);
    new Uint8Array(second.metadata.buffer as ArrayBuffer)[0] = 11;
    expect(((await store.similaritySearch("query"))[0]!.metadata.view as Uint8Array)[0]).toBe(7);
  });

  it("accepts and detaches ordinary cyclic metadata through objects, arrays, maps and sets", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    const metadata: Record<string, unknown> = { value: 1 };
    metadata.self = metadata;
    metadata.array = [metadata];
    metadata.map = new Map([[metadata, metadata]]);
    metadata.set = new Set([metadata]);
    await store.addDocuments([doc("best", metadata)]);
    metadata.value = 2;
    const result = (await store.similaritySearch("query"))[0]!.metadata;
    expect(result).not.toBe(metadata);
    expect(result.value).toBe(1);
    expect(result.self).toBe(result);
    expect((result.array as unknown[])[0]).toBe(result);
    expect((result.map as Map<unknown, unknown>).get(result)).toBe(result);
    expect((result.set as Set<unknown>).has(result)).toBe(true);
    result.value = 3;
    expect((await store.similaritySearch("query"))[0]!.metadata.value).toBe(1);
  });

  it("snapshots documents and ids before awaiting embeddings", async () => {
    const { InMemoryVectorStore } = await load();
    let release!: (vectors: number[][]) => void;
    const store = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: vi.fn()
      .mockImplementationOnce(() => new Promise<number[][]>((resolve) => { release = resolve; }))
      .mockResolvedValue([[1, 0]]) } });
    const input = doc("best", { group: "original" });
    const ids = ["original"];
    const pending = store.addDocuments([input], { ids });
    input.pageContent = "opposite";
    input.metadata.group = "changed";
    ids[0] = "changed";
    release([[1, 0]]);
    expect(await pending).toEqual(["original"]);
    expect(await store.similaritySearch("query")).toEqual([doc("best", { group: "original" }, "original")]);
  });

  it("snapshots filters and candidate entries before awaiting a query", async () => {
    const { InMemoryVectorStore } = await load();
    let release!: (vectors: number[][]) => void;
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments([doc("best", { group: "a" }, "a")]);
    vi.mocked(embedder.embedBatch).mockImplementationOnce(() => new Promise<number[][]>((resolve) => { release = resolve; }));
    const filter = { group: "a" };
    const pending = store.similaritySearch("query", 1, filter);
    filter.group = "b";
    await store.delete(["a"]);
    release([[1, 0]]);
    expect(names(await pending)).toEqual(["best"]);
  });

  it("selects diversity with MMR and uses query relevance for its first choice even at lambda zero", async () => {
    const { store } = await fixture();
    const filter = (item: Doc) => ["best", "near", "diverse"].includes(item.pageContent);
    expect(names(await store.similaritySearch("query", 2, filter))).toEqual(["best", "near"]);
    expect(names(await store.maxMarginalRelevanceSearch("query", { k: 2, lambda: 0.2, filter }))).toEqual(["best", "diverse"]);
    expect(names(await store.maxMarginalRelevanceSearch("query", { k: 2, lambda: 0, filter }))).toEqual(["best", "diverse"]);
    expect(names(await store.maxMarginalRelevanceSearch("query", { k: 2, lambda: 1, filter }))).toEqual(["best", "near"]);
    expect(names(await store.maxMarginalRelevanceSearch("query", { k: 3, fetchK: 1, filter }))).toEqual(["best"]);
    expect(await store.maxMarginalRelevanceSearch("query", { k: 3, fetchK: 0 })).toEqual([]);
  });

  it("defaults MMR to fetchK twenty and lambda one half with deterministic ties", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    await store.addDocuments(Array.from({ length: 25 }, (_, index) => doc("best", {}, String(index))));
    const result = await store.maxMarginalRelevanceSearch("query", { k: 25 });
    expect(result.map((item) => item.id)).toEqual(Array.from({ length: 20 }, (_, index) => String(index)));
    const options = { k: 4, fetchK: 20, lambda: 0.5 };
    expect(await store.maxMarginalRelevanceSearch("query", { k: 4 })).toEqual(await store.maxMarginalRelevanceSearch("query", options));
  });

  it("rejects malformed MMR options and filters", async () => {
    const { store } = await fixture();
    for (const options of [null, [], {}, { k: 1, lambda: -0.1 }, { k: 1, lambda: 1.1 }, { k: 1, lambda: NaN }, { k: 1, fetchK: -1 }, { k: 1, fetchK: 1.2 }]) {
      await expect(store.maxMarginalRelevanceSearch("query", options as { k: number })).rejects.toThrow(TypeError);
    }
    for (const filter of [null, [], "bad", new Date()]) {
      await expect(store.similaritySearch("query", 1, filter as VectorStoreFilter)).rejects.toThrow(TypeError);
    }
  });

  it("rejects wrong document dimensions, nonfinite coordinates and wrong batch counts atomically", async () => {
    const { InMemoryVectorStore } = await load();
    const embedder = fake();
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments([doc("best", {}, "old")]);
    for (const batch of [[[1, 0]], [[1, 0], [1]], [[1, 0], [NaN, 0]], [[1, 0], [Infinity, 0]]]) {
      vi.mocked(embedder.embedBatch).mockResolvedValueOnce(batch);
      await expect(store.addDocuments([doc("near", {}, "old"), doc("diverse", {}, "new")])).rejects.toThrow(TypeError);
      expect(await store.similaritySearch("query", 10)).toEqual([doc("best", {}, "old")]);
    }
  });

  it("rejects wrong query dimensions, counts and nonfinite coordinates", async () => {
    const { store, embedder } = await fixture();
    for (const batch of [[], [[1]], [[1, 0], [1, 0]], [[NaN, 0]]]) {
      vi.mocked(embedder.embedBatch).mockResolvedValueOnce(batch);
      await expect(store.similaritySearch("query")).rejects.toThrow(TypeError);
      vi.mocked(embedder.embedBatch).mockResolvedValueOnce(batch);
      await expect(store.maxMarginalRelevanceSearch("query", { k: 1 })).rejects.toThrow(TypeError);
    }
  });

  it("keeps zero and extreme finite vectors numerically defined", async () => {
    const { InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    await store.addDocuments([doc("zero"), doc("huge"), doc("tiny")]);
    expect((await store.similaritySearchWithScore("zero")).map(([, score]) => score)).toEqual([0, 0, 0]);
    const scores = await store.similaritySearchWithScore("huge");
    expect(scores[0]![1]).toBeCloseTo(1);
    expect(scores[1]![1]).toBeCloseTo(1);
    expect(scores[2]![1]).toBe(0);
  });

  it("rejects malformed inputs, ids and constructor dimensions before mutating", async () => {
    const { InMemoryVectorStore } = await load();
    for (const dimensions of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => new InMemoryVectorStore({ embedder: { ...fake(), dimensions } })).toThrow(TypeError);
    }
    const store = new InMemoryVectorStore({ embedder: fake() });
    for (const options of [null, [], { ids: [] }, { ids: [1] }, { ids: [""] }]) {
      await expect(store.addDocuments([doc("best")], options as { ids?: string[] })).rejects.toThrow(TypeError);
    }
    for (const input of [null, {}, { pageContent: 1, metadata: {} }, { pageContent: "best", metadata: null }, Object.create(doc("best"))]) {
      await expect(store.addDocuments([input as Doc])).rejects.toThrow(TypeError);
    }
    await store.addDocuments([doc("best", {}, "a")]);
    await expect(store.delete(["a", 1] as string[])).rejects.toThrow(TypeError);
    expect(await store.similaritySearch("query")).toHaveLength(1);
    await expect(store.similaritySearch(1 as unknown as string)).rejects.toThrow(TypeError);
  });

  it("does not consume inherited option fields or embedder members", async () => {
    const { InMemoryVectorStore, asRetriever } = await load();
    expect(() => new InMemoryVectorStore(Object.create({ embedder: fake() }) as { embedder: Embedder })).toThrow(TypeError);
    expect(() => new InMemoryVectorStore({ embedder: Object.create(fake()) as Embedder })).toThrow(TypeError);
    const store = new InMemoryVectorStore({ embedder: fake() });
    const options = Object.create({ ids: ["inherited"] }) as { ids?: string[] };
    expect(await store.addDocuments([doc("best", {}, "own")], options)).toEqual(["own"]);
    const inherited = Object.create({ k: 0, filter: () => false, searchType: "mmr" }) as { k?: number };
    expect(await asRetriever(store, inherited).invoke("query")).toHaveLength(1);
    await expect(store.maxMarginalRelevanceSearch("query", Object.create({ k: 1 }) as { k: number })).rejects.toThrow(TypeError);
  });
});

describe("asRetriever", () => {
  it("supports similarity and MMR modes", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    expect(names(await asRetriever(store).invoke("query"))).toEqual(["best", "near", "diverse", "zero"]);
    expect(names(await asRetriever(store, { k: 2, filter: { group: "a" } }).invoke("query"))).toEqual(["near", "diverse"]);
    expect(await asRetriever(store, { k: 3, searchType: "mmr" }).invoke("query")).toEqual(await store.maxMarginalRelevanceSearch("query", { k: 3 }));
  });

  it("snapshots mutable options and filters and isolates filter callback mutation", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const options: { k: number; filter: { group: string }; searchType: "similarity" | "mmr" } = { k: 1, filter: { group: "a" }, searchType: "similarity" };
    const retriever = asRetriever(store, options);
    options.k = 0;
    options.filter.group = "b";
    options.searchType = "mmr";
    expect(names(await retriever.invoke("query"))).toEqual(["near"]);
    const mutating = asRetriever(store, { k: 1, filter: (item) => { item.metadata.group = "mutated"; return true; } });
    expect((await mutating.invoke("query"))[0]!.metadata.group).toBe("b");
    expect((await store.similaritySearch("query", 1))[0]!.metadata.group).toBe("b");
  });

  it("similarity_score_threshold returns only hits at or above the threshold, in score order, capped at k", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const scored = await store.similaritySearchWithScore("query", 10);
    const expected = scored.filter(([, score]) => score >= 0.8).map(([item]) => item.pageContent);
    expect(expected).toEqual(["best", "near"]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8, k: 4 }).invoke("query"))).toEqual(expected);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8, k: 1 }).invoke("query"))).toEqual(["best"]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 1 }).invoke("query"))).toEqual(["best"]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: -1 }).invoke("query"))).toEqual(["best", "near", "diverse", "zero"]);
    expect(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 1.5 }).invoke("query")).toEqual([]);
    expect(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8, k: 0 }).invoke("query")).toEqual([]);
  });

  it("similarity_score_threshold returns an empty list, without throwing, when no hit qualifies", async () => {
    const { asRetriever, InMemoryVectorStore } = await load();
    const store = new InMemoryVectorStore({ embedder: fake() });
    await store.addDocuments([doc("diverse"), doc("opposite")]);
    const retriever = asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8 });
    await expect(retriever.invoke("query")).resolves.toEqual([]);
    const empty = new InMemoryVectorStore({ embedder: fake() });
    await expect(asRetriever(empty, { searchType: "similarity_score_threshold", scoreThreshold: 0.8 }).invoke("query")).resolves.toEqual([]);
  });

  it("similarity_score_threshold requires a finite scoreThreshold and names the option", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const bad: unknown[] = [undefined, "0.8", null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}];
    for (const scoreThreshold of bad) {
      const options = { searchType: "similarity_score_threshold", scoreThreshold } as never;
      expect(() => asRetriever(store, options)).toThrow(TypeError);
      expect(() => asRetriever(store, options)).toThrow(/scoreThreshold/);
    }
    expect(() => asRetriever(store, { searchType: "similarity_score_threshold" })).toThrow(/scoreThreshold/);
    const inherited = Object.create({ scoreThreshold: 0.8 }) as { searchType: "similarity_score_threshold" };
    inherited.searchType = "similarity_score_threshold";
    expect(() => asRetriever(store, inherited)).toThrow(/scoreThreshold/);
  });

  it("scoreThreshold snapshots at creation and is rejected outside threshold mode", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const options = { searchType: "similarity_score_threshold" as const, scoreThreshold: 0.8 };
    const retriever = asRetriever(store, options);
    options.scoreThreshold = 2;
    expect(names(await retriever.invoke("query"))).toEqual(["best", "near"]);
    expect(() => asRetriever(store, { scoreThreshold: 0.8 })).toThrow(/scoreThreshold/);
    expect(() => asRetriever(store, { searchType: "mmr", scoreThreshold: 0.8 })).toThrow(/scoreThreshold/);
  });

  it("mmr forwards fetchK and lambda to maxMarginalRelevanceSearch", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const spy = vi.spyOn(store, "maxMarginalRelevanceSearch");
    const diverse = await asRetriever(store, { searchType: "mmr", k: 2, fetchK: 20, lambda: 0.2 }).invoke("query");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith("query", expect.objectContaining({ k: 2, fetchK: 20, lambda: 0.2 }));
    const relevant = await asRetriever(store, { searchType: "mmr", k: 2, fetchK: 20, lambda: 1 }).invoke("query");
    expect(spy).toHaveBeenLastCalledWith("query", expect.objectContaining({ k: 2, fetchK: 20, lambda: 1 }));
    expect(names(relevant)).toEqual(["best", "near"]);
    expect(names(diverse)).toEqual(["best", "opposite"]);
    const narrow = await asRetriever(store, { searchType: "mmr", k: 3, fetchK: 1 }).invoke("query");
    expect(names(narrow)).toEqual(["best"]);
    expect(spy).toHaveBeenLastCalledWith("query", expect.objectContaining({ k: 3, fetchK: 1 }));
  });

  it("mmr omits fetchK and lambda from the store call when they are not set", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const spy = vi.spyOn(store, "maxMarginalRelevanceSearch");
    await asRetriever(store, { searchType: "mmr", k: 2 }).invoke("query");
    const forwarded = spy.mock.calls[0]![1] as unknown as Record<string, unknown>;
    expect(Object.hasOwn(forwarded, "fetchK")).toBe(false);
    expect(Object.hasOwn(forwarded, "lambda")).toBe(false);
  });

  it("validates fetchK and lambda at creation and rejects them outside mmr mode", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    for (const fetchK of [-1, 1.5, Number.NaN, "20"]) {
      expect(() => asRetriever(store, { searchType: "mmr", fetchK } as never)).toThrow(/fetchK/);
    }
    for (const lambda of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      expect(() => asRetriever(store, { searchType: "mmr", lambda } as never)).toThrow(/lambda/);
    }
    expect(() => asRetriever(store, { fetchK: 20 })).toThrow(/fetchK/);
    expect(() => asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.5, lambda: 0.5 })).toThrow(/lambda/);
    expect(() => asRetriever(store, { searchType: "similarity", lambda: 0.5 })).toThrow(/lambda/);
  });

  it("applies filter in similarity, mmr and similarity_score_threshold modes", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const filter = { group: "a" };
    expect(names(await asRetriever(store, { k: 4, filter }).invoke("query"))).toEqual(["near", "diverse"]);
    expect(names(await asRetriever(store, { searchType: "mmr", k: 4, lambda: 1, filter }).invoke("query"))).toEqual(["near", "diverse"]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: -1, k: 4, filter }).invoke("query"))).toEqual(["near", "diverse"]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.999, k: 4, filter }).invoke("query"))).toEqual([]);
    expect(names(await asRetriever(store, { searchType: "similarity_score_threshold", scoreThreshold: 0.8, k: 4, filter: (item) => item.metadata.group === "a" }).invoke("query"))).toEqual(["near"]);
  });

  it("names all three valid search types when searchType is unknown", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    for (const searchType of ["unknown", "similarityScoreThreshold", "SIMILARITY", 1, null]) {
      expect(() => asRetriever(store, { searchType } as never)).toThrow(TypeError);
      expect(() => asRetriever(store, { searchType } as never)).toThrow(/similarity.*mmr.*similarity_score_threshold/);
    }
  });

  it("rejects Python-style option aliases instead of ignoring them", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ search_type: "mmr" }, /search_type.*searchType/],
      [{ searchType: "similarity_score_threshold", score_threshold: 0.8 }, /score_threshold.*scoreThreshold/],
      [{ searchType: "mmr", fetch_k: 20 }, /fetch_k.*fetchK/],
      [{ searchType: "mmr", lambda_mult: 0.2 }, /lambda_mult.*lambda/]
    ];
    for (const [options, message] of cases) {
      expect(() => asRetriever(store, options as never)).toThrow(TypeError);
      expect(() => asRetriever(store, options as never)).toThrow(message);
    }
  });

  it("rejects malformed retriever options at creation", async () => {
    const { asRetriever } = await load();
    const { store } = await fixture();
    for (const options of [null, [], { k: -1 }, { searchType: "unknown" }, { filter: [] }]) {
      expect(() => asRetriever(store, options as { k?: number })).toThrow(TypeError);
    }
  });
});
