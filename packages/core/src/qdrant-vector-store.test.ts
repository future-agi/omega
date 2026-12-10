import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import type { Doc, VectorStore } from "./vector-store.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";

// Resolve at test execution, not collection: each missing behavior has its own named RED.
const modulePath = "./qdrant-vector-store.js";
const load = () => import(modulePath) as Promise<typeof import("./qdrant-vector-store.js")>;

type Embedder = Pick<BatchMemoryEmbedder, "embedBatch" | "dimensions">;
type Call = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> };
type Reply = { status?: number; json?: unknown };

const URL_BASE = "http://qdrant.test:6333";
const COLLECTION = "docs";
const doc = (id: string, pageContent = id, metadata: Doc["metadata"] = {}): Doc => ({ id, pageContent, metadata });
const embedder = (...vector: number[]): Embedder => ({ dimensions: vector.length, embedBatch: async (texts) => texts.map(() => vector) });

// An independent RFC 9562 UUIDv5, so the store's point ids are checked against the standard.
function uuidv5(name: string, namespace: string): string {
  const b = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest();
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString("hex");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-");
}
const NAMESPACE = uuidv5("https://omega.dev/ns/qdrant-vector-store", "6ba7b811-9dad-11d1-80b4-00c04fd430c8");
const pid = (docId: string) => uuidv5(docId, NAMESPACE);

function point(docId: string, score: number, options: { metadata?: Record<string, unknown>; vector?: number[]; content?: string } = {}) {
  return {
    id: pid(docId), version: 1, score,
    payload: { pageContent: options.content ?? docId, metadata: options.metadata ?? {}, docId },
    ...(options.vector ? { vector: options.vector } : {})
  };
}
const ok = (result: unknown = { status: "completed" }): Reply => ({ json: { result, status: "ok", time: 0 } });

// This fake records the wire, not an imitation of Qdrant's search implementation.
function recorder(respond: (call: Call, index: number) => Reply | Promise<Reply> = () => ok()) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: String(init?.method), url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown>
    };
    calls.push(call);
    const reply = await respond(call, calls.length - 1);
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch, calls };
}
// Every search excludes points this store did not write: they carry no docId.
const GUARD = { is_empty: { key: "docId" } };
const searches = (calls: Call[]) => calls.filter(c => c.url.endsWith("/points/search"));
const route = (call: Call) => `${call.method} ${call.url.slice(URL_BASE.length)}`;

describe("QdrantVectorStore", () => {
  it("creates the collection once with size and distance, then upserts UUIDv5 points with payload", async () => {
    const module = await load();
    const { QdrantVectorStore, qdrantDocumentPointId } = module;
    const { fetch, calls } = recorder();
    const store: VectorStore = new QdrantVectorStore({ url: `${URL_BASE}/`, collectionName: COLLECTION, embedder: embedder(3, 4), fetch });
    expect(await store.addDocuments([doc("a", "alpha", { lang: "en" }), doc("b", "beta")])).toEqual(["a", "b"]);
    expect(await store.addDocuments([doc("ignored", "gamma")], { ids: ["c:猫"] })).toEqual(["c:猫"]);
    expect(calls.map(route)).toEqual(["PUT /collections/docs", "PUT /collections/docs/points?wait=true", "PUT /collections/docs/points?wait=true"]);
    expect(calls[0]!.body).toEqual({ vectors: { size: 2, distance: "Cosine" } });
    expect(calls[1]!.body).toEqual({ points: [
      { id: pid("a"), vector: [0.6, 0.8], payload: { pageContent: "alpha", metadata: { lang: "en" }, docId: "a" } },
      { id: pid("b"), vector: [0.6, 0.8], payload: { pageContent: "beta", metadata: {}, docId: "b" } }
    ] });
    expect((calls[2]!.body.points as { id: string }[])[0]!.id).toBe(pid("c:猫"));
    expect(qdrantDocumentPointId("a")).toBe(pid("a"));
    // @omega/memory exports its own qdrantPointId through the core root; this helper must not shadow it.
    expect(Object.hasOwn(module, "qdrantPointId")).toBe(false);
    expect(pid("a")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("keeps the last duplicate in its first position and returns one id per input", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder();
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect(await store.addDocuments([doc("x", "one"), doc("y"), doc("x", "two")])).toEqual(["x", "y", "x"]);
    expect(calls.map(route)).toEqual(["PUT /collections/docs/points?wait=true"]);
    expect((calls[0]!.body.points as { payload: { pageContent: string } }[]).map(p => p.payload.pageContent)).toEqual(["two", "y"]);
  });

  it("deletes by derived point ids and sends nothing for an empty request", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder();
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    await store.delete([]);
    expect(calls).toEqual([]);
    await store.delete(["a", "b", "a"]);
    expect(calls.map(route)).toEqual(["POST /collections/docs/points/delete?wait=true"]);
    expect(calls[0]!.body).toEqual({ points: [pid("a"), pid("b")] });
  });

  it("searches exactly by default with the unit query vector and payloads", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(call => call.url.endsWith("/search") ? ok([point("a", 0.9), point("b", 0.5)]) : ok());
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(3, 4), fetch, createCollection: false });
    expect(await store.similaritySearchWithScore("q", 2)).toEqual([[doc("a"), 0.9], [doc("b"), 0.5]]);
    expect(calls.map(route)).toEqual(["POST /collections/docs/points/search"]);
    expect(calls[0]!.body).toEqual({ vector: [0.6, 0.8], limit: 2, filter: { must_not: [GUARD] }, with_payload: true, with_vector: false, params: { exact: true } });
    expect(await store.similaritySearch("q", 0)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("opts into HNSW with exact: false and an optional hnsw_ef", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(() => ok([]));
    await new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false, exact: false }).similaritySearch("q");
    await new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false, exact: false, hnswEf: 128 }).similaritySearch("q");
    await new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false, hnswEf: 128 }).similaritySearch("q");
    expect(calls.map(c => c.body.params)).toEqual([{ exact: false }, { exact: false, hnsw_ef: 128 }, { exact: true }]);
  });

  it("compiles an equality record to a server-side must filter and returns exactly k", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(() => ok([point("a", 0.9, { metadata: { lang: "en", n: 2 } }), point("b", 0.8, { metadata: { lang: "en", n: 2 } })]));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect(await store.similaritySearch("q", 2, { lang: "en", n: 2 })).toEqual([doc("a", "a", { lang: "en", n: 2 }), doc("b", "b", { lang: "en", n: 2 })]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ limit: 2, filter: {
      must: [{ key: "metadata.lang", match: { value: "en" } }, { key: "metadata.n", match: { value: 2 } }], must_not: [GUARD]
    } });
  });

  it("rechecks equality strictly: array members, floats and null are filtered locally while paging", async () => {
    const { QdrantVectorStore } = await load();
    // Qdrant's match accepts an array containing the value; strict equality does not.
    const pages = [[point("arr", 0.9, { metadata: { tag: ["x"] } }), point("hit", 0.8, { metadata: { tag: "x" } })], [point("late", 0.7, { metadata: { tag: "x" } })]];
    const { fetch, calls } = recorder((_c, i) => ok(pages[i] ?? []));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect(await store.similaritySearch("q", 2, { tag: "x" })).toEqual([doc("hit", "hit", { tag: "x" }), doc("late", "late", { tag: "x" })]);
    expect(calls.map(c => [c.body.limit, c.body.offset])).toEqual([[2, undefined], [2, 2]]);
    const floats = recorder(() => ok([point("f", 0.5, { metadata: { score: 0.5, none: null } })]));
    const local = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch: floats.fetch, createCollection: false });
    expect(await local.similaritySearch("q", 1, { score: 0.5, none: null })).toEqual([doc("f", "f", { score: 0.5, none: null })]);
    expect(floats.calls[0]!.body.filter).toEqual({ must_not: [GUARD] });
    expect(floats.calls[0]!.body.limit).toBe(4);
    expect(await local.similaritySearch("q", 1, { nested: {} })).toEqual([]);
    expect(floats.calls).toHaveLength(1);
  });

  it("pages predicate filters with offset until k matches, then stops on a short page", async () => {
    const { QdrantVectorStore } = await load();
    const all = Array.from({ length: 10 }, (_, i) => point(i === 9 ? "match-9" : `reject-${i}`, 1 - i / 100));
    const { fetch, calls } = recorder(call => {
      const offset = (call.body.offset as number | undefined) ?? 0, limit = call.body.limit as number;
      return ok(all.slice(offset, offset + limit));
    });
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect((await store.similaritySearch("q", 1, d => d.id!.startsWith("match"))).map(d => d.id)).toEqual(["match-9"]);
    expect(calls.map(c => [c.body.limit, c.body.offset])).toEqual([[4, undefined], [4, 4], [4, 8]]);
    expect(await store.similaritySearch("q", 2, d => d.id === "absent")).toEqual([]);
    expect(calls.slice(3).map(c => c.body.offset)).toEqual([undefined, 8]);
  });

  it("passes the predicate a detached copy", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch } = recorder(() => ok([point("a", 1, { metadata: { n: 1 } })]));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    const [result] = await store.similaritySearch("q", 1, d => { d.metadata.n = 2; return true; });
    expect(result).toEqual(doc("a", "a", { n: 1 }));
  });

  it("uses fetchK candidates with vectors and balances relevance against redundancy for MMR", async () => {
    const { QdrantVectorStore } = await load();
    const near = [0.9, 0.1], cos = 0.9 / Math.hypot(0.9, 0.1);
    const { fetch, calls } = recorder(() => ok([point("best", 1, { vector: [1, 0] }), point("near", cos, { vector: near }), point("diverse", 0, { vector: [0, 1] })]));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    for (const [lambda, second] of [[0.2, "diverse"], [0.8, "near"]] as const) {
      expect(await store.maxMarginalRelevanceSearch("q", { k: 2, fetchK: 3, lambda })).toEqual([doc("best"), doc(second)]);
    }
    expect(calls.map(c => [c.body.limit, c.body.with_vector])).toEqual([[3, true], [3, true]]);
    expect(await store.maxMarginalRelevanceSearch("q", { k: 0 })).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it.each([
    { distance: "Cosine", vector: undefined, raw: 0.42, expected: 0.42 },
    { distance: "Cosine", vector: undefined, raw: 1.0000001, expected: 1 },
    { distance: "Euclid", vector: [3, 4], raw: 7.5, expected: 0.6 },
    { distance: "Dot", vector: [0, -2], raw: -2, expected: 0 },
    { distance: "Dot", vector: [-5, 0], raw: -5, expected: -1 }
  ] as const)("scores $distance hits as cosine similarity (raw $raw)", async ({ distance, vector, raw, expected }) => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(c => c.url.endsWith("/search") ? ok([point("a", raw, vector ? { vector: [...vector] } : {})]) : ok());
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(2, 0), fetch, distance });
    const [[, score]] = await store.similaritySearchWithScore("q", 1) as [Doc, number][];
    expect(score).toBeCloseTo(expected, 10);
    expect(calls[0]!.body).toEqual({ vectors: { size: 2, distance } });
    // Cosine sends the unit query; Euclid and Dot keep raw norms and ask for vectors to score.
    expect(calls[1]!.body).toMatchObject({ vector: distance === "Cosine" ? [1, 0] : [2, 0], with_vector: distance !== "Cosine" });
  });

  it("validates declared, batch and query dimensions before any request", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder();
    expect(() => new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, fetch, embedder: { ...embedder(1), dimensions: 0 } })).toThrow(TypeError);
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, fetch, embedder: { dimensions: 2, embedBatch: async (texts) => texts.map(s => s === "good" ? [1, 2] : [1]) } });
    await expect(store.addDocuments([doc("good"), doc("bad")])).rejects.toThrow(TypeError);
    await expect(store.similaritySearch("bad")).rejects.toThrow(TypeError);
    await expect(store.maxMarginalRelevanceSearch("bad", { k: 1 })).rejects.toThrow(TypeError);
    const short = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, fetch, embedder: { dimensions: 2, embedBatch: async () => [[1, 2]] } });
    await expect(short.addDocuments([doc("a"), doc("b")])).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it("tolerates an existing collection (409 or already exists) and does not recreate it", async () => {
    const { QdrantVectorStore } = await load();
    for (const reply of [{ status: 409, json: { status: { error: "Conflict" } } }, { status: 400, json: { status: { error: "Wrong input: Collection `docs` already exists!" } } }]) {
      const { fetch, calls } = recorder(call => call.method === "PUT" && call.url.endsWith("/docs") ? reply : ok([]));
      const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch });
      await store.addDocuments([doc("a")]);
      await store.similaritySearch("q");
      expect(calls.map(route)).toEqual(["PUT /collections/docs", "PUT /collections/docs/points?wait=true", "POST /collections/docs/points/search"]);
    }
  });

  it("fails creation on another status without its payload and retries on the next call", async () => {
    const { QdrantVectorStore, QdrantVectorStoreError } = await load();
    let first = true;
    const { fetch, calls } = recorder(call => {
      if (call.method === "PUT" && call.url.endsWith("/docs") && first) { first = false; return { status: 400, json: { status: { error: "PRIVATE_SERVER_DETAIL" } } }; }
      return ok();
    });
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch });
    const err: unknown = await store.addDocuments([doc("PRIVATE_DOC")]).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(QdrantVectorStoreError);
    expect(err).toMatchObject({ operation: "initialize", status: 400, code: "http_error" });
    expect(inspect(err, { showHidden: true })).not.toMatch(/PRIVATE_/);
    await store.addDocuments([doc("retry")]);
    expect(calls.map(route)).toEqual(["PUT /collections/docs", "PUT /collections/docs", "PUT /collections/docs/points?wait=true"]);
  });

  it("sends the API key only in the api-key header and never in error text", async () => {
    const { QdrantVectorStore } = await load();
    const key = "PRIVATE_qdrant_test_value";
    const failing = recorder(() => ({ status: 401, json: { status: { error: `bad key ${key}` } } }));
    const store = new QdrantVectorStore({ url: URL_BASE, apiKey: key, collectionName: COLLECTION, embedder: embedder(1, 0), fetch: failing.fetch, createCollection: false });
    const err: unknown = await store.similaritySearch("PRIVATE_QUERY").then(() => undefined, (e: unknown) => e);
    expect(failing.calls[0]!.headers["api-key"]).toBe(key);
    expect(inspect(store, { showHidden: true, depth: 10 })).not.toContain(key);
    expect(JSON.stringify(store)).not.toContain(key);
    expect(failing.calls[0]!.url).not.toContain(key);
    expect(JSON.stringify(failing.calls[0]!.body)).not.toContain(key);
    expect(err).toMatchObject({ name: "QdrantVectorStoreError", operation: "search", status: 401 });
    expect(err).not.toHaveProperty("cause");
    expect(inspect(err, { showHidden: true })).not.toMatch(/PRIVATE_|qdrant\.test/);
    const thrown = recorder(() => { throw new Error(`network ${key}`); });
    const network = new QdrantVectorStore({ url: URL_BASE, apiKey: key, collectionName: COLLECTION, embedder: embedder(1, 0), fetch: thrown.fetch, createCollection: false });
    const netErr: unknown = await network.delete(["a"]).then(() => undefined, (e: unknown) => e);
    expect(netErr).toMatchObject({ operation: "delete", code: "network_error" });
    expect(inspect(netErr, { showHidden: true })).not.toContain("PRIVATE_");
  });

  it.each([
    ["missing result", { status: "ok" }],
    ["non-array result", { result: "PRIVATE" }]
  ] as const)("rejects a %s with a payload-free invalid_response error", async (_label, json) => {
    const { QdrantVectorStore, QdrantVectorStoreError } = await load();
    const { fetch } = recorder(() => ({ json }));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    const err: unknown = await store.similaritySearch("q").then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(QdrantVectorStoreError);
    expect(err).toMatchObject({ code: "invalid_response" });
    expect(inspect(err, { showHidden: true })).not.toContain("PRIVATE");
  });

  it("skips points this store did not write and pages on to fill k", async () => {
    const { QdrantVectorStore } = await load();
    const foreign = [
      { id: 7, version: 0, score: 0.99, payload: { title: "written by another tool" } },
      { ...point("PRIVATE_ROW", 0.98), id: "00000000-0000-5000-8000-000000000000" },
      { ...point("meta", 0.97), payload: { docId: "meta", pageContent: "x", metadata: "PRIVATE" } },
      { ...point("score", 0.96), score: "PRIVATE" }
    ];
    const pages = [[...foreign, point("a", 0.9)], [point("b", 0.8)]];
    const { fetch, calls } = recorder((_c, i) => ok(pages[i] ?? []));
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect(await store.similaritySearch("q", 5)).toEqual([doc("a"), doc("b")]);
    expect(calls.map(c => [c.body.limit, c.body.offset])).toEqual([[5, undefined], [5, 5]]);
    expect(calls.every(c => JSON.stringify((c.body.filter as { must_not: unknown }).must_not) === JSON.stringify([GUARD]))).toBe(true);
  });

  it("upserts in ordered chunks of batchSize points (default 256)", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder();
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    const docs = Array.from({ length: 600 }, (_, i) => doc(`d${i}`));
    expect(await store.addDocuments(docs)).toEqual(docs.map(d => d.id));
    const upserts = calls.map(c => (c.body.points as { payload: { docId: string } }[]).map(p => p.payload.docId));
    expect(calls.map(route)).toEqual(Array(3).fill("PUT /collections/docs/points?wait=true"));
    expect(upserts.map(u => u.length)).toEqual([256, 256, 88]);
    expect(upserts.flat()).toEqual(docs.map(d => d.id));
    const small = recorder();
    const chunked = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch: small.fetch, createCollection: false, batchSize: 2 });
    await chunked.addDocuments([doc("x"), doc("y"), doc("x", "again"), doc("z")]);
    expect(small.calls.map(c => (c.body.points as { payload: { docId: string; pageContent: string } }[]).map(p => p.payload.pageContent)))
      .toEqual([["again", "y"], ["z"]]);
  });

  it("pages large unfiltered and MMR requests at no more than 1024 points", async () => {
    const { QdrantVectorStore } = await load();
    const all = Array.from({ length: 1500 }, (_, i) => point(`p${i}`, 1 - i / 10_000, { vector: [1, 0] }));
    const { fetch, calls } = recorder(call => {
      const offset = (call.body.offset as number | undefined) ?? 0;
      return ok(all.slice(offset, offset + (call.body.limit as number)));
    });
    const store = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false });
    expect(await store.similaritySearch("q", 2000)).toHaveLength(1500);
    expect(calls.map(c => [c.body.limit, c.body.offset])).toEqual([[1024, undefined], [1024, 1024]]);
    expect(await store.maxMarginalRelevanceSearch("q", { k: 1, fetchK: 1100 })).toEqual([doc("p0")]);
    expect(calls.slice(2).map(c => [c.body.limit, c.body.offset, c.body.with_vector])).toEqual([[1024, undefined, true], [1024, 1024, true]]);
  });

  it("honours an aborted signal and a timeout", async () => {
    const { QdrantVectorStore } = await load();
    const controller = new AbortController();
    controller.abort();
    const { fetch, calls } = recorder();
    const aborted = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch, createCollection: false, signal: controller.signal });
    await expect(aborted.similaritySearch("q")).rejects.toMatchObject({ code: "aborted", operation: "search" });
    expect(calls).toEqual([]);
    const hanging = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as typeof fetch;
    const slow = new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch: hanging, createCollection: false, timeoutMs: 20 });
    await expect(slow.similaritySearch("q")).rejects.toMatchObject({ code: "timeout", operation: "search" });
  });

  it("captures own fetch and embedder methods with their receivers", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(() => ok([]));
    const e: Embedder = { dimensions: 2, async embedBatch(this: Embedder, texts, kind) {
      expect(this).toBe(e);
      expect([texts, kind]).toEqual([["q"], "query"]);
      return [[1, 0]];
    } };
    expect(() => new QdrantVectorStore({ url: URL_BASE, collectionName: COLLECTION, fetch, embedder: Object.assign(Object.create(e) as Embedder, { dimensions: 2 }) })).toThrow(TypeError);
    const options = { url: URL_BASE, collectionName: COLLECTION, fetch, embedder: e, createCollection: false };
    const store = new QdrantVectorStore(options);
    e.embedBatch = async () => { throw new Error("replaced"); };
    options.fetch = (async () => { throw new Error("replaced"); }) as typeof fetch;
    expect(await store.similaritySearch("q")).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("rejects invalid options before any request and ignores inherited ones", async () => {
    const { QdrantVectorStore } = await load();
    const { fetch, calls } = recorder(() => ok([]));
    const base = { url: URL_BASE, collectionName: COLLECTION, embedder: embedder(1, 0), fetch };
    for (const bad of [{ url: "ftp://x" }, { url: "http://u:p@x" }, { url: `${URL_BASE}?a=1` }, { collectionName: "" }, { collectionName: "a/b" },
      { collectionName: "." }, { collectionName: ".." }, { distance: "cosine" }, { exact: "yes" }, { hnswEf: 0 }, { timeoutMs: -1 },
      { timeoutMs: 2_147_483_648 }, { apiKey: "" }, { createCollection: 1 }, { batchSize: 0 }, { batchSize: 1.5 }]) {
      expect(() => new QdrantVectorStore({ ...base, ...bad } as never)).toThrow(TypeError);
    }
    const inherited = Object.assign(Object.create({ exact: false, distance: "Dot" }) as object, base);
    await new QdrantVectorStore(inherited as never).similaritySearch("q");
    expect(calls.map(route)).toEqual(["PUT /collections/docs", "POST /collections/docs/points/search"]);
    expect(calls[0]!.body).toEqual({ vectors: { size: 2, distance: "Cosine" } });
    expect(calls[1]!.body.params).toEqual({ exact: true });
  });
});
