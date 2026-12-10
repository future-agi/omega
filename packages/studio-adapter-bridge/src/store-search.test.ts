// Deterministic JSON transport checks, not real-SDK or Studio proof. BASE must
// collect and fail named assertions, not imports/typechecking of missing exports.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import * as protocol from "./protocol.js";

type Request = { entryId: string; namespacePrefix: readonly string[]; filter?: Record<string, unknown>; limit: number; offset: number };
type Item = { namespace: string[]; key: string; value: unknown };
type Result = { status: "ok"; items: Item[] } | { status: "unsupported" | "too-large" | "invalid" | "failed" };
type Search = (request: Request, timeoutMs?: number) => Promise<Result>;
type Parser = (value: unknown, request: Request) => Result;
const connection = { port: 12345, token: "fixture-token" };
const request: Request = { entryId: "chosen", namespacePrefix: ["prefs", "user-a"], filter: { favorite: "blue" }, limit: 2, offset: 1 };
const item: Item = { namespace: ["prefs", "user-a"], key: "match", value: { favorite: "blue", visits: 1 } };
const body = (items: Item[] = [item]) => ({ entryId: "chosen", items });
function search(client: BridgeClient): Search {
  const operation = (client as unknown as { searchStore?: Search }).searchStore;
  expect(operation, "R27-STORE: expose the typed read-only Store search method").toBeTypeOf("function");
  return operation!.bind(client);
}
function parser(): Parser {
  const parse = (protocol as unknown as { parseStoreSearch?: Parser }).parseStoreSearch;
  expect(parse, "R27-STORE: expose the Store response validator").toBeTypeOf("function");
  return parse!;
}

describe("entry Store search wire (deterministic; real SDK is the Python runner)", () => {
  it("R27-STORE-CLIENT sends authenticated JSON with bounded prefix/filter/pagination", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const operation = search(new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      // JSON, not SSE: bootstrap.py:449-456 wraps adapters/langgraph.py:227-233
      // as { entryId, items: [{ namespace, key, value }] }.
      return Response.json(body());
    }));
    expect(await operation(request, 5_000)).toEqual({ status: "ok", items: [item] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/store/search");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", headers: {
      authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json"
    } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(request);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    const { filter: _filter, ...unfiltered } = request;
    expect(await operation(unfiltered)).toEqual({ status: "ok", items: [item] });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual(unfiltered);
  });

  it("R27-STORE-BOUNDS rejects invalid options before any transport", async () => {
    let sent = 0;
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body()); }));
    const bad = [
      ...[null, "prefs", [1], [""], ["x\n"], ["x".repeat(129)], Array(1), Array(17).fill("x")].map(namespacePrefix => ({ namespacePrefix })),
      ...[true, 0, -1, 101, 1.5, NaN, Infinity, "2"].map(limit => ({ limit })),
      ...[true, -1, 10001, 1.5, NaN, Infinity, "2"].map(offset => ({ offset })),
      ...[null, [], true, { x: undefined }, { x: NaN }, { x: "a".repeat(65537) }].map(filter => ({ filter })),
      { entryId: "" }, { entryId: "../other" }, { extra: true }
    ];
    for (const options of bad) expect(await operation({ ...request, ...options } as Request)).toEqual({ status: "invalid" });
    expect(sent).toBe(0);
  });

  it("R27-STORE-ACCESSOR-FILTER sends only the validated snapshot, never a getter's second answer", async () => {
    let sent = 0, reads = 0;
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body([])); }));
    const filter = { get kind() { reads++; return reads === 1 ? "small" : "x".repeat(70000); } };
    expect(await operation({ ...request, filter } as Request)).toEqual({ status: "invalid" });
    expect(sent).toBe(0);
  });

  it("R27-STORE-DOTTED-PREFIX refuses ambiguous namespace components before transport", async () => {
    let sent = 0;
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body([])); }));
    for (const namespacePrefix of [["prefs.user-a"], ["prefs", "user-a.nested"], ["."]]) {
      const invalid = { ...request, namespacePrefix };
      expect(protocol.isStoreSearchRequest(invalid)).toBe(false);
      expect(await operation(invalid)).toEqual({ status: "invalid" });
    }
    expect(sent).toBe(0);
    expect(protocol.isStoreSearchRequest(request)).toBe(true);
    expect(await operation(request)).toEqual({ status: "ok", items: [] });
    expect(sent).toBe(1);
  });

  it("R27-STORE-UTF8 counts Unicode prefix characters and filter UTF-8 bytes", async () => {
    let sent = 0;
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body([])); }));
    expect(await operation({ ...request, namespacePrefix: ["😀".repeat(128)] })).toEqual({ status: "ok", items: [] });
    expect(await operation({ ...request, namespacePrefix: ["😀".repeat(129)] })).toEqual({ status: "invalid" });
    expect(await operation({ ...request, filter: { x: "雪".repeat(22000) } })).toEqual({ status: "invalid" });
    expect(sent).toBe(1);
  });

  it("R27-STORE-EXPONENT-FILTER sends compact exponent numbers just under the 64 KiB wire limit", async () => {
    const filter = { numbers: Array<number>(12000).fill(1e-7), padding: "" };
    filter.padding = "x".repeat(65535 - new TextEncoder().encode(JSON.stringify(filter)).length);
    const operation = search(new BridgeClient(connection, async (_url, init) => {
      const wire = String(init.body);
      expect(wire).toContain("1e-7");
      expect(wire).not.toContain("1e-07");
      expect(new TextEncoder().encode(JSON.stringify((JSON.parse(wire) as Request).filter))).toHaveLength(65535);
      return Response.json(body([]));
    }));
    expect(await operation({ ...request, filter })).toEqual({ status: "ok", items: [] });
  });

  it("R27-STORE-SHARED-FILTER refuses exponential JSON before unbounded validation or transport", async () => {
    let visits = 0;
    let sent = 0;
    let shared: Record<string, unknown> = new Proxy({ x: "x".repeat(1024) }, {
      ownKeys(target) {
        // Bound even the unfixed RED run: do not actually traverse a billion leaves.
        if (++visits > 4096) throw new Error("filter_validation_work_unbounded");
        return Reflect.ownKeys(target);
      }
    });
    for (let depth = 0; depth < 30; depth++) shared = { left: shared, right: shared };
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body([])); }));
    expect(await operation({ ...request, filter: shared })).toEqual({ status: "invalid" });
    expect(visits).toBeLessThanOrEqual(256);
    expect(sent).toBe(0);
  });

  it("R27-STORE-SPARSE-ARRAY refuses a huge filter before enumerating it or using transport", async () => {
    let enumerations = 0;
    let sent = 0;
    const huge = new Proxy(new Array<unknown>(10_000_000), {
      ownKeys() { enumerations++; throw new Error("oversized_array_must_not_be_enumerated"); }
    });
    const operation = search(new BridgeClient(connection, async () => { sent++; return Response.json(body([])); }));
    expect(await operation({ ...request, filter: { huge } })).toEqual({ status: "invalid" });
    expect(enumerations).toBe(0);
    expect(sent).toBe(0);
  });

  it("R27-STORE-FILTER-EXACT accepts shared JSON and exact escaped UTF-8 boundaries", async () => {
    const operation = search(new BridgeClient(connection, async () => Response.json(body([]))));
    const leaf = { x: 1 };
    expect(await operation({ ...request, filter: { left: leaf, right: leaf } })).toEqual({ status: "ok", items: [] });
    // Every fixture is exactly 64 KiB; adding one ASCII byte must refuse it.
    for (const prefix of [String.fromCharCode(0, 8, 9, 10, 12, 13, 31, 34, 92),"雪", "😀", "\ud800", "\\\"\\\\\\n\\b\\f\\r\\t\\u0000"]) {
      const filter = { x: prefix };
      filter.x += "x".repeat(65536 - new TextEncoder().encode(JSON.stringify(filter)).length);
      expect(new TextEncoder().encode(JSON.stringify(filter))).toHaveLength(65536);
      expect(await operation({ ...request, filter })).toEqual({ status: "ok", items: [] });
      expect(await operation({ ...request, filter: { x: filter.x + "x" } })).toEqual({ status: "invalid" });
    }
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    expect(await operation({ ...request, filter: cycle })).toEqual({ status: "invalid" });
  });

  it("R27-STORE-EMPTY-KEY preserves native empty-string keys through the client", async () => {
    const emptyKey = { ...item, key: "" };
    const operation = search(new BridgeClient(connection, async () => Response.json(body([emptyKey]))));
    expect(await operation(request)).toEqual({ status: "ok", items: [emptyKey] });
  });

  it("R27-STORE-PARSER retains native item order and rejects wrong entry, prefix and malformed JSON values", () => {
    const parse = parser();
    const other: Item = { ...item, key: "second", namespace: [...item.namespace, "nested"] };
    expect(parse(body([other, item]), request)).toEqual({ status: "ok", items: [other, item] });
    expect(parse(body([]), request)).toEqual({ status: "ok", items: [] });
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const value of [
      null, [], Object.create(body()), { ...body(), extra: true }, { ...body(), entryId: "right" },
      body([item, item, item]), body([Object.create(item) as Item]),
      body([{ ...item, extra: true } as Item]), body([{ ...item, namespace: ["prefs", "user-b"] }]),
      body([{ ...item, namespace: "prefs" } as unknown as Item]), body([{ ...item, key: 1 } as unknown as Item]),
      ...[null, [], NaN, { x: undefined }, { x: Infinity }, cycle].map(value => body([{ ...item, value }]))
    ]) expect(parse(value, request)).toEqual({ status: "invalid" });
  });

  it("R27-STORE-OUTCOMES maps unsupported, invalid, too-large and failed without child diagnostics", async () => {
    let answer = async () => Response.json(body());
    const operation = search(new BridgeClient(connection, async () => answer()));
    for (const [code, error, status] of [
      [400, "store_search_invalid_request", "invalid"], [409, "store_search_unsupported", "unsupported"],
      [413, "store_search_too_large", "too-large"], [404, "Not found", "unsupported"], [405, "Not allowed", "unsupported"],
      [500, "private diagnostic", "failed"], [401, "Unauthorized", "failed"], [409, "private diagnostic", "failed"]] as const) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: code });
      expect(await operation(request)).toEqual({ status });
    }
    answer = async () => Response.json(Object.create({ error: "store_search_unsupported" }), { status: 409 });
    expect(await operation(request)).toEqual({ status: "failed" });
    answer = async () => new Response("private diagnostic");
    expect(await operation(request)).toEqual({ status: "invalid" });
    answer = async () => { throw new Error("private diagnostic"); };
    expect(await operation(request)).toEqual({ status: "failed" });
  });

  it.each([200, 400, 409, 413, 500])("R27-STORE-BODY-CAP cancels an oversized %i body before reading its tail or parsing JSON", async status => {
    const encoder = new TextEncoder();
    const prefix = status === 200
      ? '{"entryId":"chosen","items":[{"namespace":["prefs","user-a"],"key":"match","value":{"large":"'
      : '{"error":"store_search_unsupported","diagnostic":"';
    const suffix = status === 200 ? '"}}]}' : '"}';
    const chunks = [prefix, "雪".repeat(200000), "雪".repeat(200000), suffix].map(text => encoder.encode(text));
    let reads = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[reads++];
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    const operation = search(new BridgeClient(connection, async () => new Response(stream, {
      status, headers: { "content-type": "application/json", "content-length": "1" }
    })));
    expect(await operation(request)).toEqual({ status: "too-large" });
    expect(cancelled).toBe(true);
    expect(reads).toBe(3);
    expect(stream.locked).toBe(false);
  });

  it("R27-STORE-BODY-EXACT accepts exactly 1 MiB of UTF-8 JSON across chunk boundaries", async () => {
    const encoder = new TextEncoder();
    const prefix = '{"entryId":"chosen","items":[{"namespace":["prefs","user-a"],"key":"match","value":{"large":"';
    const suffix = '"}}]}';
    const large = "x".repeat(1048576 - encoder.encode(prefix + suffix).length - encoder.encode("雪").length) + "雪";
    const encoded = encoder.encode(prefix + large + suffix);
    expect(encoded).toHaveLength(1048576);
    // Split the final multi-byte character, not just ASCII chunks.
    const cut = encoded.length - encoder.encode(suffix).length - 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.subarray(0, cut));
        controller.enqueue(encoded.subarray(cut));
        controller.close();
      }
    });
    const operation = search(new BridgeClient(connection, async () => new Response(stream)));
    expect(await operation(request)).toEqual({ status: "ok", items: [{ ...item, value: { large } }] });
  });

  it("R27-STORE-CLIENT-STRICT validates responses rather than trusting a typed fetch", async () => {
    let answer: unknown = body();
    const operation = search(new BridgeClient(connection, async () => Response.json(answer)));
    expect(await operation(request)).toEqual({ status: "ok", items: [item] });
    for (const value of [{ ...body(), entryId: "other" }, body([{ ...item, namespace: [] }]), Object.create(body())]) {
      answer = value;
      expect(await operation(request)).toEqual({ status: "invalid" });
    }
  });

  it("R27-HEALTH-CONTROL retains the existing authenticated health request", async () => {
    const client = new BridgeClient(connection, async (url, init) => {
      expect(url).toBe("http://127.0.0.1:12345/omega-bridge/v1/health");
      expect(init.headers).toMatchObject({ authorization: "Bearer fixture-token" });
      return Response.json({ ready: true });
    });
    expect(await client.healthy()).toBe(true);
  });

  it("R27-HISTORY-CONTROL retains existing root checkpoint validation", () => {
    expect(protocol.parseHistory({ entryId: "chosen", threadId: "stable", checkpoints: [] }, "chosen", "stable", 1))
      .toEqual({ status: "ok", checkpoints: [] });
  });
});
