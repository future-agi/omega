import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowStore, type WorkflowStore, type WorkflowStoreItem, type WorkflowStoreSearchOptions } from "./workflow-store.js";
import { lexicalFallbackEmbed, type BatchMemoryEmbedder } from "./vertex-embedder.js";
import type { JsonObject } from "./types.js";

// Structural types and an identity fallback keep the tests-only commit collectible:
// regressions fail on observable behavior, not just a missing-module collection error.
type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
type Options = { embedder: Embedder; fields?: readonly string[] };
type Search = WorkflowStoreSearchOptions & { query?: string };
type Item = WorkflowStoreItem & { score?: number };
interface SemanticStore extends WorkflowStore {
  search(prefix: readonly string[], options?: Search): Promise<Item[]>;
}
type Decorate = (store: WorkflowStore, options: Options) => SemanticStore;
async function decorate(store: WorkflowStore, options: Options): Promise<SemanticStore> {
  const path = "./workflow-store-semantic.js";
  const module = await import(path).catch(() => ({})) as { withSemanticIndex?: Decorate };
  return (module.withSemanticIndex ?? ((base) => base))(store, options);
}
function fake() {
  const embedBatch = vi.fn<Embedder["embedBatch"]>(async (texts) => texts.map((text) =>
    text.includes("opposite") ? [-1, 0] : text.includes("sideways") ? [0, 1] : [1, 0]));
  return { dimensions: 2, embedBatch };
}
async function setup(fields: readonly string[] = ["text"]) {
  const base = new InMemoryWorkflowStore(), embedder = fake();
  return { base, embedder, store: await decorate(base, { embedder, fields }) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("semantic workflow store", () => {
  it("ranks by query cosine with document/query embedding kinds and bounded scores", async () => {
    const { store, embedder } = await setup();
    await store.put(["notes"], "best", { text: "aligned" });
    await store.put(["notes"], "side", { text: "sideways" });
    await store.put(["notes"], "worst", { text: "opposite" });
    const hits = await store.search([], { query: "aligned" });
    expect(hits.map(({ key, score }) => [key, score])).toEqual([["best", 1], ["side", 0], ["worst", -1]]);
    expect(embedder.embedBatch).toHaveBeenNthCalledWith(1, ["aligned"], "document");
    expect(embedder.embedBatch).toHaveBeenLastCalledWith(["aligned"], "query");
  });

  it("selects nested own JSON paths in configured order and canonicalizes nonstrings", async () => {
    const { store, embedder } = await setup(["text", "profile.bio", "profile.stats", "missing"]);
    await store.put([], "k", { ignored: "secret", text: "hello", profile: { bio: "world", stats: { z: 2, a: 1 } } });
    expect(embedder.embedBatch).toHaveBeenCalledWith(['hello\nworld\n{"a":1,"z":2}'], "document");
  });

  it("defaults to canonical JSON of the entire value", async () => {
    const embedder = fake(), store = await decorate(new InMemoryWorkflowStore(), { embedder });
    await store.put([], "k", { z: [2, 1], a: { y: true, b: "hello" } });
    expect(embedder.embedBatch).toHaveBeenCalledWith(['{"a":{"b":"hello","y":true},"z":[2,1]}'], "document");
  });

  it("applies namespace prefixes and exact filters before query ranking", async () => {
    const { store } = await setup();
    await store.put(["notes", "a"], "best", { text: "aligned", keep: { a: 1 } });
    await store.put(["notes"], "worse", { text: "sideways", keep: { a: 1 } });
    await store.put(["notes"], "filtered", { text: "aligned", keep: { a: 2 } });
    await store.put(["not"], "outside", { text: "aligned", keep: { a: 1 } });
    expect((await store.search(["notes"], { query: "aligned", filter: { keep: { a: 1 } } })).map((hit) => hit.key))
      .toEqual(["best", "worse"]);
  });

  it("paginates after ranking all candidates beyond the backend 1000-item page", async () => {
    const { store } = await setup();
    await store.put([], "best", { text: "aligned" });
    await store.put([], "second", { text: "sideways" });
    for (let i = 0; i < 1001; i++) await store.put([], `filler-${i}`, { text: "opposite" });
    expect((await store.search([], { query: "aligned", limit: 1 })).map((hit) => hit.key)).toEqual(["best"]);
    expect((await store.search([], { query: "aligned", offset: 1, limit: 1 })).map((hit) => hit.key)).toEqual(["second"]);
    expect(await store.search([], { query: "aligned", offset: 1003 })).toEqual([]);
    expect(await store.search([], { query: "aligned", limit: 0 })).toEqual([]);
  });

  it("deduplicates shifted offset pages after concurrent inserts before output pagination", async () => {
    class InsertingStore extends InMemoryWorkflowStore {
      offsets: number[] = [];
      override async search(prefix: readonly string[], options?: WorkflowStoreSearchOptions) {
        this.offsets.push(options?.offset ?? 0);
        const page = await super.search(prefix, options);
        if (this.offsets.length === 1) {
          // Newest-first insertion shifts the entire first page into the next offset page.
          for (let i = 0; i < 1000; i++) await this.put([], `inserted-${i}`, { text: "opposite" });
        }
        return page;
      }
    }
    const base = new InsertingStore(), store = await decorate(base, { embedder: fake(), fields: ["text"] });
    await store.put([], "best", { text: "aligned" });
    await store.put([], "second", { text: "sideways" });
    for (let i = 0; i < 999; i++) await store.put([], `filler-${i}`, { text: "opposite" });

    const hits = await store.search([], { query: "aligned", offset: 1, limit: 1000 });
    expect(base.offsets).toEqual([0, 1000, 2000]);
    expect(hits).toHaveLength(1000);
    expect(hits[0]).toMatchObject({ key: "second", score: 0 });
    expect(hits.slice(1).map((hit) => hit.key)).toEqual(Array.from({ length: 999 }, (_, i) => `filler-${998 - i}`));
    expect(new Set(hits.map((hit) => JSON.stringify([hit.namespace, hit.key]))).size).toBe(1000);
  });

  it("keeps the newest duplicate version across pages rather than the first or last", async () => {
    const { store, base } = await setup();
    await store.put(["a/b"], "c", { text: "sideways", version: "newest" });
    await store.put(["a", "b"], "c", { text: "aligned" });
    await store.put(["a"], "b/c", { text: "opposite" });
    const target = (await base.get(["a/b"], "c"))!;
    const newest = { ...target, updatedAt: "2026-03-01T00:00:00.000Z" };
    const oldest = { ...target, value: { text: "aligned", version: "oldest" }, updatedAt: "2026-01-01T00:00:00.000Z" };
    const middle = { ...target, value: { text: "opposite", version: "middle" }, updatedAt: "2026-02-01T00:00:00.000Z" };
    const filler = Array.from({ length: 999 }, (_, i): WorkflowStoreItem => ({
      namespace: [], key: `filler-${i}`, value: {}, createdAt: oldest.createdAt, updatedAt: oldest.updatedAt
    }));
    // Simulated changing backend pages put the newest version between two older observations.
    const pages = [[oldest, ...filler], [newest, ...filler], [middle,
      (await base.get(["a", "b"], "c"))!, (await base.get(["a"], "b/c"))!]];
    const search = vi.spyOn(base, "search").mockImplementation(async (_prefix, options) => pages[(options?.offset ?? 0) / 1000] ?? []);

    const hits = await store.search([], { query: "aligned", limit: 3 });
    expect(search.mock.calls.map((call) => call[1]?.offset)).toEqual([0, 1000, 2000]);
    expect(hits.map(({ namespace, key, score }) => [namespace, key, score])).toEqual([
      [["a", "b"], "c", 1], [["a/b"], "c", 0], [["a"], "b/c", -1]
    ]);
    expect(hits[1]).toEqual({ ...newest, score: 0 });
    expect(await store.search([], { query: "aligned", offset: 1002 })).toEqual([]);
  });

  it("delegates no-query calls identically, preserving arguments, promise and receiver", async () => {
    const { base, store, embedder } = await setup();
    await store.put([], "k", { text: "aligned" });
    embedder.embedBatch.mockClear();
    const prefix: string[] = [], options = { limit: 1, offset: 0 }, result = base.search(prefix, options);
    const search = vi.spyOn(base, "search").mockReturnValue(result);
    expect(store.search(prefix, options)).toBe(result);
    expect(search).toHaveBeenCalledExactlyOnceWith(prefix, options);
    expect(await store.search(prefix)).toEqual(await result);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    expect(Object.hasOwn((await result)[0]!, "score")).toBe(false);
    expect((await store.get([], "k"))?.key).toBe("k");
    expect(await store.listNamespaces()).toEqual([[]]);
  });

  it("re-embeds updates and removes deleted vectors even after raw reinsertion", async () => {
    const { store, base, embedder } = await setup();
    await store.put([], "k", { text: "aligned" });
    const first = (await store.get([], "k"))!;
    await store.put([], "k", { text: "opposite" });
    expect((await store.search([], { query: "aligned" }))[0]?.score).toBe(-1);
    expect((await store.get([], "k"))?.createdAt).toBe(first.createdAt);
    await store.delete([], "k");
    expect(await store.search([], { query: "aligned" })).toEqual([]);
    await base.put([], "k", { text: "aligned" });
    expect(Object.hasOwn((await store.search([], { query: "aligned" }))[0]!, "score")).toBe(false);
    expect(embedder.embedBatch.mock.calls.filter((call) => call[1] === "document")).toHaveLength(2);
  });

  it("rejects embedding failures atomically for both inserts and updates", async () => {
    const { store, base, embedder } = await setup();
    await store.put([], "kept", { text: "aligned" });
    const before = await base.get([], "kept");
    embedder.embedBatch.mockRejectedValueOnce(new Error("embedding failed"));
    await expect(store.put([], "kept", { text: "opposite" })).rejects.toThrow("embedding failed");
    embedder.embedBatch.mockRejectedValueOnce(new Error("embedding failed"));
    await expect(store.put([], "new", { text: "aligned" })).rejects.toThrow("embedding failed");
    expect(await base.get([], "kept")).toEqual(before);
    expect(await base.get([], "new")).toBeUndefined();
    expect((await store.search([], { query: "aligned" }))[0]?.score).toBe(1);
  });

  it("ranks preexisting, missing and blank-text records last without scores", async () => {
    const { store, base, embedder } = await setup();
    await base.put([], "preexisting", { text: "aligned", keep: true });
    await store.put([], "indexed", { text: "opposite", keep: true });
    await store.put([], "missing", { keep: true });
    await store.put([], "blank", { text: "  \n ", keep: true });
    const hits = await store.search([], { query: "aligned", filter: { keep: true } });
    expect(hits.map((hit) => hit.key)).toEqual(["indexed", "blank", "missing", "preexisting"]);
    expect(hits[0]?.score).toBe(-1);
    expect(hits.slice(1).every((hit) => !Object.hasOwn(hit, "score"))).toBe(true);
    expect(embedder.embedBatch.mock.calls.filter((call) => call[1] === "document")).toHaveLength(1);
    await store.put([], "indexed", {});
    expect((await store.search([], { query: "aligned" })).every((hit) => !Object.hasOwn(hit, "score"))).toBe(true);
  });

  it("never indexes inherited value fields or inherited path components", async () => {
    const { store, embedder } = await setup(["semanticInherited", "profile.semanticInherited"]);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "semanticInherited");
    try {
      Object.defineProperty(Object.prototype, "semanticInherited", { configurable: true, value: "secret" });
      await store.put([], "k", { profile: {} });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "semanticInherited", previous);
      else Reflect.deleteProperty(Object.prototype, "semanticInherited");
    }
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    expect((await store.search([], { query: "aligned" }))[0]).not.toHaveProperty("score");
    expect(embedder.embedBatch).toHaveBeenCalledWith(["aligned"], "query");
  });

  it("ignores inherited decorator and search option fields", async () => {
    const embedder = fake();
    const options = Object.assign(Object.create({ fields: ["missing"] }) as Options, { embedder });
    const store = await decorate(new InMemoryWorkflowStore(), options);
    await store.put([], "k", { text: "aligned" });
    expect(embedder.embedBatch).toHaveBeenCalledWith(['{"text":"aligned"}'], "document");
    embedder.embedBatch.mockClear();
    await store.search([], Object.create({ query: "inherited" }) as Search);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    const search = Object.assign(Object.create({ filter: { missing: true }, limit: 0, offset: 99 }) as Search, { query: "aligned" });
    expect((await store.search([], search))[0]?.score).toBe(1);
  });

  it("preserves class dependency methods and getters with their receiver", async () => {
    class ClassEmbedder {
      #size = 2;
      get dimensions() { return this.#size; }
      async embedBatch(texts: readonly string[]) { return texts.map(() => Array.from({ length: this.#size }, () => 1)); }
    }
    const store = await decorate(new InMemoryWorkflowStore(), { embedder: new ClassEmbedder() });
    await store.put([], "k", { text: "hello" });
    expect((await store.search([], { query: "hello" }))[0]?.score).toBeCloseTo(1);
    await store.delete([], "k");
    expect(await store.get([], "k")).toBeUndefined();
    expect(await store.listNamespaces()).toEqual([]);
  });

  it("keeps namespace/key identities collision-safe", async () => {
    const { store } = await setup();
    await store.put(["a/b"], "c", { text: "aligned" });
    await store.put(["a", "b"], "c", { text: "opposite" });
    await store.put(["a"], "b/c", { text: "sideways" });
    expect((await store.search([], { query: "aligned" })).map((hit) => hit.score)).toEqual([1, 0, -1]);
    await store.delete(["a", "b"], "c");
    expect((await store.search([], { query: "aligned" })).map((hit) => hit.score)).toEqual([1, 0]);
  });

  it("breaks equal-score ties by newest updatedAt then ascending key", async () => {
    const { store, base } = await setup();
    await store.put([], "z", { text: "aligned" });
    await store.put([], "a", { text: "aligned" });
    await store.put([], "b", { text: "aligned" });
    expect((await store.search([], { query: "aligned" })).map((hit) => hit.key)).toEqual(["b", "a", "z"]);
    const original = base.search.bind(base);
    vi.spyOn(base, "search").mockImplementation(async (prefix, options) => (await original(prefix, options)).map((hit) => ({ ...hit, updatedAt: "2026-01-01T00:00:00.000Z" })));
    expect((await store.search([], { query: "aligned" })).map((hit) => hit.key)).toEqual(["a", "b", "z"]);
  });

  it("snapshots put inputs and field configuration before awaiting embeddings", async () => {
    const base = new InMemoryWorkflowStore(), embedder = fake(), fields = ["text"];
    const store = await decorate(base, { embedder, fields });
    fields[0] = "other";
    const started = deferred<void>(), finish = deferred<number[][]>();
    embedder.embedBatch.mockImplementationOnce(async () => { started.resolve(); return finish.promise; });
    const ns = ["original"], value = { text: "aligned", nested: { x: 1 } };
    const pending = store.put(ns, "k", value);
    ns[0] = "mutated"; value.text = "opposite"; value.nested.x = 2;
    await started.promise;
    finish.resolve([[1, 0]]);
    await pending;
    expect((await store.get(["original"], "k"))?.value).toEqual({ text: "aligned", nested: { x: 1 } });
    expect(embedder.embedBatch).toHaveBeenCalledWith(["aligned"], "document");
    expect((await store.search([], { query: "aligned" }))[0]?.score).toBe(1);
  });

  it("snapshots query prefix, filter and pagination across awaits", async () => {
    const { store, embedder } = await setup();
    await store.put(["original"], "k", { text: "aligned", keep: true });
    const started = deferred<void>(), finish = deferred<number[][]>();
    embedder.embedBatch.mockImplementationOnce(async () => { started.resolve(); return finish.promise; });
    const prefix = ["original"], options = { query: "aligned", filter: { keep: true }, limit: 1, offset: 0 };
    const pending = store.search(prefix, options);
    prefix[0] = "changed"; options.filter.keep = false; options.limit = 0; options.offset = 1;
    await started.promise; finish.resolve([[1, 0]]);
    expect((await pending).map((hit) => hit.key)).toEqual(["k"]);
  });

  it("keeps concurrent same-key writes paired with their vectors", async () => {
    const { store, base } = await setup();
    const firstStarted = deferred<void>(), releaseFirst = deferred<void>();
    const put = base.put.bind(base);
    vi.spyOn(base, "put").mockImplementation(async (ns, key, value) => {
      if (value.text === "aligned") { firstStarted.resolve(); await releaseFirst.promise; }
      await put(ns, key, value);
    });
    const first = store.put([], "k", { text: "aligned" });
    await firstStarted.promise;
    const second = store.put([], "k", { text: "opposite" });
    releaseFirst.resolve(); await Promise.all([first, second]);
    const hit = (await store.search([], { query: "aligned" }))[0]!;
    expect(hit.score).toBe(hit.value.text === "aligned" ? 1 : -1);
  });

  it("does not replace a vector when the backend write or delete fails", async () => {
    const { base, store } = await setup();
    await store.put([], "k", { text: "aligned" });
    vi.spyOn(base, "put").mockRejectedValueOnce(new Error("write failed"));
    await expect(store.put([], "k", { text: "opposite" })).rejects.toThrow("write failed");
    vi.spyOn(base, "delete").mockRejectedValueOnce(new Error("delete failed"));
    await expect(store.delete([], "k")).rejects.toThrow("delete failed");
    expect((await store.search([], { query: "aligned" }))[0]?.score).toBe(1);
  });

  it("supports empty fields as an explicitly unindexed store", async () => {
    const { store, embedder } = await setup([]);
    await store.put([], "k", { text: "aligned" });
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    expect((await store.search([], { query: "aligned" }))[0]).not.toHaveProperty("score");
    expect(embedder.embedBatch).toHaveBeenCalledWith(["aligned"], "query");
  });

  it("accepts zero vectors for documents and queries with finite zero cosine scores", async () => {
    const { store, base, embedder } = await setup();
    const vector = [0, 0];
    embedder.embedBatch.mockResolvedValueOnce([vector]);
    await store.put([], "zero", { text: "zero", keep: true });
    vector[0] = 1;
    await store.put([], "nonzero", { text: "aligned", keep: true });
    expect((await base.get([], "zero"))?.value).toEqual({ text: "zero", keep: true });
    expect((await store.search([], { query: "aligned" })).map(({ key, score }) => [key, score]))
      .toEqual([["nonzero", 1], ["zero", 0]]);
    embedder.embedBatch.mockResolvedValueOnce([[0, 0]]);
    expect((await store.search([], { query: "zero", filter: { keep: true } })).map(({ key, score }) => [key, score]))
      .toEqual([["nonzero", 0], ["zero", 0]]);
  });

  it.each([
    { label: "Unicode", text: "你好世界" },
    { label: "emoji", text: "\u{1F680}\u{1F31F}" }
  ])("stores and filter-searches $label documents with the shipped lexical fallback", async ({ text }) => {
    const dimensions = 16;
    const embedder: Embedder = { dimensions, async embedBatch(texts) { return texts.map((input) => lexicalFallbackEmbed(input, dimensions)); } };
    expect(lexicalFallbackEmbed(text, dimensions)).toEqual(Array<number>(dimensions).fill(0));
    const base = new InMemoryWorkflowStore(), store = await decorate(base, { embedder, fields: ["text"] });
    await store.put(["notes"], "unicode", { text, keep: true });
    const stored = await base.get(["notes"], "unicode");
    expect(stored?.value).toEqual({ text, keep: true });
    expect(await store.search(["notes"], { filter: { keep: true } })).toEqual([stored]);
    expect(await store.search(["notes"], { query: "hello", filter: { keep: true } })).toEqual([{ ...stored, score: 0 }]);
    expect(await store.search(["notes"], { query: text })).toEqual([{ ...stored, score: 0 }]);
  });

  it.each([
    { label: "Unicode", text: "你好世界" },
    { label: "emoji", text: "\u{1F680}\u{1F31F}" }
  ])("scores $label queries as zero against nonzero shipped lexical fallback vectors", async ({ text }) => {
    const dimensions = 16;
    const embedder: Embedder = { dimensions, async embedBatch(texts) { return texts.map((input) => lexicalFallbackEmbed(input, dimensions)); } };
    expect(lexicalFallbackEmbed(text, dimensions)).toEqual(Array<number>(dimensions).fill(0));
    const store = await decorate(new InMemoryWorkflowStore(), { embedder, fields: ["text"] });
    await store.put([], "english", { text: "hello" });
    expect((await store.search([], { query: text })).map(({ key, score }) => [key, score])).toEqual([["english", 0]]);
  });

  it.each([[], [[1]], [[1, 0], [0, 1]], [[NaN, 1]], [[Infinity, 1]]].map((batch) => ({ batch })))("rejects invalid embedding batch $batch without writing", async ({ batch }) => {
    const { store, base, embedder } = await setup();
    embedder.embedBatch.mockResolvedValueOnce(batch as number[][]);
    await expect(store.put([], "k", { text: "aligned" })).rejects.toThrow(/vector|embedding/i);
    expect(await base.get([], "k")).toBeUndefined();
    embedder.embedBatch.mockResolvedValueOnce(batch as number[][]);
    await expect(store.search([], { query: "aligned" })).rejects.toThrow(/vector|embedding/i);
  });

  it("normalizes finite vectors without overflow or underflow and detaches them", async () => {
    const { store, embedder } = await setup();
    const vector = [Number.MAX_VALUE, Number.MAX_VALUE];
    embedder.embedBatch.mockResolvedValueOnce([vector]);
    await store.put([], "huge", { text: "aligned" });
    vector[0] = -Number.MAX_VALUE;
    embedder.embedBatch.mockResolvedValueOnce([[Number.MIN_VALUE, Number.MIN_VALUE]]);
    expect((await store.search([], { query: "aligned" }))[0]?.score).toBeCloseTo(1);
  });

  it("rejects invalid queries, pagination, dimensions and field paths", async () => {
    const { store, embedder } = await setup();
    for (const query of [null, 1, {}, "", "  "]) await expect(store.search([], { query: query as string })).rejects.toThrow();
    for (const options of [{ limit: -1 }, { limit: 1001 }, { offset: 0.5 }, { offset: Number.MAX_SAFE_INTEGER + 1 }]) {
      await expect(store.search([], { ...options, query: "aligned" })).rejects.toThrow();
    }
    for (const dimensions of [0, -1, 1.5, NaN]) {
      await expect(decorate(new InMemoryWorkflowStore(), { embedder: { ...embedder, dimensions } })).rejects.toThrow();
    }
    for (const fields of [[""], ["a..b"], [".a"], ["a."]]) {
      await expect(decorate(new InMemoryWorkflowStore(), { embedder, fields })).rejects.toThrow();
    }
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("preserves base JSON and namespace validation before sending text to the embedder", async () => {
    const { store, embedder } = await setup();
    const getter = vi.fn(() => "secret");
    const accessor = Object.defineProperty({}, "text", { enumerable: true, get: getter });
    const cycle: JsonObject = {}; cycle.self = cycle;
    for (const value of [accessor, { text: "x".repeat(65_536) }, { number: NaN }, cycle]) {
      await expect(store.put([], "k", value)).rejects.toThrow();
    }
    await expect(store.put([""], "k", { text: "aligned" })).rejects.toThrow();
    await expect(store.search([""], { query: "aligned" })).rejects.toThrow();
    expect(getter).not.toHaveBeenCalled();
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });
});
