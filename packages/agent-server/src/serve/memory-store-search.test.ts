// Tests import only baseline modules; runtime RED/GREEN belongs to the cloud proof.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryEmbedder, MemoryEmbeddingKind } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ITEMS = "/studio/v1/store/items";
const SEARCH = `${ITEMS}/search`;
const NAMESPACES = "/studio/v1/store/namespaces";
let directory: string;
let sequence = 0;
const handles: AgentServerHandle[] = [];
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-store-search-")); });
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
async function serve(extra: Partial<AgentServerOptions> = {}, time = { now: 1_000 }) {
  const token = mintServeToken();
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token,
    storePath: path.join(directory, `store-${++sequence}.sqlite`), ...extra,
    memoryStore: { clock: () => time.now, ...extra.memoryStore } });
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(handle.url + route, { method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { call, put: async (namespace: string[], key: string, value: Record<string, unknown>, ttlSeconds?: number) => {
    expect((await call("PUT", ITEMS, { namespace, key, value, ttlSeconds })).status).toBe(200);
  } };
}
function fakeEmbedder() {
  const calls: Array<{ texts: readonly string[]; kind: MemoryEmbeddingKind | undefined }> = [];
  const vector = (text: string, kind?: MemoryEmbeddingKind) => kind === "query" || text.includes('"rank":2') ? [1, 0] : [0, 1];
  const embedder: MemoryEmbedder = { id: "store-search-test-v1",
    embed: (text, kind) => { calls.push({ texts: [text], kind }); return vector(text, kind); },
    embedMany: async (texts, kind) => {
      calls.push({ texts: [...texts], kind });
      return texts.map((text) => ({ vector: vector(text, kind) }));
    } };
  return { embedder, calls };
}
const keys = (answer: { body: any }) => answer.body.items.map((item: any) => item.key);

describe("store S2 search and namespaces", () => {
  it("S2 prefix boundaries return stored namespaces and preserve legacy exact scope", async () => {
    const served = await serve();
    for (const [namespace, key] of [[[], "root"], [["a"], "parent"], [["a", "b"], "child"],
      [["ab"], "boundary"], [["a.b"], "dotted"], [["a/b"], "slash"]] as Array<[string[], string]>) {
      await served.put(namespace, key, { key });
    }
    expect(keys(await served.call("POST", SEARCH, { namespace: ["a"] }))).toEqual(["parent"]);
    expect(keys(await served.call("POST", SEARCH, { namespace: [] }))).toEqual(["root"]);
    const result = await served.call("POST", SEARCH, { namespace_prefix: ["a"] });
    expect(result.status).toBe(200);
    expect(result.body.items.map((item: any) => [item.key, item.namespace])).toEqual([
      ["child", ["a", "b"]], ["parent", ["a"]]
    ]);
    expect(keys(await served.call("POST", SEARCH, { namespace_prefix: [] }))).toHaveLength(6);
    await served.put(["*", "child"], "literal-star", {});
    expect(keys(await served.call("POST", SEARCH, { namespace_prefix: ["*"] }))).toEqual(["literal-star"]);
    for (const body of [{ namespace: ["a"], namespace_prefix: [] }, { namespace_prefix: null },
      { namespace_prefix: "a" }, { namespace_prefix: [""] }, { namespace_prefix: Array(9).fill("a") }]) {
      expect((await served.call("POST", SEARCH, body)).status).toBe(400);
    }
  });

  it("S2 filters AND fields and operators with strict JSON equality and numeric comparisons", async () => {
    const served = await serve();
    await served.put(["n"], "a", { n: 1, tag: "x", nested: { b: [true, null], a: 1 }, array: [1, 2], nil: null });
    await served.put(["n"], "b", { n: 2, tag: "x" });
    await served.put(["n"], "c", { n: 3, tag: "y" });
    await served.put(["n"], "d", { n: "2", tag: "x" });
    await served.put(["n"], "e", { tag: "x" });
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ n: 2 }, ["b"]], [{ n: { $eq: 2 } }, ["b"]], [{ n: { $ne: 2 } }, ["a", "c", "d"]],
      [{ n: { $gt: 1 } }, ["b", "c"]], [{ n: { $gte: 2 } }, ["b", "c"]],
      [{ n: { $lt: 2 } }, ["a"]], [{ n: { $lte: 2 } }, ["a", "b"]],
      [{ n: { $gte: 1, $lt: 3 }, tag: "x" }, ["a", "b"]],
      [{ nested: { a: 1, b: [true, null] } }, ["a"]], [{ array: [1, 2], nil: null }, ["a"]],
      [{ array: { $eq: [1, 2] } }, ["a"]], [{ nested: { $eq: { a: 1, b: [true, null] } } }, ["a"]],
      [{ n: { $eq: "2" } }, ["d"]], [{ "nested.a": 1 }, []]
    ];
    for (const [filter, expected] of cases) {
      const result = await served.call("POST", SEARCH, { namespace: ["n"], filter });
      expect(result.status, JSON.stringify(filter)).toBe(200);
      expect(keys(result), JSON.stringify(filter)).toEqual(expected);
    }
  });

  it("STORE-NESTED-FILTER-SUBSET-SERVE: a nested object filter is a recursive subset, not a whole-object comparison", async () => {
    const served = await serve();
    await served.put(["n"], "k1", { n: { q: 1 } });
    await served.put(["n"], "k2", { n: { q: 3 } });
    await served.put(["n"], "k3", { n: { a: [1, 2] } });
    await served.put(["n"], "k4", { n: { q: 3, r: 1 } });
    await served.put(["n"], "k5", { n: { a: [1, 2, 3] } });
    await served.put(["n"], "k6", { n: {} });
    await served.put(["n"], "k7", { m: 1 });
    await served.put(["n"], "k8", { n: { q: null } });
    await served.put(["n"], "k9", { n: { deep: { x: [{ a: 1, b: 2 }, 5] } } });
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ n: { q: 3 } }, ["k2", "k4"]], [{ n: { q: 3, r: 1 } }, ["k4"]], [{ n: { a: [1, 2] } }, ["k3"]],
      [{ n: { a: [1, 2, 3] } }, ["k5"]], [{ n: { a: [2, 1] } }, []], [{ n: { a: [1] } }, []],
      [{ n: {} }, ["k1", "k2", "k3", "k4", "k5", "k6", "k8", "k9"]], [{ n: { zz: 1 } }, []],
      [{ n: { q: "3" } }, []], [{ n: { q: null } }, ["k8"]], [{ n: { q: true } }, []],
      [{ n: { deep: { x: [{ a: 1 }, 5] } } }, ["k9"]], [{ n: { deep: { x: [{ a: 1 }] } } }, []],
      [{ m: { q: 1 } }, []], [{ n: { q: 3 }, m: 1 }, []]
    ];
    for (const [filter, expected] of cases) {
      const result = await served.call("POST", SEARCH, { namespace: ["n"], filter });
      expect(result.status, JSON.stringify(filter)).toBe(200);
      expect(keys(result), JSON.stringify(filter)).toEqual(expected);
    }
    // $eq and $ne still compare the operand whole.
    expect(keys(await served.call("POST", SEARCH, { namespace: ["n"], filter: { n: { $eq: { q: 3 } } } }))).toEqual(["k2"]);
  });

  it("STORE-NESTED-FILTER-PAGE: limit and offset apply after a nested filter", async () => {
    const served = await serve();
    await served.put(["n"], "k2", { n: { q: 3 } });
    await served.put(["n"], "k3", { n: { q: 4 } });
    await served.put(["n"], "k4", { n: { q: 3, r: 1 } });
    const all = keys(await served.call("POST", SEARCH, { namespace: ["n"], filter: { n: { q: 3 } } }));
    expect(all).toEqual(["k2", "k4"]);
    for (const offset of [0, 1, 2]) {
      const result = await served.call("POST", SEARCH, { namespace: ["n"], filter: { n: { q: 3 } }, limit: 1, offset });
      expect(result.status).toBe(200);
      expect(keys(result)).toEqual(all.slice(offset, offset + 1));
    }
  });

  it("STORE-NESTED-FILTER-SHAPES: an operator below the field, a bad key, too deep or too wide a filter answer 400", async () => {
    const served = await serve();
    let deep: unknown = { a: 1 };
    for (let level = 0; level < 8; level++) deep = { a: deep };
    const wide = { n: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, 1])) };
    for (const filter of [{ n: { q: { $gt: 2 } } }, { n: { a: [{ $gt: 1 }] } }, { n: { "a b": 1 } }, { n: { "a.b": 1 } }, { n: deep }, wide]) {
      expect((await served.call("POST", SEARCH, { namespace_prefix: [], filter })).status, JSON.stringify(filter).slice(0, 80)).toBe(400);
    }
  });

  it("S2 rejects invalid filters and paging before embedding even for empty scopes", async () => {
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } });
    const invalidFilters = [null, [], "x", { n: { $wat: 1 } }, { n: { $gt: "1" } },
      { n: { $gt: null } }, { n: { $gte: true } }, { n: { $lt: [] } },
      { n: { $lte: {} } }, { n: { $eq: 1, plain: 1 } }];
    for (const filter of invalidFilters) {
      expect((await served.call("POST", SEARCH, { namespace_prefix: [], query: "q", filter })).status).toBe(400);
    }
    for (const offset of [-1, 0.5, "1", null, 9_007_199_254_740_992]) {
      expect((await served.call("POST", SEARCH, { namespace_prefix: [], offset })).status).toBe(400);
    }
    expect((await served.call("POST", SEARCH, '{"namespace_prefix":[],"filter":{"n":{"$gt":1e400}}}')).status).toBe(400);
    expect((await served.call("POST", SEARCH, { namespace_prefix: [], offset: Number.MAX_SAFE_INTEGER })).body.items).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("S2 uses own filter fields and keeps request objects prototype safe", async () => {
    const served = await serve();
    await served.put(["n"], "ordinary", { text: "ordinary" });
    await served.put(["n"], "own", JSON.parse('{"__proto__":{"flag":true},"constructor":"owned","toString":"own"}'));
    for (const filter of [JSON.parse('{"__proto__":{"flag":true}}'), { constructor: "owned" }, { toString: "own" }]) {
      expect(keys(await served.call("POST", SEARCH, { namespace: ["n"], filter }))).toEqual(["own"]);
    }
    expect(keys(await served.call("POST", SEARCH, { namespace: ["n"], filter: { constructor: { $ne: "owned" } } }))).toEqual([]);
    expect((await served.call("POST", SEARCH, '{"namespace_prefix":[],"__proto__":{"offset":1}}')).status).toBe(400);
  });

  it("S2 scopes filters and expires before embedding then pages after semantic ranking", async () => {
    const time = { now: 1_000 };
    const fake = fakeEmbedder();
    const served = await serve({ memoryStore: { embedder: fake.embedder } }, time);
    await served.put(["a"], "a-low", { keep: true, rank: 1 });
    await served.put(["a", "b"], "z-high", { keep: true, rank: 2 });
    await served.put(["a"], "hidden", { keep: false, rank: 2 });
    await served.put(["ab"], "outside", { keep: true, rank: 2 });
    await served.put(["a"], "expired", { keep: true, rank: 2 }, 1);
    time.now = 2_000;
    const request = { namespace_prefix: ["a"], filter: { keep: true }, query: "q", offset: 1, limit: 1 };
    const result = await served.call("POST", SEARCH, request);
    expect(result.status).toBe(200);
    expect(result.body.mode).toBe("semantic");
    expect(keys(result)).toEqual(["a-low"]);
    expect(fake.calls.filter((call) => call.kind === "document").flatMap((call) => call.texts)).toEqual([
      JSON.stringify({ keep: true, rank: 1 }), JSON.stringify({ keep: true, rank: 2 })
    ]);
    expect(fake.calls.filter((call) => call.kind === "query").flatMap((call) => call.texts)).toEqual(["q"]);
    expect(keys(await served.call("POST", SEARCH, { ...request, offset: 0 }))).toEqual(["z-high"]);
    fake.calls.length = 0;
    expect(keys(await served.call("POST", SEARCH, { ...request, filter: { keep: "missing" } }))).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("S2 preserves key ordering with deterministic namespace ties and lexical paging", async () => {
    const served = await serve();
    await served.put(["b"], "same", { text: "green" });
    await served.put(["a"], "same", { text: "green" });
    await served.put(["a"], "a-hidden", { text: "red" });
    const result = await served.call("POST", SEARCH, { namespace_prefix: [], query: "green", offset: 1, limit: 1 });
    expect(result.status).toBe(200);
    expect(result.body.items).toMatchObject([{ key: "same", namespace: ["b"], score: 1 }]);
    expect(keys(await served.call("POST", SEARCH, { namespace_prefix: [], offset: 1, limit: 1 }))).toEqual(["same"]);
  });

  it("S2 namespace listing matches full paths then truncates deduplicates sorts and pages", async () => {
    const time = { now: 1_000 };
    const served = await serve({}, time);
    for (const namespace of [[], ["a"], ["a", "x", "leaf"], ["a", "y", "leaf"], ["b", "x", "leaf"], ["ab", "leaf"], ["a", "x", "other"]]) {
      await served.put(namespace, "one", {});
      await served.put(namespace, "two", {});
    }
    await served.put(["expired"], "one", {}, 1);
    await served.put(["a"], "expired-sibling", {}, 1);
    time.now = 2_000;
    const all = await served.call("POST", NAMESPACES, {});
    expect(all.status).toBe(200);
    expect(all.body).toEqual([[], ["a"], ["a", "x", "leaf"], ["a", "x", "other"], ["a", "y", "leaf"], ["ab", "leaf"], ["b", "x", "leaf"]]);
    expect(all.body).not.toContainEqual(["expired"]);
    expect((await served.call("POST", NAMESPACES, { prefix: ["a", "*"], suffix: ["*", "leaf"], max_depth: 1 })).body).toEqual([["a"]]);
    expect((await served.call("POST", NAMESPACES, { prefix: ["a"], suffix: ["leaf"], max_depth: 2 })).body).toEqual([["a", "x"], ["a", "y"]]);
    expect((await served.call("POST", NAMESPACES, { suffix: ["leaf"], max_depth: 1, offset: 1, limit: 1 })).body).toEqual([["ab"]]);
    expect((await served.call("POST", NAMESPACES, { prefix: ["a", "*", "leaf", "too-deep"] })).body).toEqual([]);
    expect((await served.call("POST", NAMESPACES, { prefix: ["a*"], suffix: [] })).body).toEqual([]);
    expect((await served.call("POST", NAMESPACES, { prefix: [], suffix: [], offset: Number.MAX_SAFE_INTEGER })).body).toEqual([]);
  });

  it("S2 namespace listing validates bounds shapes and methods", async () => {
    const served = await serve();
    expect((await served.call("POST", NAMESPACES, {})).body).toEqual([]);
    for (const body of [{ prefix: null }, { prefix: "a" }, { suffix: [""] }, { prefix: Array(9).fill("a") },
      { suffix: ["é".repeat(65)] }, { max_depth: 0 }, { max_depth: 9 }, { max_depth: 1.5 },
      { max_depth: "1" }, { max_depth: null }, { limit: 0 }, { limit: 101 }, { offset: -1 },
      { offset: 1.5 }, { offset: null }, { offset: "1" }, { offset: 9_007_199_254_740_992 }, { namespace: [] }]) {
      expect((await served.call("POST", NAMESPACES, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await served.call("GET", NAMESPACES)).status).toBe(405);
    expect((await served.call("POST", NAMESPACES, { prefix: ["x".repeat(66_000)] })).status).toBe(413);
  });

  it("S2 namespace listing defaults to and caps at one hundred results", async () => {
    const served = await serve();
    for (let i = 0; i < 101; i++) await served.put([String(i).padStart(3, "0")], "one", {});
    const result = await served.call("POST", NAMESPACES, {});
    expect(result.status).toBe(200);
    expect(result.body).toHaveLength(100);
    expect(result.body[0]).toEqual(["000"]);
    expect(result.body[99]).toEqual(["099"]);
    expect((await served.call("POST", NAMESPACES, { offset: 100, limit: 100, max_depth: 8 })).body).toEqual([["100"]]);
    expect((await served.call("POST", SEARCH, { namespace_prefix: [], limit: 100 })).body.items).toHaveLength(100);
    expect((await served.call("POST", SEARCH, { namespace_prefix: [], limit: 101 })).status).toBe(400);
  });

  it("S2 authorizes both search routes before parsing or embedding", async () => {
    const fake = fakeEmbedder();
    const asked: string[] = [];
    let deny = false;
    const served = await serve({ memoryStore: { embedder: fake.embedder }, auth: { "*": (request) => {
      asked.push(`${request.resource}:${request.action}:${request.operationId}`);
      return deny ? { allow: false, status: 403, reason: "Store access refused." } : { allow: true };
    } } });
    await served.put(["n"], "one", { rank: 2 });
    deny = true;
    asked.length = 0;
    for (const route of [SEARCH, NAMESPACES]) {
      expect((await served.call("POST", route, "{")).status).toBe(403);
      expect((await served.call("POST", route, route === SEARCH ? { namespace_prefix: [], query: "q" } : {})).status).toBe(403);
    }
    expect(asked).toEqual(["store:search:searchStoreItems", "store:search:searchStoreItems",
      "store:search:listStoreNamespaces", "store:search:listStoreNamespaces"]);
    expect(fake.calls).toEqual([]);
  });

  it("S2 CONTROL legacy exact get put delete and list remain unchanged", async () => {
    const served = await serve();
    await served.put(["n"], "one", { text: "value" });
    await served.put(["n", "child"], "two", {});
    const route = `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(["n"]), key: "one" })}`;
    expect((await served.call("GET", route)).body.value).toEqual({ text: "value" });
    expect(keys(await served.call("POST", SEARCH, { namespace: ["n"] }))).toEqual(["one"]);
    expect((await served.call("DELETE", route)).body).toEqual({ deleted: true });
    expect((await served.call("GET", route)).status).toBe(404);
  });
});
