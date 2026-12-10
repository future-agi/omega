// The client's store (`client.store`): each method is checked against the `/studio/v1/store` route it stands for
// (method, path, query and body), and each refusal against the typed error it becomes. No server runs: a fake fetch
// records each request and answers it. A namespace goes in a GET or DELETE query as a JSON array, options the caller
// leaves out are not sent (and never as null), and nothing is retried.
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError, type RemoteAgentClient } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ITEMS = "/studio/v1/store/items";
const NS = ["people", "reader"];

interface Call {
  readonly url: string;
  readonly path: string;
  readonly route: string;
  readonly params: Array<[string, string]>;
  readonly method: string;
  readonly headers: Headers;
  readonly text: string | undefined;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`. */
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const parsed = new URL(url);
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const text = typeof init?.body === "string" ? init.body : undefined;
    const params: Array<[string, string]> = [];
    parsed.searchParams.forEach((value, name) => { params.push([name, value]); });
    const call: Call = {
      url,
      path,
      route: path.split("?")[0]!,
      params,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      text,
      body: text === undefined ? undefined : JSON.parse(text) as unknown,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** An item as the server shows it. */
const ITEM = {
  namespace: NS, key: "preference", value: { color: "blue", nested: { enabled: true } },
  expiresAt: null, created_at: "2026-11-12T10:00:00.000Z", updated_at: "2026-11-12T10:00:00.000Z"
};

describe("store: one request per operation", () => {
  it("putItem, getItem, deleteItem, searchItems and listNamespaces", async () => {
    const { calls, fetch } = recorder(() => json(200, ITEM));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.store.putItem(NS, "preference", { color: "blue" });
    await client.store.putItem(NS, "preference", { color: "blue" }, { ttlSeconds: 3600, index: ["color", "notes"] });
    await client.store.putItem(NS, "quiet", { color: "red" }, { index: false });
    await client.store.getItem(NS, "pref");
    await client.store.getItem(NS, "note 1/a", { refreshTtl: true });
    await client.store.getItem([], "pref", { refreshTtl: false });
    await client.store.deleteItem(NS, "pref");
    await client.store.searchItems(NS);
    await client.store.searchItems([], { filter: { n: { $gte: 2 }, color: "blue" }, query: "blue", limit: 5, offset: 0, refreshTtl: false });
    await client.store.listNamespaces();
    await client.store.listNamespaces({ prefix: ["a", "*"], suffix: ["leaf"], maxDepth: 2, limit: 10, offset: 0 });
    expect(calls.map((call) => [call.method, call.route, call.params, call.body])).toEqual([
      ["PUT", ITEMS, [], { namespace: NS, key: "preference", value: { color: "blue" } }],
      ["PUT", ITEMS, [], { namespace: NS, key: "preference", value: { color: "blue" }, ttlSeconds: 3600, index: ["color", "notes"] }],
      ["PUT", ITEMS, [], { namespace: NS, key: "quiet", value: { color: "red" }, index: false }],
      ["GET", ITEMS, [["namespace", "[\"people\",\"reader\"]"], ["key", "pref"]], undefined],
      ["GET", ITEMS, [["namespace", "[\"people\",\"reader\"]"], ["key", "note 1/a"], ["refresh_ttl", "true"]], undefined],
      ["GET", ITEMS, [["namespace", "[]"], ["key", "pref"], ["refresh_ttl", "false"]], undefined],
      ["DELETE", ITEMS, [["namespace", "[\"people\",\"reader\"]"], ["key", "pref"]], undefined],
      ["POST", `${ITEMS}/search`, [], { namespace_prefix: NS }],
      ["POST", `${ITEMS}/search`, [],
        { namespace_prefix: [], filter: { n: { $gte: 2 }, color: "blue" }, query: "blue", limit: 5, offset: 0, refresh_ttl: false }],
      ["POST", "/studio/v1/store/namespaces", [], {}],
      ["POST", "/studio/v1/store/namespaces", [], { prefix: ["a", "*"], suffix: ["leaf"], max_depth: 2, limit: 10, offset: 0 }]
    ]);
    expect(calls[3]!.url).toBe(`${BASE}${ITEMS}?namespace=%5B%22people%22%2C%22reader%22%5D&key=pref`);
    for (const call of calls) {
      const label = `${call.method} ${call.path}`;
      expect(call.headers.get("authorization"), label).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("accept"), label).toBe("application/json");
      expect(call.headers.get("content-type"), label).toBe(call.body === undefined ? null : "application/json");
      expect(call.headers.get("idempotency-key"), label).toBeNull();
      expect(call.headers.get("prefer"), label).toBeNull();
      expect(call.init?.credentials, label).toBe("omit");
      expect(call.init?.redirect, label).toBe("manual");
      expect(call.url, label).not.toContain(TOKEN);
    }
  });

  it("leaves out options that are not set and never sends null", async () => {
    const { calls, fetch } = recorder(() => json(200, ITEM));
    const client = connect(BASE, { token: TOKEN, fetch });
    const unset = { ttlSeconds: undefined, index: null } as never;
    await client.store.putItem(NS, "k", { a: 1 }, unset);
    await client.store.putItem(NS, "k", { a: 1 }, {});
    await client.store.getItem(NS, "k", { refreshTtl: null } as never);
    await client.store.getItem(NS, "k", {});
    await client.store.deleteItem(NS, "k", {});
    await client.store.searchItems(NS, { filter: null, query: undefined, limit: null, offset: undefined, refreshTtl: null } as never);
    await client.store.listNamespaces({ prefix: null, suffix: undefined, maxDepth: null, limit: undefined, offset: null } as never);
    expect(calls.map((call) => [call.method, call.params, call.body])).toEqual([
      ["PUT", [], { namespace: NS, key: "k", value: { a: 1 } }],
      ["PUT", [], { namespace: NS, key: "k", value: { a: 1 } }],
      ["GET", [["namespace", "[\"people\",\"reader\"]"], ["key", "k"]], undefined],
      ["GET", [["namespace", "[\"people\",\"reader\"]"], ["key", "k"]], undefined],
      ["DELETE", [["namespace", "[\"people\",\"reader\"]"], ["key", "k"]], undefined],
      ["POST", [], { namespace_prefix: NS }],
      ["POST", [], {}]
    ]);
    for (const call of calls) {
      expect(call.text ?? "", `${call.method} ${call.path}`).not.toContain("null");
      expect(call.path, `${call.method} ${call.path}`).not.toContain("null");
    }
  });

  it("refuses a namespace given as one string before sending anything", async () => {
    const { calls, fetch } = recorder(() => json(200, ITEM));
    const client = connect(BASE, { token: TOKEN, fetch });
    const bare = "people" as never;
    const attempts: Array<() => Promise<unknown>> = [
      () => client.store.putItem(bare, "k", { a: 1 }),
      () => client.store.getItem(bare, "k"),
      () => client.store.deleteItem(bare, "k"),
      () => client.store.searchItems(bare),
      () => client.store.listNamespaces({ prefix: bare }),
      () => client.store.listNamespaces({ suffix: bare })
    ];
    for (const attempt of attempts) {
      const refused = await refusal(attempt());
      expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
      expect(refused.message).toContain("namespace");
    }
    expect(calls).toHaveLength(0);
  });

  it("gives every item both camelCase timestamps, null where the server sent none", async () => {
    const bare = { namespace: NS, key: "bare", value: { a: 1 } };
    const onlyCreated = { ...bare, key: "one", created_at: "2026-11-01T00:00:00.000Z" };
    const { fetch } = recorder((call) => json(200, call.route.endsWith("/search") ? { mode: "lexical", items: [bare, onlyCreated] } : bare));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.store.getItem(NS, "bare")).toEqual({ ...bare, createdAt: null, updatedAt: null });
    const found = await client.store.searchItems(NS, {});
    expect(found.items).toEqual([{ ...bare, createdAt: null, updatedAt: null },
      { ...onlyCreated, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: null }]);
  });

  it("passes the server's answers through, with createdAt and updatedAt beside the stamps: an item, a delete, a search and a namespace list", async () => {
    const kept = { ...ITEM, expiresAt: 1_763_000_000_000 };
    const search = { mode: "lexical", items: [{ ...ITEM, score: 1 }, { ...ITEM, key: "second", score: 1 }] };
    const namespaces = [["a"], ["a", "x"]];
    const { fetch } = recorder((call) => {
      if (call.method === "DELETE") return json(200, { deleted: true });
      if (call.route === `${ITEMS}/search`) return json(200, search);
      if (call.route === "/studio/v1/store/namespaces") return json(200, namespaces);
      return json(200, kept);
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const stamped = { ...kept, createdAt: kept.created_at, updatedAt: kept.updated_at };
    expect(await client.store.putItem(NS, "preference", ITEM.value, { ttlSeconds: 60 })).toEqual(stamped);
    expect(await client.store.getItem(NS, "preference")).toEqual(stamped);
    expect(await client.store.deleteItem(NS, "preference")).toEqual({ deleted: true });
    expect(await client.store.searchItems(NS, { query: "blue" })).toEqual({
      ...search, items: search.items.map((item) => ({ ...item, createdAt: item.created_at, updatedAt: item.updated_at }))
    });
    expect(await client.store.listNamespaces()).toEqual(namespaces);
  });

  it("passes a caller's signal to every request, and a stopped request rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.init?.signal?.aborted === true) throw call.init.signal.reason;
      return json(200, ITEM);
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const signal = controller.signal;
    await client.store.putItem(NS, "k", { a: 1 }, { signal });
    await client.store.getItem(NS, "k", { signal });
    await client.store.deleteItem(NS, "k", { signal });
    await client.store.searchItems(NS, { signal });
    await client.store.listNamespaces({ signal });
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.init?.signal, `${call.method} ${call.path}`).toBe(signal);
      expect(call.text ?? "", `${call.method} ${call.path}`).not.toContain("signal");
    }
    controller.abort(new Error("stopped by the caller"));
    await expect(client.store.getItem(NS, "k", { signal })).rejects.toThrow("stopped by the caller");
  });
});

describe("store: refusals", () => {
  const cases: Array<[string, number, Record<string, unknown>, (client: RemoteAgentClient) => Promise<unknown>]> = [
    ["an item that is not there", 404,
      { code: "not_found", message: "No live item has this namespace and key." },
      (client) => client.store.getItem(NS, "missing")],
    ["a delete of an item already gone", 404,
      { code: "not_found", message: "No live item has this namespace and key." },
      (client) => client.store.deleteItem(NS, "missing")],
    ["a TTL the store does not take", 400,
      { code: "invalid_request", message: "TTL must be null or 1 to 31536000 whole seconds." },
      (client) => client.store.putItem(NS, "k", { a: 1 }, { ttlSeconds: 31_536_001 })],
    ["a put larger than the store takes", 413,
      { code: "body_too_large", message: "Request exceeds 65536 bytes." },
      (client) => client.store.putItem(NS, "k", { text: "x".repeat(70_000) })],
    ["a search the store's policy refuses", 403,
      { code: "forbidden", message: "Store access refused." },
      (client) => client.store.searchItems(NS, { query: "q" })],
    ["a semantic search without embeddings", 503,
      { code: "embedding_unavailable", message: "Semantic embeddings are unavailable; no semantic results were returned." },
      (client) => client.store.searchItems(NS, { query: "canine companion" })],
    ["a namespace list with a depth the store does not take", 400,
      { code: "invalid_request", message: "max_depth must be an integer from 1 to 8." },
      (client) => client.store.listNamespaces({ maxDepth: 9 })],
    ["a server failure on put", 500,
      { code: "server_error", message: "The memory store request failed on this server." },
      (client) => client.store.putItem(NS, "k", { a: 1 })]
  ];

  it.each(cases)("%s is a RemoteAgentError with the server's status and code, sent once", async (_label, status, error, call) => {
    const { calls, fetch } = recorder(() => json(status, { error }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(call(client));
    expect([refused.status, refused.code]).toEqual([status, error.code]);
    expect(refused.message).toContain(String(error.message));
    expect(isRemoteAgentError(refused, String(error.code))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("a proxy's 503 is refused, not retried", async () => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(client.store.putItem(NS, "k", { a: 1 }));
    expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it("a server that cannot be reached is a network_error with no status, sent once", async () => {
    let sent = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { sent += 1; throw new TypeError("fetch failed"); } });
    const offline = await refusal(client.store.searchItems(NS));
    expect([offline.status, offline.code]).toEqual([null, "network_error"]);
    expect(sent).toBe(1);
  });

  it("no refusal carries the token", async () => {
    const needle = "synthetic-store-token";
    const { fetch } = recorder(() => json(400, { error: { code: "invalid_request", message: `bad ${needle}`, details: { echo: needle } } }));
    const client = connect(BASE, { token: needle, fetch });
    const refused = await refusal(client.store.putItem(NS, "k", { a: 1 }));
    for (const text of [refused.message, JSON.stringify(refused), JSON.stringify(refused.details ?? null)]) expect(text).not.toContain(needle);
  });
});
