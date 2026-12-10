// Deterministic JSON transport checks for the read-only Store namespace listing and single-item get, not real-SDK or
// Studio proof (the Python runner test_langgraph_store_reads.py is). BASE must collect and fail named assertions,
// not imports/typechecking of missing exports.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import * as protocol from "./protocol.js";

type NamespacesRequest = { entryId: string; prefix?: readonly string[]; suffix?: readonly string[]; maxDepth?: number; limit: number; offset: number };
type NamespacesResult = { status: "ok"; namespaces: string[][] } | { status: "unsupported" | "too-large" | "invalid" | "failed" };
type ItemRequest = { entryId: string; namespace: readonly string[]; key: string };
type Item = { namespace: string[]; key: string; value: unknown };
type ItemResult = { status: "ok"; item: Item } | { status: "not-found" | "unsupported" | "too-large" | "invalid" | "failed" };
type List = (request: NamespacesRequest, timeoutMs?: number) => Promise<NamespacesResult>;
type Get = (request: ItemRequest, timeoutMs?: number) => Promise<ItemResult>;
const connection = { port: 12345, token: "fixture-token" };
const listing: NamespacesRequest = { entryId: "chosen", prefix: ["prefs"], suffix: ["user-a"], maxDepth: 2, limit: 10, offset: 1 };
const getting: ItemRequest = { entryId: "chosen", namespace: ["prefs", "user-a"], key: "match" };
const item: Item = { namespace: ["prefs", "user-a"], key: "match", value: { favorite: "blue" } };

function operation<T>(client: BridgeClient, name: "listStoreNamespaces" | "getStoreItem"): T {
  const method = (client as unknown as Record<string, unknown>)[name];
  expect(method, `R43-STORE: expose the typed read-only ${name} method`).toBeTypeOf("function");
  return (method as (...args: unknown[]) => unknown).bind(client) as T;
}
function exported(name: string): unknown {
  const value = (protocol as unknown as Record<string, unknown>)[name];
  expect(value, `R43-STORE: export ${name}`).toBeDefined();
  return value;
}

describe("entry Store namespace listing and item get wire (deterministic; real SDK is the Python runner)", () => {
  it("R43-STORE-NAMESPACES-CLIENT sends authenticated JSON and returns the listed namespaces", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const list = operation<List>(new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      return Response.json({ entryId: "chosen", namespaces: [["prefs", "user-a"]] });
    }), "listStoreNamespaces");
    expect(await list(listing, 5_000)).toEqual({ status: "ok", namespaces: [["prefs", "user-a"]] });
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/store/namespaces");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", headers: {
      authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json"
    } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(listing);
    expect(await list({ entryId: "chosen", limit: 1, offset: 0 })).toEqual({ status: "ok", namespaces: [["prefs", "user-a"]] });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ entryId: "chosen", limit: 1, offset: 0 });
    expect(exported("BRIDGE_STORE_NAMESPACES_ROUTE")).toBe("/omega-bridge/v1/store/namespaces");
  });

  it("R43-STORE-ITEM-CLIENT sends authenticated JSON and returns the item, or not-found on 404", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let answer = () => Response.json({ entryId: "chosen", item });
    const get = operation<Get>(new BridgeClient(connection, async (url, init) => { calls.push({ url, init }); return answer(); }), "getStoreItem");
    expect(await get(getting, 5_000)).toEqual({ status: "ok", item });
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/store/item");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(getting);
    answer = () => Response.json({ error: "store_item_not_found" }, { status: 404 });
    expect(await get(getting)).toEqual({ status: "not-found" });
    // A 404 without the bridge's own code is an old child without the route.
    answer = () => Response.json({ error: "Not found" }, { status: 404 });
    expect(await get(getting)).toEqual({ status: "unsupported" });
    expect(await get({ ...getting, key: "" })).toEqual({ status: "unsupported" });
    expect(exported("BRIDGE_STORE_ITEM_ROUTE")).toBe("/omega-bridge/v1/store/item");
  });

  it("R43-STORE-READ-BOUNDS rejects invalid options before any transport", async () => {
    let sent = 0;
    const client = new BridgeClient(connection, async () => { sent++; return Response.json({}); });
    const list = operation<List>(client, "listStoreNamespaces");
    const get = operation<Get>(client, "getStoreItem");
    const badListing = [
      ...[null, "prefs", [1], [""], ["x\n"], ["a.b"], ["x".repeat(129)], Array(17).fill("x")].flatMap(value => [{ prefix: value }, { suffix: value }]),
      ...[0, 17, 1.5, true, "2"].map(maxDepth => ({ maxDepth })),
      ...[true, 0, 101, 1.5, NaN, "2"].map(limit => ({ limit })),
      ...[true, -1, 10001, 1.5, "2"].map(offset => ({ offset })),
      { entryId: "" }, { entryId: "../other" }, { extra: true }
    ];
    for (const change of badListing) expect(await list({ ...listing, ...change } as NamespacesRequest), JSON.stringify(change)).toEqual({ status: "invalid" });
    const badItems = [
      ...[null, [], "prefs", [1], [""], ["a.b"], Array(17).fill("x")].map(namespace => ({ namespace })),
      ...[null, 1, "k".repeat(1025)].map(key => ({ key })),
      { entryId: "" }, { extra: true }
    ];
    for (const change of badItems) expect(await get({ ...getting, ...change } as ItemRequest), JSON.stringify(change)).toEqual({ status: "invalid" });
    expect(sent).toBe(0);
  });

  it("R43-STORE-READ-PARSER rejects wrong entries, extra fields, over-long pages and mismatched items", async () => {
    let answer: unknown;
    const client = new BridgeClient(connection, async () => Response.json(answer));
    const list = operation<List>(client, "listStoreNamespaces");
    const get = operation<Get>(client, "getStoreItem");
    for (const value of [
      { entryId: "other", namespaces: [] }, { entryId: "chosen", namespaces: [["x"]], extra: 1 }, { entryId: "chosen", namespaces: [[1]] },
      { entryId: "chosen", namespaces: Array(11).fill(["prefs"]) }, { entryId: "chosen" }, null
    ]) {
      answer = value;
      expect(await list(listing), JSON.stringify(value)).toEqual({ status: "invalid" });
    }
    for (const value of [
      { entryId: "other", item }, { entryId: "chosen", item: { ...item, key: "other" } }, { entryId: "chosen", item: { ...item, namespace: ["prefs"] } },
      { entryId: "chosen", item: { ...item, value: [] } }, { entryId: "chosen", item, extra: 1 }, { entryId: "chosen" }
    ]) {
      answer = value;
      expect(await get(getting), JSON.stringify(value)).toEqual({ status: "invalid" });
    }
  });

  it("R43-STORE-NAMESPACES-MATCH rejects listed namespaces that the request's prefix, suffix or maxDepth exclude", async () => {
    let answer: unknown;
    const list = operation<List>(new BridgeClient(connection, async () => Response.json(answer)), "listStoreNamespaces");
    const cases: [NamespacesRequest, string[][], boolean][] = [
      [{ entryId: "chosen", prefix: ["prefs"], limit: 10, offset: 0 }, [["prefs", "user-a"], ["prefs"]], true],
      [{ entryId: "chosen", prefix: ["prefs"], limit: 10, offset: 0 }, [["docs", "user-a"]], false],
      [{ entryId: "chosen", prefix: ["prefs", "user-a"], limit: 10, offset: 0 }, [["prefs"]], false],
      [{ entryId: "chosen", prefix: ["*", "user-a"], limit: 10, offset: 0 }, [["docs", "user-a"], ["prefs", "user-a", "deep"]], true],
      [{ entryId: "chosen", suffix: ["user-a"], limit: 10, offset: 0 }, [["docs", "user-a"]], true],
      [{ entryId: "chosen", suffix: ["user-a"], limit: 10, offset: 0 }, [["prefs", "user-a", "deep"]], false],
      [{ entryId: "chosen", prefix: ["prefs", "user-a"], maxDepth: 1, limit: 10, offset: 0 }, [["prefs"]], true],
      [{ entryId: "chosen", maxDepth: 1, limit: 10, offset: 0 }, [["prefs", "user-a"]], false],
      [{ entryId: "chosen", limit: 10, offset: 0 }, [[]], false]
    ];
    for (const [request, namespaces, ok] of cases) {
      answer = { entryId: "chosen", namespaces };
      expect(await list(request), JSON.stringify([request, namespaces])).toEqual(ok ? { status: "ok", namespaces } : { status: "invalid" });
    }
  });

  it("R43-STORE-NAMESPACES-SHORT-DEPTH applies the full prefix and suffix checks to namespaces shorter than maxDepth", async () => {
    // Only a namespace AT maxDepth can be a truncation; a shorter one is complete, so the no-depth checks apply.
    let answer: unknown;
    const list = operation<List>(new BridgeClient(connection, async () => Response.json(answer)), "listStoreNamespaces");
    const cases: [NamespacesRequest, string[][], boolean][] = [
      [{ entryId: "chosen", prefix: ["prefs", "user-a"], maxDepth: 3, limit: 10, offset: 0 }, [["prefs"]], false],
      [{ entryId: "chosen", suffix: ["deep"], maxDepth: 3, limit: 10, offset: 0 }, [["prefs", "user-a"]], false],
      [{ entryId: "chosen", suffix: ["a", "b"], maxDepth: 3, limit: 10, offset: 0 }, [["b"]], false],
      [{ entryId: "chosen", prefix: ["*", "user-a"], maxDepth: 4, limit: 10, offset: 0 }, [["prefs"]], false],
      [{ entryId: "chosen", suffix: ["user-a"], maxDepth: 3, limit: 10, offset: 0 }, [["prefs", "user-a"]], true],
      [{ entryId: "chosen", prefix: ["prefs"], suffix: ["deep"], maxDepth: 4, limit: 10, offset: 0 }, [["prefs", "user-a", "deep"]], true],
      // At maxDepth the namespace may be truncated: a suffix or longer prefix cannot be checked against it.
      [{ entryId: "chosen", suffix: ["deep"], maxDepth: 2, limit: 10, offset: 0 }, [["prefs", "user-a"]], true],
      [{ entryId: "chosen", prefix: ["prefs", "user-a", "deep"], maxDepth: 2, limit: 10, offset: 0 }, [["prefs", "user-a"]], true]
    ];
    for (const [request, namespaces, ok] of cases) {
      answer = { entryId: "chosen", namespaces };
      expect(await list(request), JSON.stringify([request, namespaces])).toEqual(ok ? { status: "ok", namespaces } : { status: "invalid" });
    }
  });

  it("R43-STORE-ITEM-SNAPSHOT counts key code points like the child and answers from the sent snapshot, not a getter", async () => {
    const calls: unknown[] = [];
    let reads = 0, readsAtSend = -1;
    const get = operation<Get>(new BridgeClient(connection, async (_url, init) => {
      const sent = JSON.parse(String(init?.body)) as ItemRequest;
      calls.push(sent);
      readsAtSend = reads;
      return Response.json({ entryId: "chosen", item: { namespace: sent.namespace, key: sent.key, value: { ok: true } } });
    }), "getStoreItem");
    const astral = "\u{1F600}".repeat(600);
    expect(await get({ ...getting, key: astral })).toEqual({ status: "ok", item: { namespace: getting.namespace, key: astral, value: { ok: true } } });
    const shifting = { entryId: "chosen", namespace: ["prefs", "user-a"], get key() { reads++; return reads % 2 === 1 ? "match" : "other"; } };
    const result = await get(shifting as unknown as ItemRequest);
    // Whatever the getter answered at stringify time is what was sent, and the reply is matched to THAT key.
    expect(result).toEqual({ status: "ok", item: { namespace: ["prefs", "user-a"], key: (calls[1] as ItemRequest).key, value: { ok: true } } });
    expect(reads, "the caller's object is never read again after the request is sent").toBe(readsAtSend);
  });

  it("R43-STORE-READ-OUTCOMES maps unsupported, invalid, too-large and failed without child diagnostics", async () => {
    let answer = async () => Response.json({});
    const client = new BridgeClient(connection, async () => answer());
    const list = operation<List>(client, "listStoreNamespaces");
    const get = operation<Get>(client, "getStoreItem");
    for (const [code, error, status] of [
      [400, "store_read_invalid_request", "invalid"], [409, "store_read_unsupported", "unsupported"],
      [413, "store_read_too_large", "too-large"], [405, "Not allowed", "unsupported"],
      [500, "private diagnostic", "failed"], [504, "store_read_timeout", "failed"], [409, "private diagnostic", "failed"]] as const) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: code });
      expect(await list(listing)).toEqual({ status });
      expect(await get(getting)).toEqual({ status });
    }
    answer = async () => { throw new Error("private diagnostic"); };
    expect(await list(listing)).toEqual({ status: "failed" });
    expect(await get(getting)).toEqual({ status: "failed" });
  });

  it("R43-STORE-SEARCH-CONTROL keeps the row 27 search wire unchanged", async () => {
    const calls: string[] = [];
    const client = new BridgeClient(connection, async (url) => { calls.push(url); return Response.json({ entryId: "chosen", items: [item] }); });
    expect(await client.searchStore({ entryId: "chosen", namespacePrefix: ["prefs"], limit: 1, offset: 0 })).toEqual({ status: "ok", items: [item] });
    expect(calls).toEqual(["http://127.0.0.1:12345/omega-bridge/v1/store/search"]);
  });
});
