import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { RedisCommandClient } from "./redis-stores.js";
import type { Doc, VectorStore } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

// Resolve at test execution, not collection: each missing behavior has its own named RED.
const modulePath = "./redis-vector-store.js";
const load = () => import(modulePath) as Promise<typeof import("./redis-vector-store.js")>;

type Arg = string | Buffer;
type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
const doc = (id: string, pageContent = id, metadata: Doc["metadata"] = {}): Doc => ({ id, pageContent, metadata });
const embedder = (...vector: number[]): Embedder => ({
  dimensions: 2,
  embedBatch: async (texts) => texts.map(() => vector)
});

// This fake records the wire, not an imitation of Redis's index/search implementation.
function recorder(searchReply: unknown = [0], create: () => string = () => "OK") {
  const commands: Arg[][] = [];
  const client: RedisCommandClient = {
    async command(args: readonly Arg[]) {
      commands.push([...args]);
      switch (args[0]) {
        case "FT.CREATE": return create();
        case "HSET": return 5;
        case "FT.SEARCH": return searchReply;
        case "DEL": return 1;
        default: throw new Error("Unexpected command");
      }
    }
  };
  return { client, commands };
}

const prefix = "omega:vec:";
const index = "omega_vectors";
function key(collection: string, id: string, base = prefix) {
  return base + Buffer.from(collection).toString("base64url") + ":" + Buffer.from(id).toString("base64url");
}
function f32(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeFloatLE(value, 4 * i));
  return out;
}
function createCommand(metric = "COSINE", name = index, base = prefix) {
  return ["FT.CREATE", name, "ON", "HASH", "PREFIX", "1", base, "SCHEMA", "collection", "TAG", "CASESENSITIVE", "SEPARATOR", "|",
    "content", "TEXT", "embedding", "VECTOR", "FLAT", "6", "TYPE", "FLOAT32", "DIM", "2", "DISTANCE_METRIC", metric];
}
function searchCommand(n: number, vec: Buffer, escapedCollection = "default", name = index) {
  return ["FT.SEARCH", name, `(@collection:{${escapedCollection}})=>[KNN ${n} @embedding $vec AS distance]`,
    "PARAMS", "2", "vec", vec, "SORTBY", "distance", "ASC", "RETURN", "6", "id", "content", "metadata", "collection", "embedding", "distance",
    "LIMIT", "0", String(n), "DIALECT", "2"];
}
function hit(id: string, vector: Uint8Array, distance: number, metadata = "{}") {
  return [key("default", id), ["id", id, "content", id, "metadata", metadata, "collection", "default", "embedding", vector, "distance", String(distance)]];
}

describe("RedisVectorStore", () => {
  it("creates the default HASH vector index once and sends raw little-endian HSET fields", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store: VectorStore = new RedisVectorStore({ client, embedder: embedder(1.5, -2) });
    const ids = await store.addDocuments([doc("unused", "Résumé", { source: "test" })], { ids: ["a:猫"] });
    expect(ids).toEqual(["a:猫"]);
    expect(await store.similaritySearch("Résumé", 1)).toEqual([]);
    const bytes = f32(0.6, -0.8); // COSINE writes and searches with the same unit vector.
    expect(commands).toEqual([createCommand(), ["HSET", key("default", "a:猫"), "id", "a:猫", "content", "Résumé",
      "metadata", '{"source":"test"}', "collection", "default", "embedding", bytes], searchCommand(1, bytes)]);
  });

  it("keeps colliding delimiter-based ids in separate collection keys on write and delete", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    for (const [collection, id] of [["a", "b:c"], ["a:b", "c"], ["A", "b:c"]] as const) {
      const store = new RedisVectorStore({ client, embedder: embedder(2, 1), collection, prefix: "d:", createIndex: false });
      await store.addDocuments([doc(id)]);
      await store.delete([id]);
    }
    const keys = [key("a", "b:c", "d:"), key("a:b", "c", "d:"), key("A", "b:c", "d:")];
    expect(commands.filter(([op]) => op === "HSET").map(([, k]) => k)).toEqual(keys);
    expect(commands.filter(([op]) => op === "DEL")).toEqual(keys.map((k) => ["DEL", k]));
    expect(commands.some(([op]) => op === "FT.CREATE")).toBe(false);
  });

  it("escapes collection punctuation and spaces in the TAG clause without changing vector parameters", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const collection = String.raw`Éast {a,b}:@x-+!\[1]*`;
    const escaped = String.raw`Éast\ \{a\,b\}\:\@x\-\+\!\\\[1\]\*`;
    const store = new RedisVectorStore({ client, embedder: embedder(0.25, 2), collection, indexName: "idx_2", prefix: "demo:" });
    await store.similaritySearch("query");
    expect(commands).toEqual([createCommand("COSINE", "idx_2", "demo:"), searchCommand(4, f32(1 / Math.sqrt(65), 8 / Math.sqrt(65)), escaped, "idx_2")]);
  });

  it("rejects unsafe identifiers and unrepresentable collection tags before any command", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    for (const options of [{ indexName: "index *" }, { prefix: "rows\n:" }, { collection: "" }, { collection: "x|y" }, { collection: "x\ny" }]) {
      expect(() => new RedisVectorStore({ client, embedder: embedder(1, 2), ...options })).toThrow();
    }
    expect(commands).toEqual([]);
  });

  it.each([
    { metric: "L2", first: [2, 1], second: [10, 0], distances: [1, 64] },
    { metric: "IP", first: [4, 3], second: [3, 0], distances: [-7, -5] }
  ] as const)("preserves $metric distance order and raw norms but returns true cosine scores", async ({ metric, first, second, distances }) => {
    const { RedisVectorStore } = await load();
    // Deliberately use a nonzero byteOffset on a non-Buffer RESP embedding.
    const view = new Uint8Array(Buffer.concat([f32(99), f32(...first), f32(99)])).subarray(4, 12);
    const { client, commands } = recorder([2, ...hit("first", view, distances[0]), ...hit("second", f32(...second), distances[1])]);
    const store = new RedisVectorStore({ client, embedder: embedder(2, 0), distance: metric });
    await store.addDocuments([doc("raw")]);
    const results = await store.similaritySearchWithScore("q", 2);
    expect(commands[0]).toEqual(createCommand(metric));
    expect(commands[1]?.at(-1)).toEqual(f32(2, 0));
    expect(commands[2]).toEqual(searchCommand(2, f32(2, 0)));
    expect(results.map(([d]) => d)).toEqual([doc("first"), doc("second")]);
    expect(results[0]![1]).toBeCloseTo(first[0] / Math.hypot(...first));
    expect(results[1]![1]).toBeCloseTo(1);
  });

  it("retains L2 scoring for zero vectors on either side and negative cosine for opposite vectors", async () => {
    const { RedisVectorStore } = await load();
    const { client } = recorder([2, ...hit("zero", f32(0, 0), 1), ...hit("opposite", f32(-2, 0), 2)]);
    for (const x of [0, 1]) {
      const store = new RedisVectorStore({ client, embedder: embedder(x, 0), distance: "L2" });
      const results = await store.similaritySearchWithScore("query", 2);
      expect(results.map(([, score]) => score)).toEqual([0, x === 0 ? 0 : -1]);
    }
  });

  it("overfetches fourfold, applies strict own-field metadata equality, then caps at k", async () => {
    const { RedisVectorStore } = await load();
    const entries = ['{}', '{"rank":"1"}', '{"rank":1}', '{"rank":1}'];
    const { client, commands } = recorder([4, ...entries.flatMap((m, i) => hit(String(i), f32(1, 0), 0, m))]);
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0), createIndex: false });
    expect(await store.similaritySearch("q", 1, { rank: 1 })).toEqual([doc("2", "2", { rank: 1 })]);
    expect(await store.similaritySearch("q", 1, { toString: Object.prototype.toString })).toEqual([]);
    expect(await store.similaritySearch("q", 1, { absent: undefined })).toEqual([]);
    expect(await store.similaritySearch("q", 1, (d) => d.id === "3")).toEqual([doc("3", "3", { rank: 1 })]);
    expect(commands).toEqual([4, 4, 8, 4, 8, 4].map(n => searchCommand(n, f32(1, 0))));
  });

  it("uses fetchK candidates and balances relevance against vector redundancy for MMR", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder([3, ...hit("best", f32(1, 0), 0), ...hit("near", f32(0.9, 0.1), 1 - 0.9 / Math.hypot(0.9, 0.1)), ...hit("diverse", f32(0, 1), 1)]);
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0), createIndex: false });
    for (const [lambda, second] of [[0.2, "diverse"], [0.8, "near"]] as const) {
      expect(await store.maxMarginalRelevanceSearch("q", { k: 2, fetchK: 3, lambda })).toEqual([doc("best"), doc(second)]);
    }
    expect(commands).toEqual([searchCommand(3, f32(1, 0)), searchCommand(3, f32(1, 0))]);
  });

  it("validates declared, batch, and query dimensions before creating the index or writing any row", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    expect(() => new RedisVectorStore({ client, embedder: { ...embedder(1), dimensions: 0 } })).toThrow();
    const store = new RedisVectorStore({ client, embedder: { dimensions: 2, embedBatch: async (texts) => texts.map((s) => s === "good" ? [1, 2] : [1]) } });
    await expect(store.addDocuments([doc("good"), doc("bad")])).rejects.toThrow();
    await expect(store.similaritySearch("bad")).rejects.toThrow();
    await expect(store.maxMarginalRelevanceSearch("bad", { k: 1 })).rejects.toThrow();
    expect(commands).toEqual([]);
  });

  it("accepts an existing-index error and does not recreate the index on subsequent calls", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder([0], () => { throw new Error("Index already exists"); });
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
    await store.addDocuments([doc("first")]);
    await store.similaritySearch("second");
    expect(commands.map(([op]) => op)).toEqual(["FT.CREATE", "HSET", "FT.SEARCH"]);
  });

  it("rejects lookalike index errors without their payload and retries creation on the next call", async () => {
    const { RedisVectorStore, RedisVectorStoreError } = await load();
    const create = vi.fn(() => "OK").mockImplementationOnce(() => { throw new Error("Index already exists: PRIVATE_DRIVER_DETAIL"); });
    const { client, commands } = recorder([0], create);
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
    const err: unknown = await store.addDocuments([doc("PRIVATE_DOC")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RedisVectorStoreError);
    expect(inspect(err, { showHidden: true })).not.toMatch(/PRIVATE_DRIVER_DETAIL|PRIVATE_DOC/);
    expect(commands.map(([op]) => op)).toEqual(["FT.CREATE"]);
    await store.addDocuments([doc("retry")]);
    expect(commands.map(([op]) => op)).toEqual(["FT.CREATE", "FT.CREATE", "HSET"]);
  });

  it.each([
    ["truncated RESP2 row", [1, "PRIVATE_KEY"]],
    ["invalid metadata JSON", [1, ...hit("PRIVATE_ROW", f32(1, 0), 0, "PRIVATE_BROKEN_JSON")]],
    ["wrong embedding length", [1, ...hit("PRIVATE_ROW", f32(1), 0)]],
    ["non-finite embedding", [1, ...hit("PRIVATE_ROW", f32(NaN, 1), 0)]]
  ] as const)("rejects a %s with a payload-free RedisVectorStoreError", async (_label, reply) => {
    const { RedisVectorStore, RedisVectorStoreError } = await load();
    const { client } = recorder(reply);
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
    const err: unknown = await store.similaritySearch("PRIVATE_QUERY").then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RedisVectorStoreError);
    expect(inspect(err, { showHidden: true })).not.toContain("PRIVATE_");
    expect(err).not.toHaveProperty("cause");
  });

  it("captures own client and embedder methods and retains each original receiver", async () => {
    const { RedisVectorStore } = await load();
    const client = { async command(this: RedisCommandClient, args: readonly string[]): Promise<unknown> {
      expect(this).toBe(client);
      expect(args[0]).toBe("FT.SEARCH");
      return [0];
    } };
    const e: Embedder = { dimensions: 2, async embedBatch(this: Embedder, texts, kind) {
      expect(this).toBe(e);
      expect([texts, kind]).toEqual([["q"], "query"]);
      return [[1, 0]];
    } };
    expect(() => new RedisVectorStore({ client: Object.create(client) as RedisCommandClient, embedder: e })).toThrow();
    expect(() => new RedisVectorStore({ client, embedder: Object.assign(Object.create(e) as Embedder, { dimensions: 2 }) })).toThrow();
    const store = new RedisVectorStore({ client, embedder: e, createIndex: false });
    client.command = e.embedBatch = async () => { throw new Error("replaced"); };
    expect(await store.similaritySearch("q")).toEqual([]);
  });

  it.each([
    { name: "finds the fifth hit after four rejections", mode: "similarity", k: 1, expected: ["match-5"] },
    { name: "stops on a short page of rejected ties", mode: "exhausted", k: 1, expected: [] },
    { name: "fills fetchK before choosing the single most relevant hit", mode: "mmr", k: 1, expected: ["match-late"] },
    { name: "fills fetchK before choosing two MMR hits", mode: "mmr", k: 2, expected: ["match-late", "match-first"] }
  ] as const)("widens filtered KNN prefixes: $name", async ({ mode, k, expected }) => {
    const { RedisVectorStore } = await load();
    // In L2 order, the first twelve vectors tie at squared distance 1 from [1,0].
    // The thirteenth is farther away but has better query cosine than either early match.
    const ids = mode === "mmr"
      ? ["match-first", "match-near", ...Array.from({ length: 10 }, (_, i) => `reject-${i}`), "match-late"]
      : ["reject-1", "reject-2", "reject-3", "reject-4", ...(mode === "exhausted" ? ["reject-5", "reject-6"] : ["match-5", "match-6"])];
    const pages: { width: number; returned: number }[] = [];
    const client: RedisCommandClient = {
      async command(args: readonly Arg[]) {
        const width = Number(/\bKNN (\d+)\b/.exec(String(args[2]))?.[1]);
        const limit = args.indexOf("LIMIT");
        expect(args[0]).toBe("FT.SEARCH");
        expect(Number.isSafeInteger(width) && width > 0).toBe(true);
        expect(limit).toBeGreaterThan(-1);
        expect(args.slice(limit + 1, limit + 3)).toEqual(["0", String(width)]);
        const previous = pages.at(-1);
        if (previous) {
          expect(previous.returned).toBe(previous.width); // Never retry a short page.
          expect(width).toBe(previous.width * 2);
        }
        // Equal distances need not keep the same ordering between requests.
        const ordered = mode === "exhausted" && previous ? [...ids].reverse() : ids;
        const slice = ordered.slice(0, width).slice(0, Number(args[limit + 2]));
        pages.push({ width, returned: slice.length });
        return [Math.min(width, ids.length), ...slice.flatMap(id => id === "match-late"
          ? hit(id, f32(3, 0), 4) : hit(id, f32(1, 1), 1))];
      }
    };
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0), distance: "L2", createIndex: false });
    const filter = vi.fn((d: Doc) => d.pageContent.startsWith("match-"));
    const results = mode === "mmr"
      ? await store.maxMarginalRelevanceSearch("q", { k, fetchK: 3, lambda: 0.2, filter })
      : await store.similaritySearch("q", k, filter);
    expect(results.map(d => d.id)).toEqual(expected);
    expect(pages.length).toBeGreaterThan(1);
    const examined = filter.mock.calls.map(([d]) => d.id);
    expect(new Set(examined).size).toBe(examined.length);
    if (mode === "exhausted") {
      expect(new Set(examined)).toEqual(new Set(ids));
      const last = pages.at(-1)!;
      expect(last.returned).toBeLessThan(last.width);
    }
  });

  it.each(["SEARCH_INDEX_EXISTS Index already exists", "Index already exists."])(
    "continues after FT.CREATE reports %s and remembers initialization", async (message) => {
      const { RedisVectorStore } = await load();
      const { client, commands } = recorder([0], () => { throw new Error(message); });
      const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
      expect(await store.addDocuments([doc("first")])).toEqual(["first"]);
      expect(await store.similaritySearch("q")).toEqual([]);
      expect(commands.map(([op]) => op)).toEqual(["FT.CREATE", "HSET", "FT.SEARCH"]);
    }
  );

  it.each([
    "SEARCH_INDEX_EXISTS Index already exists: PRIVATE_DRIVER_DETAIL",
    "PRIVATE_DRIVER_DETAIL SEARCH_INDEX_EXISTS Index already exists"
  ])("rejects FT.CREATE lookalike %s without exposing details or writing a row", async (message) => {
    const { RedisVectorStore, RedisVectorStoreError } = await load();
    const { client, commands } = recorder([0], () => { throw new Error(message); });
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
    const err: unknown = await store.addDocuments([doc("PRIVATE_DOC")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RedisVectorStoreError);
    expect(inspect(err, { showHidden: true })).not.toContain("PRIVATE_");
    expect(err).not.toHaveProperty("cause");
    expect(commands).toEqual([createCommand()]);
  });

  it.each([
    ["_", String.raw`\_`],
    ["a-b", String.raw`a\-b`],
    [String.raw`x\y`, String.raw`x\\y`],
    ["with space", String.raw`with\ space`],
    ["猫_é", String.raw`猫\_é`],
    ["a—b", String.raw`a\—b`]
  ] as const)("stores %s as a raw TAG but escapes its punctuation in FT.SEARCH", async (collection, escaped) => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0), collection });
    await store.addDocuments([doc("row")]);
    await store.similaritySearch("q", 1);
    const bytes = f32(1, 0);
    expect(commands).toEqual([createCommand(), ["HSET", key(collection, "row"), "id", "row", "content", "row",
      "metadata", "{}", "collection", collection, "embedding", bytes], searchCommand(1, bytes, escaped)]);
  });

  it("accepts a 1024-byte multibyte collection and rejects one extra byte at construction", async () => {
    const { RedisVectorStore, RedisVectorStoreError } = await load();
    const { client, commands } = recorder();
    const collection = "é".repeat(512);
    const options = { client, embedder: embedder(1, 0), collection };
    expect(() => new RedisVectorStore(options)).not.toThrow();
    expect(() => new RedisVectorStore({ ...options, collection: collection + "a" })).toThrow(RedisVectorStoreError);
    expect(commands).toEqual([]);
  });

  it.each([
    { label: "tiny", values: [3e-300, -4e-300] },
    { label: "huge", values: [3e300, -4e300] }
  ])("normalizes $label COSINE document and query vectors before FLOAT32 encoding", async ({ values }) => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, embedder: embedder(...values) });
    await store.addDocuments([doc("sample")]);
    await store.similaritySearch("query", 1);
    const unit = f32(0.6, -0.8);
    expect(commands[1]?.at(-1)).toEqual(unit);
    expect(commands[2]).toEqual(searchCommand(1, unit));
  });

  it("rejects a zero COSINE query before creating or searching the index", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, embedder: embedder(0, 0) });
    await expect(store.similaritySearch("query")).rejects.toThrow(TypeError);
    expect(commands).toEqual([]);
  });

  it.each([
    { label: "single", ids: ["zero"] },
    { label: "late in batch", ids: ["valid", "zero"] }
  ])("rejects a zero COSINE document ($label) before issuing commands", async ({ ids }) => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, embedder: {
      dimensions: 2, embedBatch: async (texts) => texts.map(s => s === "zero" ? [0, 0] : [1, 0])
    } });
    await expect(store.addDocuments(ids.map(id => doc(id)))).rejects.toThrow(TypeError);
    expect(commands).toEqual([]);
  });

  it.each(["IP", "L2"] as const)("keeps zero and non-unit %s embeddings raw on the wire", async (distance) => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, distance, embedder: {
      dimensions: 2, embedBatch: async (texts) => texts.map(s => s === "zero" ? [0, 0] : [3, -4])
    } });
    await store.addDocuments([doc("zero"), doc("non-unit")]);
    await store.similaritySearch("zero", 1);
    await store.similaritySearch("non-unit", 1);
    expect(commands.filter(([op]) => op === "HSET").map(args => args.at(-1))).toEqual([f32(0, 0), f32(3, -4)]);
    expect(commands.filter(([op]) => op === "FT.SEARCH")).toEqual([searchCommand(1, f32(0, 0)), searchCommand(1, f32(3, -4))]);
  });

  it.each(["COSINE", "IP", "L2"] as const)("retains a native %s inf-distance hit with score -1", async (distance) => {
    const { RedisVectorStore } = await load();
    const { client } = recorder([2, ...hit("finite", f32(1, 0), 0), key("default", "infinite"),
      ["id", "infinite", "content", "infinite", "metadata", "{}", "collection", "default", "embedding", f32(1, 0), "distance", "inf"]]);
    const store = new RedisVectorStore({ client, distance, embedder: embedder(1, 0) });
    expect(await store.similaritySearchWithScore("query", 2)).toEqual([[doc("finite"), 1], [doc("infinite"), -1]]);
  });

  it("validates batch cardinality against the original request when the embedder shortens its input", async () => {
    const { RedisVectorStore } = await load();
    const { client, commands } = recorder();
    const store = new RedisVectorStore({ client, embedder: {
      dimensions: 2, embedBatch: async (texts) => {
        (texts as string[]).pop(); // Simulate a provider violating its readonly input contract.
        return texts.map(() => [1, 0]);
      }
    } });
    await expect(store.addDocuments([doc("first"), doc("second")])).rejects.toThrow(TypeError);
    expect(commands).toEqual([]);
  });

  it("does not treat arbitrary native distance text as an infinite score", async () => {
    const { RedisVectorStore, RedisVectorStoreError } = await load();
    const { client } = recorder([1, key("default", "bad"), ["id", "bad", "content", "bad", "metadata", "{}",
      "collection", "default", "embedding", f32(1, 0), "distance", "PRIVATE_BAD_DISTANCE"]]);
    const store = new RedisVectorStore({ client, embedder: embedder(1, 0) });
    await expect(store.similaritySearch("q")).rejects.toBeInstanceOf(RedisVectorStoreError);
  });
});
