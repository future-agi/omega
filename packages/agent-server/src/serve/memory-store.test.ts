// Behavioral RED imports only existing modules: the baseline collects and answers 404.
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
const NS = ["people", "reader"];
let directory: string;
let sequence = 0;
const handles: AgentServerHandle[] = [];
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-serve-store-")); });
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });
const storePath = () => path.join(directory, `store-${++sequence}.sqlite`);
const itemUrl = (namespace: string[], key: string) => `${ITEMS}?${new URLSearchParams({ namespace: JSON.stringify(namespace), key })}`;

// Structural extension keeps this test compilable against M2, before the host option exists.
type HostOptions = Partial<AgentServerOptions> & { memoryStore?: { clock?: () => number; embedder?: MemoryEmbedder } };
async function serve(location: string, time = { now: 1_000 }, extra: HostOptions = {}) {
  const token = mintServeToken();
  const options = { projectPath: FIXTURE, port: 0, token, storePath: location, ...extra,
    memoryStore: { clock: () => time.now, ...extra.memoryStore } };
  const handle = await startAgentServer(options);
  handles.push(handle);
  return {
    handle,
    async call(method: string, route: string, body?: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(handle.url + route, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
      });
      const text = await response.text();
      let parsed: any;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      return { status: response.status, body: parsed };
    }
  };
}

function fakeEmbedder() {
  const calls: Array<{ texts: readonly string[]; kind: MemoryEmbeddingKind | undefined }> = [];
  const vector = (text: string, kind?: MemoryEmbeddingKind) => kind === "query" || text.includes("rescue hound") ? [1, 0] : [0, 1];
  const embedder: MemoryEmbedder = {
    id: "deterministic-store-test-v1",
    embed: (text, kind) => { calls.push({ texts: [text], kind }); return vector(text, kind); },
    embedMany: async (texts, kind) => { calls.push({ texts: [...texts], kind }); return texts.map((text) => ({ vector: vector(text, kind) })); }
  };
  return { embedder, calls };
}

const put = (namespace: string[], key: string, value: Record<string, unknown>, ttlSeconds?: number | null) =>
  ({ namespace, key, value, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) });

describe("deployed memory store", () => {
  it("persists atomic keyed upserts and explicit deletion across restart", async () => {
    const location = storePath();
    const first = await serve(location);
    const initial = await first.call("PUT", ITEMS, put(NS, "preference", { color: "blue", nested: { enabled: true } }));
    expect(initial.status).toBe(200);
    expect(initial.body).toEqual({ namespace: NS, key: "preference", value: { color: "blue", nested: { enabled: true } }, expiresAt: null, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:01.000Z" });
    expect((await first.call("PUT", ITEMS, put(NS, "preference", { color: "green" }))).status).toBe(200);
    expect((await first.call("GET", itemUrl(NS, "preference"))).body.value).toEqual({ color: "green" });
    const updates = await Promise.all([1, 2, 3].map((revision) => first.call("PUT", ITEMS, put(NS, "contended", { revision }))));
    expect(updates.map((answer) => answer.status)).toEqual([200, 200, 200]);
    const listed = await first.call("POST", SEARCH, { namespace: NS });
    expect(listed.body.items.filter((item: any) => item.key === "contended")).toHaveLength(1);
    expect([1, 2, 3]).toContain(listed.body.items.find((item: any) => item.key === "contended").value.revision);
    await first.handle.close();
    const second = await serve(location);
    expect((await second.call("GET", itemUrl(NS, "preference"))).body.value).toEqual({ color: "green" });
    expect((await second.call("DELETE", itemUrl(NS, "preference"))).body).toEqual({ deleted: true });
    expect((await second.call("DELETE", itemUrl(NS, "preference"))).status).toBe(404);
    await second.handle.close();
    const third = await serve(location);
    expect((await third.call("GET", itemUrl(NS, "preference"))).status).toBe(404);
    expect((await third.call("GET", itemUrl(NS, "contended"))).status).toBe(200);
  });

  it("isolates collision-prone namespaces and ranks lexical matches before limiting", async () => {
    const served = await serve(storePath());
    const namespaces = [["a.b"], ["a", "b"], ["a/b"], ["a", "b/c"], ["a/b", "c"], []];
    const key = "key' OR 1=1 --";
    for (const [index, namespace] of namespaces.entries()) {
      expect((await served.call("PUT", ITEMS, put(namespace, key, { index, note: "outside" }))).status).toBe(200);
    }
    for (const [index, namespace] of namespaces.entries()) {
      expect((await served.call("GET", itemUrl(namespace, key))).body.value.index).toBe(index);
    }
    await served.call("PUT", ITEMS, put(NS, "a-distractor", { text: "weather" }));
    await served.call("PUT", ITEMS, put(NS, "z-relevant", { text: "A GREEN bicycle" }));
    const result = await served.call("POST", SEARCH, { namespace: NS, query: "green", limit: 1 });
    expect(result.body).toMatchObject({ mode: "lexical", items: [{ namespace: NS, key: "z-relevant", score: 1 }] });
    expect(result.body.items).toHaveLength(1);
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "absent" })).body.items).toEqual([]);
    expect((await served.call("DELETE", itemUrl(namespaces[0]!, key))).status).toBe(200);
    expect((await served.call("GET", itemUrl(namespaces[1]!, key))).status).toBe(200);
    const listed = await served.call("POST", SEARCH, { namespace: NS });
    expect(listed.body.mode).toBe("list");
    expect(listed.body.items.map((item: any) => item.key)).toEqual(["a-distractor", "z-relevant"]);
    expect(listed.body.items.every((item: any) => item.score === null)).toBe(true);
  });

  it("expires at the TTL boundary, renews only on put and preserves expiry across restart", async () => {
    const location = storePath();
    const time = { now: 1_000 };
    const first = await serve(location, time);
    expect((await first.call("PUT", ITEMS, put(NS, "renewed", { text: "green" }, 2))).body.expiresAt).toBe(3_000);
    await first.call("PUT", ITEMS, put(NS, "expired", { text: "green" }, 1));
    await first.call("PUT", ITEMS, put(NS, "persistent", { text: "green" }, 1));
    time.now = 2_000;
    expect((await first.call("GET", itemUrl(NS, "renewed"))).body.expiresAt).toBe(3_000);
    expect((await first.call("PUT", ITEMS, put(NS, "renewed", { text: "green" }, 2))).body.expiresAt).toBe(4_000);
    expect((await first.call("PUT", ITEMS, put(NS, "persistent", { text: "green" }))).body.expiresAt).toBeNull();
    expect((await first.call("GET", itemUrl(NS, "expired"))).status).toBe(404);
    await first.handle.close();
    time.now = 4_000;
    const second = await serve(location, time);
    expect((await second.call("GET", itemUrl(NS, "renewed"))).status).toBe(404);
    const result = await second.call("POST", SEARCH, { namespace: NS, query: "green", limit: 1 });
    expect(result.body.items.map((item: any) => item.key)).toEqual(["persistent"]);
    expect((await second.call("DELETE", itemUrl(NS, "expired"))).status).toBe(404);
    await second.call("PUT", ITEMS, put(NS, "renewed", { text: "new" }, null));
    expect((await second.call("GET", itemUrl(NS, "renewed"))).body.expiresAt).toBeNull();
  });

  it("ranks semantic paraphrases with query/document kinds and never embeds hidden or expired rows", async () => {
    const location = storePath();
    const time = { now: 1_000 };
    const fake = fakeEmbedder();
    const first = await serve(location, time, { memoryStore: { embedder: fake.embedder } });
    expect((await first.call("PUT", ITEMS, put(NS, "z-pet", { text: "rescue hound" }))).status).toBe(200);
    await first.call("PUT", ITEMS, put(NS, "a-distractor", { text: "canine companion newsletter" }));
    await first.call("PUT", ITEMS, put(NS, "expired", { text: "expired private sentence" }, 1));
    await first.call("PUT", ITEMS, put(["elsewhere"], "secret", { text: "other private sentence" }));
    time.now = 2_000;
    await first.call("GET", itemUrl(NS, "z-pet"));
    expect((await first.call("POST", SEARCH, { namespace: NS })).body.mode).toBe("list");
    expect((await first.call("POST", SEARCH, { namespace: NS, query: "  " })).body.mode).toBe("list");
    expect(fake.calls).toEqual([]);
    const result = await first.call("POST", SEARCH, { namespace: NS, query: "canine companion", limit: 1 });
    expect(result.body.mode).toBe("semantic");
    expect(result.body.items).toHaveLength(1);
    expect(result.body.items[0]).toMatchObject({ key: "z-pet", score: 1 });
    expect(fake.calls.filter((call) => call.kind === "query").flatMap((call) => call.texts)).toEqual(["canine companion"]);
    expect(fake.calls.filter((call) => call.kind === "document").flatMap((call) => call.texts)).toEqual([
      JSON.stringify({ text: "canine companion newsletter" }), JSON.stringify({ text: "rescue hound" })
    ]);
    const callCount = fake.calls.length;
    expect((await first.call("POST", SEARCH, { namespace: ["empty"], query: "anything" })).body.items).toEqual([]);
    expect(fake.calls).toHaveLength(callCount);
    await first.handle.close();
    const replacement = fakeEmbedder();
    const second = await serve(location, time, { memoryStore: { embedder: { ...replacement.embedder, id: "different-space-v2" } } });
    expect((await second.call("POST", SEARCH, { namespace: NS, query: "canine companion", limit: 1 })).body.items[0].key).toBe("z-pet");
    expect(replacement.calls.filter((call) => call.kind === "document")).toHaveLength(1);
  });

  it("rejects degraded, unusable or changing-space embeddings without caching them", async () => {
    let mode = "valid";
    let identity = "test-space";
    const embedder: MemoryEmbedder = {
      get id() { return identity; },
      embed: () => [0, 0],
      embedMany: async (texts, kind) => {
        if (mode === "throws") throw new Error("synthetic provider failure");
        if (mode === "identity" && kind === "document") identity = "changed-space";
        if (mode === "wrong-count") return [];
        return texts.map(() => ({
          vector: mode === "empty" ? [] : mode === "zero" ? [0, 0] : mode === "nonfinite" ? [NaN, 1] :
            mode === "overflow" ? [Number.MAX_VALUE, 1] : mode === "dimension" && kind === "document" ? [1, 0, 0] : [1, 0],
          ...(mode === "degraded" && kind === "document" ? { degraded: true } : {})
        }));
      }
    };
    const served = await serve(storePath(), undefined, { memoryStore: { embedder } });
    expect((await served.call("PUT", ITEMS, put(NS, "row", { text: "fact" }))).status).toBe(200);
    for (const invalid of ["degraded", "empty", "zero", "dimension", "nonfinite", "overflow", "identity", "throws", "wrong-count"]) {
      mode = invalid;
      identity = "test-space";
      const answer = await served.call("POST", SEARCH, { namespace: NS, query: "question" });
      expect(answer.status, invalid).toBe(503);
      expect(answer.body.error.code, invalid).toBe("embedding_unavailable");
      expect(answer.body.items).toBeUndefined();
    }
    mode = "valid";
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "question" })).body).toMatchObject({ mode: "semantic", items: [{ key: "row", score: 1 }] });
    expect((await served.call("GET", itemUrl(NS, "row"))).body.value).toEqual({ text: "fact" });
  });

  it("checks bearer and origin before auth and denies every store action before side effects", async () => {
    const fake = fakeEmbedder();
    const asked: string[] = [];
    let deny = false;
    const served = await serve(storePath(), undefined, {
      memoryStore: { embedder: fake.embedder },
      auth: { "*": (request) => {
        asked.push(`${request.resource}:${request.action}:${request.operationId}`);
        return deny ? { allow: false, status: request.action === "delete" ? 404 : 403, reason: "Store access refused." } : { allow: true };
      } }
    });
    expect((await served.call("PUT", ITEMS, put(NS, "row", { text: "original" }))).status).toBe(200);
    asked.length = 0;
    deny = true;
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "x" }, { authorization: "" })).status).toBe(401);
    expect((await served.call("PUT", ITEMS, put(NS, "row", { text: "wrong token" }), { authorization: `Bearer ${mintServeToken()}` })).status).toBe(401);
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "x" }, { origin: "https://untrusted.invalid" })).status).toBe(403);
    expect(asked).toEqual([]);
    expect((await served.call("GET", itemUrl(NS, "row"))).status).toBe(403);
    expect((await served.call("PUT", ITEMS, "{")).status).toBe(403);
    expect((await served.call("DELETE", itemUrl(NS, "row"))).status).toBe(404);
    expect((await served.call("POST", SEARCH, { namespace: NS, query: "x" })).status).toBe(403);
    expect(asked).toEqual(["store:read:getStoreItem", "store:update:putStoreItem", "store:delete:deleteStoreItem", "store:search:searchStoreItems"]);
    expect(fake.calls).toEqual([]);
    deny = false;
    expect((await served.call("GET", itemUrl(NS, "row"))).body.value).toEqual({ text: "original" });
  });

  it.each(["GET", "DELETE"])("rejects a missing namespace in %s query data", async (method) => {
    const served = await serve(storePath());
    const answer = await served.call(method, `${ITEMS}?key=ordinary`);
    expect(answer.status).toBe(400);
    expect(answer.body.error.code).toBe("invalid_request");
    expect((await served.call("POST", SEARCH, { namespace: [] })).body.items).toEqual([]);
  });

  it.each(["PUT", "POST"])("rejects a missing namespace in %s body data", async (method) => {
    const served = await serve(storePath());
    const answer = await served.call(method, method === "PUT" ? ITEMS : SEARCH,
      method === "PUT" ? { key: "ordinary", value: {} } : { query: "ordinary" });
    expect(answer.status).toBe(400);
    expect(answer.body.error.code).toBe("invalid_request");
    expect((await served.call("POST", SEARCH, { namespace: [] })).body.items).toEqual([]);
  });

  it("preserves an explicit empty namespace across body and query operations", async () => {
    const served = await serve(storePath());
    const value = { note: "ordinary" };
    expect((await served.call("PUT", ITEMS, put([], "ordinary", value))).body)
      .toEqual({ namespace: [], key: "ordinary", value, expiresAt: null, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:01.000Z" });
    expect((await served.call("GET", itemUrl([], "ordinary"))).body)
      .toEqual({ namespace: [], key: "ordinary", value, expiresAt: null, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:01.000Z" });
    expect((await served.call("POST", SEARCH, { namespace: [] })).body.items)
      .toEqual([{ namespace: [], key: "ordinary", value, expiresAt: null, created_at: "1970-01-01T00:00:01.000Z", updated_at: "1970-01-01T00:00:01.000Z", score: null }]);
    expect((await served.call("DELETE", itemUrl([], "ordinary"))).body).toEqual({ deleted: true });
  });

  it("validates JSON shapes, field allowlists, namespace/key/query lengths and result bounds", async () => {
    const served = await serve(storePath());
    const valid = put(NS, "key", { text: "hello" });
    const invalidPuts = ["{", [], null, { ...valid, namespace: "joined" }, { ...valid, namespace: [""] },
      { ...valid, namespace: Array(9).fill("part") }, { ...valid, namespace: ["é".repeat(65)] },
      { ...valid, key: "" }, { ...valid, key: "é".repeat(129) }, { ...valid, value: [] }, { ...valid, value: null },
      { ...valid, ttlSeconds: 0 }, { ...valid, ttlSeconds: -1 }, { ...valid, ttlSeconds: 1.5 }, { ...valid, ttlSeconds: 31_536_001 },
      { ...valid, embedder: { id: "http-config-is-not-host-config" } }];
    for (const body of invalidPuts) expect((await served.call("PUT", ITEMS, body)).status, JSON.stringify(body)).toBe(400);
    for (const body of [{ namespace: NS, limit: 0 }, { namespace: NS, limit: 101 }, { namespace: NS, limit: 1.5 },
      { namespace: NS, query: 3 }, { namespace: NS, query: "é".repeat(1_025) }, { namespace: NS, ttlSeconds: 1 }]) {
      expect((await served.call("POST", SEARCH, body)).status).toBe(400);
    }
    expect((await served.call("GET", `${ITEMS}?namespace=not-json&key=x`)).status).toBe(400);
    expect((await served.call("GET", `${ITEMS}?namespace=[]`)).status).toBe(400);
    expect((await served.call("GET", `${itemUrl(NS, "x")}&key=y`)).status).toBe(400);
    expect((await served.call("POST", ITEMS, valid)).status).toBe(405);
    expect((await served.call("GET", SEARCH)).status).toBe(405);
    expect((await served.call("GET", "/studio/v1/store/unknown")).status).toBe(404);
    expect((await served.call("POST", SEARCH, { namespace: NS })).body.items).toEqual([]);
    expect((await served.call("PUT", ITEMS, put(["é".repeat(64)], "é".repeat(128), {}))).status).toBe(200);
    expect((await served.call("POST", SEARCH, { namespace: NS, limit: 100 })).status).toBe(200);
  });

  it("bounds request bytes and URL bytes without storing oversized input", async () => {
    const served = await serve(storePath());
    expect((await served.call("PUT", ITEMS, put(NS, "too-large", { text: "é".repeat(33_000) }))).status).toBe(413);
    expect((await served.call("GET", `${ITEMS}?namespace=[]&key=${"x".repeat(8_200)}`)).status).toBe(413);
    expect((await served.call("GET", itemUrl(NS, "too-large"))).status).toBe(404);
    expect((await served.call("POST", SEARCH, { namespace: NS })).body.items).toEqual([]);
  });

  it("keeps embedder configuration per server and removes rows expiring during semantic search", async () => {
    const time = { now: 1_000 };
    const fake = fakeEmbedder();
    const semantic = await serve(storePath(), time, { memoryStore: { embedder: fake.embedder } });
    const plain = await serve(storePath(), time);
    for (const served of [semantic, plain]) {
      expect((await served.call("PUT", ITEMS, put(NS, "pet", { text: "rescue hound" }))).status).toBe(200);
    }
    expect((await plain.call("POST", SEARCH, { namespace: NS, query: "canine companion" })).body).toEqual({ mode: "lexical", items: [] });
    expect(fake.calls).toEqual([]);
    expect((await semantic.call("POST", SEARCH, { namespace: NS, query: "canine companion" })).body.mode).toBe("semantic");
    const advancing: MemoryEmbedder = {
      embed: () => [1, 0],
      embedMany: async (texts, kind) => {
        if (kind === "query") time.now = 2_000;
        return texts.map(() => ({ vector: [1, 0] }));
      }
    };
    time.now = 1_000;
    const expires = await serve(storePath(), time, { memoryStore: { embedder: advancing } });
    expect((await expires.call("PUT", ITEMS, put(NS, "gone", { text: "fact" }, 1))).status).toBe(200);
    expect((await expires.call("POST", SEARCH, { namespace: NS, query: "question" })).body.items).toEqual([]);
  });
});

describe("what the authorization handlers are shown of a Store operation", () => {
  const seen: Array<{ operationId: string; storeTarget: unknown }> = [];
  const only = (first: string): HostOptions => ({ auth: { store: (request) => {
    seen.push({ operationId: request.operationId, storeTarget: request.storeTarget });
    return request.storeTarget?.namespace[0] === first ? { allow: true } : { allow: false, status: 403, reason: "no" };
  } } });

  it("shows the namespace and the key that the operation uses, and a handler that checks them keeps the others out", async () => {
    seen.length = 0;
    const location = storePath();
    const open = await serve(location);
    expect((await open.call("PUT", ITEMS, put(["bob", "prefs"], "color", { text: "blue" }))).status).toBe(200);
    await handles.pop()!.close();
    const served = await serve(location, undefined, only("alice"));
    expect((await served.call("PUT", ITEMS, put(["alice", "prefs"], "color", { text: "teal" }))).status).toBe(200);
    expect((await served.call("GET", itemUrl(["alice", "prefs"], "color"))).body.value).toEqual({ text: "teal" });
    expect((await served.call("POST", SEARCH, { namespace_prefix: ["alice"] })).body.items).toHaveLength(1);
    expect((await served.call("POST", "/studio/v1/store/namespaces", { prefix: ["alice"] })).body).toEqual([["alice", "prefs"]]);
    expect(seen).toEqual([
      { operationId: "putStoreItem", storeTarget: { namespace: ["alice", "prefs"], key: "color" } },
      { operationId: "getStoreItem", storeTarget: { namespace: ["alice", "prefs"], key: "color" } },
      { operationId: "searchStoreItems", storeTarget: { namespace: ["alice"] } },
      { operationId: "listStoreNamespaces", storeTarget: { namespace: ["alice"] } }
    ]);
    // Another's item, the whole Store and a listing over any label are refused, and nothing was written or read.
    const refused = [
      await served.call("GET", itemUrl(["bob", "prefs"], "color")), await served.call("DELETE", itemUrl(["bob", "prefs"], "color")),
      await served.call("PUT", ITEMS, put(["bob", "prefs"], "color", { text: "taken" })),
      await served.call("POST", SEARCH, { namespace_prefix: [] }), await served.call("POST", SEARCH, { namespace: ["bob", "prefs"] }),
      await served.call("POST", "/studio/v1/store/namespaces", {}), await served.call("POST", "/studio/v1/store/namespaces", { prefix: ["*"] })
    ];
    for (const answer of refused) {
      expect(answer.status).toBe(403);
      expect(JSON.stringify(answer.body)).not.toMatch(/blue|bob/);
    }
    await handles.pop()!.close();
    const again = await serve(location);
    expect((await again.call("GET", itemUrl(["bob", "prefs"], "color"))).body.value).toEqual({ text: "blue" });
  });

  it("answers a caller whom the handler refuses alike, whatever the request holds, and names a malformed one only to the others", async () => {
    const malformed: ReadonlyArray<readonly [string, string, unknown?]> = [
      ["PUT", ITEMS, "{"], ["PUT", ITEMS, { namespace: "alice", key: "k", value: {} }], ["PUT", ITEMS, { namespace: ["alice"], value: {} }],
      ["GET", `${ITEMS}?namespace=alice&key=k`], ["POST", SEARCH, { namespace_prefix: ["a", ""] }]
    ];
    const denying = await serve(storePath(), undefined, { auth: { store: () => ({ allow: false, status: 403, reason: "no" }) } });
    const plain = await denying.call("GET", itemUrl(["alice"], "k"));
    for (const [method, route, body] of malformed) expect(await denying.call(method, route, body), `${method} ${JSON.stringify(body)}`).toEqual(plain);
    seen.length = 0;
    const allowing = await serve(storePath(), undefined, { auth: { store: (request) => { seen.push({ operationId: request.operationId, storeTarget: request.storeTarget }); return { allow: true }; } } });
    for (const [method, route, body] of malformed) expect((await allowing.call(method, route, body)).status, `${method} ${JSON.stringify(body)}`).toBe(400);
    expect(seen.map((item) => item.storeTarget)).toEqual(malformed.map(() => undefined));
  });
});
