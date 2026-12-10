// What a header argument may be: a plain object, a Map or a Headers instance (from any realm) is read by entry; any other
// object is refused with the shape message instead of being read as an empty or partial object. A header name that is not a
// string gets one fixed sentence and is not echoed. A deterministic fetch records what goes out; no server runs.
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import * as remote from "./index.js";
import type { RemoteAgentClient } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "header-shapes-token";

type Init = RequestInit;
interface Options { apiUrl: string; apiKey?: string; defaultHeaders?: unknown; callerOptions?: Record<string, unknown> }
const Client = remote.Client as unknown as new (options: Options) => RemoteAgentClient;

function recorder() {
  const calls: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  const fetch = vi.fn(async (input: string, init?: Init): Promise<Response> => {
    calls.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { calls, fetch };
}

function failure(work: () => unknown): Error {
  try { work(); } catch (error) { return error as Error; }
  throw new Error("expected a failure");
}

function* generated(): Generator<[string, string]> { yield ["x-a", "1"]; }

describe("a header argument that is not a plain object, a Map or a Headers", () => {
  const NOT_HEADERS: Array<[string, () => unknown]> = [
    ["a generator of pairs", () => generated()],
    ["a Set of pairs", () => new Set([["x-a", "1"]])],
    ["a Date", () => new Date(0)],
    ["an array of pairs", () => [["x-a", "1"]]],
    ["a class instance", () => new (class Holder { "x-a" = "1"; })()]
  ];

  it.each(NOT_HEADERS)("defaultHeaders given %s is refused with the shape message", (_name, make) => {
    const { fetch } = recorder();
    const error = failure(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: make() }));
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error.message).toContain("headers map header names to strings");
  });

  it.each(NOT_HEADERS)("request() headers given %s is refused with the shape message and nothing is sent", async (_name, make) => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const error = await client.request("GET", "/studio/v1/custom", { headers: make() as Record<string, string> }).then(() => undefined, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error?.message).toContain("headers map header names to strings");
    expect(calls).toEqual([]);
  });

  it("still accepts an object with a null prototype", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    await client.request("GET", "/studio/v1/custom", { headers: Object.assign(Object.create(null) as Record<string, string>, { "x-a": "1" }) });
    expect(calls[0]!.headers["x-a"]).toBe("1");
  });
});

describe("a Map or a Headers instance from another realm", () => {
  it("is read by entry, as one of this realm is", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: runInNewContext("new Map([['x-team', 'blue']])") as unknown
    });
    // A vm context has no `Headers` global, so a stand-in with the same tag and `entries` plays the foreign instance.
    const foreignHeaders = runInNewContext(
      "class Headers { constructor(pairs) { this.map = new Map(pairs); } entries() { return this.map.entries(); } get [Symbol.toStringTag]() { return 'Headers'; } } new Headers([['x-call', 'one']])"
    ) as Record<string, string>;
    await client.request("GET", "/studio/v1/custom", { headers: foreignHeaders });
    expect(calls[0]!.headers).toMatchObject({ "x-team": "blue", "x-call": "one" });
  });

  it("is refused for an owned name like one of this realm, without a value", () => {
    const { fetch } = recorder();
    const error = failure(() => new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: runInNewContext("new Map([['Last-Event-Id', 'secret-value']])") as unknown
    }));
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error.message).not.toContain("secret-value");
  });

  it("an object from another realm with a plain prototype is read as a plain object", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    await client.request("GET", "/studio/v1/custom", { headers: runInNewContext("({ 'x-a': '1' })") as Record<string, string> });
    expect(calls[0]!.headers["x-a"]).toBe("1");
  });
});

describe("a Map or a Headers instance on request()", () => {
  it("refuses an owned name in a Map without naming its value", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const error = await client.request("GET", "/studio/v1/custom", { headers: new Map([["Last-Event-Id", "secret-value"]]) as unknown as Record<string, string> })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error?.message).toContain("last-event-id");
    expect(error?.message).not.toContain("secret-value");
    expect(calls).toEqual([]);
  });

  it("refuses an owned name in a Headers instance", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const error = await client.request("GET", "/studio/v1/custom", { headers: new Headers([["host", "elsewhere.example"]]) as unknown as Record<string, string> })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error?.message).toContain("host");
    expect(calls).toEqual([]);
  });

  it("sends a Headers instance's repeated name as the one merged value Headers makes of it", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const headers = new Headers();
    headers.append("x-a", "1");
    headers.append("X-A", "2");
    await client.request("GET", "/studio/v1/custom", { headers: headers as unknown as Record<string, string> });
    expect(calls[0]!.headers["x-a"]).toBe("1, 2");
  });

  it("refuses two set-cookie values in a Headers instance as a name given twice", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const headers = new Headers();
    headers.append("set-cookie", "a=1");
    headers.append("set-cookie", "b=2");
    const error = await client.request("GET", "/studio/v1/custom", { headers: headers as unknown as Record<string, string> })
      .then(() => undefined, (e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error?.message).toContain("set-cookie is given more than once");
    expect(calls).toEqual([]);
  });
});

describe("a Map key that is not a string", () => {
  const SENTENCE = "a header name that is not a string is not a header name";
  it.each<[string, unknown]>([["a number", 7], ["a BigInt", 10n], ["a Symbol", Symbol("secret-name")], ["null", null], ["an object", { a: 1 }]])(
    "%s gets one fixed sentence and is not echoed", (_name, key) => {
      const { fetch } = recorder();
      const error = failure(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: new Map([[key, "1"]]) }));
      expect(error).toMatchObject({ code: "invalid_request" });
      expect(error.name).not.toBe("TypeError");
      expect(error.message).toContain(SENTENCE);
      expect(error.message).not.toContain("secret-name");
      expect(error.message).not.toContain("undefined");
    });
});
