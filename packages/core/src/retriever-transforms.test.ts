import { describe, expect, it, vi } from "vitest";
import { InMemoryVectorStore } from "./vector-store.js";
import type { Doc, VectorStore } from "./vector-store.js";

// Resolve inside each test so the RED commit reports individual contract failures.
const modulePath = "./retriever-transforms.js";
const load = () => import(modulePath) as Promise<typeof import("./retriever-transforms.js")>;
const HOUR = 3_600_000;
const doc = (id: string, pageContent = "best", metadata: Record<string, unknown> = {}): Doc => ({ id, pageContent, metadata });
const ids = (docs: Doc[]) => docs.map((item) => item.id);
function fixture() {
  const vectors: Record<string, number[]> = { query: [1, 0], best: [1, 0], near: [0.99, 0.1], zero: [0, 1], opposite: [-1, 0] };
  const embedder = { dimensions: 2, embedBatch: vi.fn(async (texts: readonly string[]) => texts.map((text) => [...vectors[text]!])) };
  const vectorStore = new InMemoryVectorStore({ embedder });
  let time = 0;
  const now = vi.fn(() => time);
  return { vectorStore, embedder, now, setTime: (value: number) => { time = value; } };
}

describe("createTimeWeightedRetriever", () => {
  it("lets recency outweigh a small semantic gap with the default decay", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 1 });
    await retriever.addDocuments([doc("old")]);
    f.setTime(2 * HOUR);
    await retriever.addDocuments([doc("recent", "near")]);
    expect(ids(await retriever.invoke("query"))).toEqual(["recent"]);
  });

  it.each([0, 1])("uses decayRate %s extremes including zero elapsed time", async (decayRate) => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 1, decayRate });
    await retriever.addDocuments([doc("old")]);
    f.setTime(HOUR);
    await retriever.addDocuments([doc("recent", "near")]);
    expect(ids(await retriever.invoke("query"))).toEqual([decayRate === 0 ? "old" : "recent"]);
  });

  it("unions semantic results with recent memory, assigning memory-only similarity zero", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 2, fetchK: 1, decayRate: 1 });
    await retriever.addDocuments([doc("semantic")]);
    f.setTime(HOUR);
    await retriever.addDocuments([doc("recent-a", "opposite"), doc("recent-b", "opposite")]);
    // All combined scores are one: recent pool order wins ties, semantic candidate is third.
    expect(ids(await retriever.invoke("query"))).toEqual(["recent-a", "recent-b"]);
  });

  it("refreshes only selected lastAccessedAt via same-id upserts and retains createdAt", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const add = vi.spyOn(f.vectorStore, "addDocuments");
    const retriever = createTimeWeightedRetriever({ ...f, k: 1 });
    await retriever.addDocuments([doc("best"), doc("other", "zero")]);
    f.setTime(HOUR);
    const result = await retriever.invoke("query");
    expect(result[0]!.metadata).toEqual({ createdAt: 0, lastAccessedAt: HOUR });
    expect(add).toHaveBeenLastCalledWith(result, { ids: ["best"] });
    const stored = await f.vectorStore.similaritySearch("query", 10);
    expect(ids(stored)).toEqual(["best", "other"]);
    expect(stored[1]!.metadata.lastAccessedAt).toBe(0);
    f.setTime(2 * HOUR);
    expect((await retriever.invoke("query"))[0]!.metadata).toEqual({ createdAt: 0, lastAccessedAt: 2 * HOUR });
  });

  it("uses currentTime including zero and preserves explicit finite timestamps", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    f.setTime(9 * HOUR);
    const retriever = createTimeWeightedRetriever(f);
    await retriever.addDocuments([doc("a"), doc("b", "best", { createdAt: -HOUR, lastAccessedAt: HOUR })], { currentTime: 0 });
    const stored = await f.vectorStore.similaritySearch("query");
    expect(stored.map((item) => item.metadata)).toEqual([
      { createdAt: 0, lastAccessedAt: 0 }, { createdAt: -HOUR, lastAccessedAt: HOUR }
    ]);
    expect(f.now).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves nonenumerable own timestamps and scores for external=%s", async (external) => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    f.setTime(HOUR);
    const createdAt = vi.fn(() => -HOUR);
    const lastAccessedAt = vi.fn(() => 0);
    const importance = vi.fn(() => 10);
    const visible = vi.fn(() => 1);
    const metadata: Record<string, unknown> = {};
    Object.defineProperties(metadata, {
      createdAt: { get: createdAt }, lastAccessedAt: { get: lastAccessedAt },
      importance: { get: importance }, visible: { get: visible, enumerable: true }
    });
    const boosted = doc("boosted", "best", metadata);
    const retriever = createTimeWeightedRetriever({ ...f, k: 2, otherScoreKeys: ["importance", "importance"] });
    if (external) {
      vi.spyOn(f.vectorStore, "similaritySearchWithScore").mockResolvedValue([[doc("ordinary"), 1], [boosted, 1]]);
    } else {
      await retriever.addDocuments([doc("ordinary"), boosted]);
      const stored = await f.vectorStore.similaritySearch("query");
      expect(stored[1]!.metadata).toMatchObject({ createdAt: -HOUR, lastAccessedAt: 0, importance: 10 });
    }
    const result = await retriever.invoke("query");
    expect(ids(result)).toEqual(["boosted", "ordinary"]);
    expect(result[0]!.metadata).toMatchObject({ createdAt: -HOUR, lastAccessedAt: HOUR, importance: 10 });
    for (const getter of [createdAt, lastAccessedAt, importance, visible]) expect(getter).toHaveBeenCalledTimes(1);
  });

  it("clamps future access times to age zero", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 1, decayRate: 1 });
    await retriever.addDocuments([doc("future", "near", { lastAccessedAt: HOUR }), doc("present")]);
    expect(ids(await retriever.invoke("query"))).toEqual(["present"]);
  });

  it("defaults to k four and fetchK twenty and captures mutable options", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const search = vi.spyOn(f.vectorStore, "similaritySearchWithScore");
    const options = { ...f, otherScoreKeys: ["importance"] };
    const retriever = createTimeWeightedRetriever(options);
    options.otherScoreKeys.push("changed");
    await retriever.addDocuments(Array.from({ length: 6 }, (_, index) => doc(String(index), "best", { changed: index * 100 })));
    expect(ids(await retriever.invoke("query"))).toEqual(["2", "3", "4", "5"]);
    expect(search).toHaveBeenCalledWith("query", 20);
  });

  it("adds finite own metadata scores and ignores missing, inherited and nonnumeric scores", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 4, otherScoreKeys: ["importance", "invalid", "inherited"] });
    const metadata = Object.assign(Object.create({ inherited: 1000 }) as Record<string, unknown>, { importance: -2, invalid: Infinity });
    await retriever.addDocuments([
      doc("low", "best", metadata), doc("boost", "zero", { importance: 2, invalid: "100" }),
      doc("ordinary", "best", { invalid: NaN }), doc("missing", "best")
    ]);
    expect(ids(await retriever.invoke("query"))).toEqual(["boost", "ordinary", "missing", "low"]);
  });

  it("k zero returns empty without search, clock or writeback", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 0 });
    await retriever.addDocuments([doc("a")]);
    f.now.mockClear();
    f.embedder.embedBatch.mockClear();
    const search = vi.spyOn(f.vectorStore, "similaritySearchWithScore");
    expect(await retriever.invoke("query")).toEqual([]);
    expect(search).not.toHaveBeenCalled();
    expect(f.now).not.toHaveBeenCalled();
    expect(f.embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("fetchK zero uses only the last k distinct inserted ids without semantic search", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const search = vi.spyOn(f.vectorStore, "similaritySearchWithScore");
    const retriever = createTimeWeightedRetriever({ ...f, k: 2, fetchK: 0 });
    await retriever.addDocuments([doc("a"), doc("b"), doc("c")]);
    await retriever.addDocuments([doc("a", "near"), doc("c", "zero")]);
    expect(ids(await retriever.invoke("query"))).toEqual(["b", "c"]);
    expect(search).not.toHaveBeenCalled();
  });

  it("allows k above fetchK and returns at most the available union", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, k: 10, fetchK: 1 });
    expect(await retriever.invoke("query")).toEqual([]);
    await retriever.addDocuments([doc("a"), doc("b")]);
    expect(ids(await retriever.invoke("query"))).toEqual(["a", "b"]);
  });

  it.each([-0.1, 1.1, NaN, Infinity, -Infinity, "0.1", null])("rejects invalid decayRate %s with RangeError", async (decayRate) => {
    const { createTimeWeightedRetriever } = await load();
    expect(() => createTimeWeightedRetriever({ ...fixture(), decayRate: decayRate as number })).toThrow(RangeError);
  });

  it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null])("rejects invalid k and fetchK %s", async (value) => {
    const { createTimeWeightedRetriever } = await load();
    for (const field of ["k", "fetchK"]) {
      expect(() => createTimeWeightedRetriever({ ...fixture(), [field]: value })).toThrow(TypeError);
    }
  });

  it.each([NaN, Infinity, -Infinity, "0", null])("rejects invalid clocks and explicit timestamps %s before writes", async (value) => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever(f);
    await expect(retriever.addDocuments([doc("a")], { currentTime: value as number })).rejects.toThrow(TypeError);
    for (const field of ["createdAt", "lastAccessedAt"]) {
      await expect(retriever.addDocuments([doc("a", "best", { [field]: value })])).rejects.toThrow(TypeError);
    }
    const badClock = createTimeWeightedRetriever({ ...f, now: () => value as number });
    await expect(badClock.addDocuments([doc("a")])).rejects.toThrow(TypeError);
    await expect(badClock.invoke("query")).rejects.toThrow(TypeError);
    expect(f.embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("ignores inherited options and timestamps without breaking class provider methods", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const options = Object.assign(Object.create({ k: 0, fetchK: 0, decayRate: -1, now: () => NaN, otherScoreKeys: ["boost"] }) as { vectorStore: VectorStore; now: () => number }, { vectorStore: f.vectorStore, now: f.now });
    const retriever = createTimeWeightedRetriever(options);
    const metadata = Object.create({ createdAt: -1, lastAccessedAt: Infinity, boost: 100 }) as Record<string, unknown>;
    await retriever.addDocuments([doc("own", "best", metadata)], Object.create({ currentTime: Infinity }) as { currentTime?: number });
    expect((await retriever.invoke("query"))[0]!.metadata).toEqual({ createdAt: 0, lastAccessedAt: 0 });
    expect(() => createTimeWeightedRetriever(Object.create({ vectorStore: f.vectorStore }) as { vectorStore: VectorStore })).toThrow(TypeError);
  });

  it("requires own document fields and rejects sparse document and score-key arrays", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever(f);
    await expect(retriever.addDocuments([Object.create(doc("bad")) as Doc])).rejects.toThrow(TypeError);
    await expect(retriever.addDocuments(new Array<Doc>(1))).rejects.toThrow(TypeError);
    expect(() => createTimeWeightedRetriever({ ...f, otherScoreKeys: new Array<string>(1) })).toThrow(TypeError);
    expect(() => createTimeWeightedRetriever({ ...f, otherScoreKeys: [1] as unknown as string[] })).toThrow(TypeError);
    expect(() => createTimeWeightedRetriever({ ...f, now: 1 as unknown as () => number })).toThrow(TypeError);
  });

  it("generates ids, deduplicates upserts and isolates inputs and outputs deeply", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, fetchK: 0 });
    const source: Doc = { pageContent: "best", metadata: { nested: { value: 1 }, date: new Date(0) } };
    const generated = await retriever.addDocuments([source]);
    expect(generated).toEqual([expect.any(String)]);
    expect(source).not.toHaveProperty("id");
    expect(source.metadata).not.toHaveProperty("createdAt");
    (source.metadata.nested as { value: number }).value = 2;
    const first = await retriever.invoke("query");
    expect(first[0]!.id).toBe(generated[0]);
    expect(first[0]!.metadata.nested).toEqual({ value: 1 });
    (first[0]!.metadata.nested as { value: number }).value = 3;
    expect((await retriever.invoke("query"))[0]!.metadata.nested).toEqual({ value: 1 });
    expect(await retriever.addDocuments([doc("duplicate", "near"), doc("duplicate", "zero")])).toEqual(["duplicate", "duplicate"]);
    const results = await retriever.invoke("query");
    expect(ids(results)).toEqual([generated[0], "duplicate"]);
    expect(results[1]!.pageContent).toBe("zero");
  });

  it("snapshots add inputs before awaiting the provider", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    let release!: (value: number[][]) => void;
    f.embedder.embedBatch.mockImplementationOnce(() => new Promise<number[][]>((resolve) => { release = resolve; }));
    const retriever = createTimeWeightedRetriever({ ...f, fetchK: 0 });
    const source = doc("a", "best", { nested: { value: 1 } });
    const pending = retriever.addDocuments([source]);
    source.id = "changed";
    (source.metadata.nested as { value: number }).value = 2;
    release([[1, 0]]);
    expect(await pending).toEqual(["a"]);
    const result = await retriever.invoke("query");
    expect(result[0]!.id).toBe("a");
    expect(result[0]!.metadata.nested).toEqual({ value: 1 });
  });

  it("does not remember failed additions or commit access times after failed writeback", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever({ ...f, fetchK: 0 });
    const add = vi.spyOn(f.vectorStore, "addDocuments");
    add.mockRejectedValueOnce(new Error("add failed"));
    await expect(retriever.addDocuments([doc("failed")])).rejects.toThrow("add failed");
    expect(await retriever.invoke("query")).toEqual([]);
    await retriever.addDocuments([doc("ok")]);
    f.setTime(HOUR);
    add.mockRejectedValueOnce(new Error("writeback failed"));
    await expect(retriever.invoke("query")).rejects.toThrow("writeback failed");
    expect((await f.vectorStore.similaritySearch("query"))[0]!.metadata.lastAccessedAt).toBe(0);
    expect(ids(await retriever.invoke("query"))).toEqual(["ok"]);
  });

  it("accepts semantic-only documents and initializes missing timestamps on writeback", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    await f.vectorStore.addDocuments([doc("external")]);
    f.setTime(HOUR);
    const retriever = createTimeWeightedRetriever(f);
    const result = await retriever.invoke("query");
    expect(result[0]!.metadata).toEqual({ createdAt: HOUR, lastAccessedAt: HOUR });
    expect(ids(await f.vectorStore.similaritySearch("query"))).toEqual(["external"]);
  });

  it("rejects shared backing memory to preserve copy isolation", async () => {
    const { createTimeWeightedRetriever } = await load();
    const f = fixture();
    const retriever = createTimeWeightedRetriever(f);
    await expect(retriever.addDocuments([doc("shared", "best", { nested: new Map([["view", new Uint8Array(new SharedArrayBuffer(8))]]) })])).rejects.toThrow(TypeError);
    expect(f.embedder.embedBatch).not.toHaveBeenCalled();
  });
});

describe("longContextReorder", () => {
  it.each([
    [1, [1]], [2, [2, 1]], [3, [1, 3, 2]], [4, [2, 4, 3, 1]],
    [5, [1, 3, 5, 4, 2]], [6, [2, 4, 6, 5, 3, 1]]
  ] as const)("matches reverse/alternating placement for %s documents", async (size, expected) => {
    const { longContextReorder } = await load();
    const input = Array.from({ length: size }, (_, index) => doc(String(index + 1)));
    expect(ids(longContextReorder(input))).toEqual(expected.map(String));
    expect(ids(input)).toEqual(Array.from({ length: size }, (_, index) => String(index + 1)));
  });

  it("returns empty and deep independent copies including cyclic metadata", async () => {
    const { longContextReorder } = await load();
    expect(longContextReorder([])).toEqual([]);
    const metadata: Record<string, unknown> = { nested: { value: 1 }, date: new Date(0) };
    metadata.self = metadata;
    const input = [doc("a", "best", metadata)];
    const result = longContextReorder(input);
    expect(result).not.toBe(input);
    expect(result[0]).not.toBe(input[0]);
    expect(result[0]!.metadata.self).toBe(result[0]!.metadata);
    (result[0]!.metadata.nested as { value: number }).value = 2;
    expect(metadata.nested).toEqual({ value: 1 });
    (metadata.date as Date).setTime(99);
    expect(result[0]!.metadata.date).toEqual(new Date(0));
  });

  it("reads own document fields only, ignores inherited ids and rejects sparse arrays", async () => {
    const { longContextReorder } = await load();
    expect(() => longContextReorder([Object.create(doc("bad")) as Doc])).toThrow(TypeError);
    const input = Object.assign(Object.create({ id: "inherited" }) as Doc, { pageContent: "best", metadata: {} });
    expect(longContextReorder([input])[0]).not.toHaveProperty("id");
    expect(() => longContextReorder(new Array<Doc>(1))).toThrow(TypeError);
  });

  it("rejects shared buffers including shared WebAssembly memory instead of aliasing copies", async () => {
    const { longContextReorder } = await load();
    for (const value of [new SharedArrayBuffer(8), new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })]) {
      expect(() => longContextReorder([doc("a", "best", { value })])).toThrow(TypeError);
    }
  });
});
