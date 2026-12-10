// The shared header rule, the wait/join timeout exemption, the onRequest signal and the callerOptions refusals.
// A deterministic fetch records what goes out; no server runs.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as remote from "./index.js";
import type { RemoteAgentClient } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "header-rule-token";
const SECRET = "value-that-must-not-be-echoed";
const ANSWER = { id: "r1", status: "succeeded" };

type Init = RequestInit;
type Options = {
  apiUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string | null | undefined>;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  onRequest?: (url: URL, init: Init) => Init | void | Promise<Init | void>;
  callerOptions?: Record<string, unknown>;
};
const Client = remote.Client as unknown as new (options: Options) => RemoteAgentClient;
const connect = remote.connect as unknown as (url: string, options: Record<string, unknown>) => RemoteAgentClient;

interface Call { readonly url: string; readonly init: Init | undefined; readonly headers: Record<string, string> }

function recorder(status = "succeeded") {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: Init): Promise<Response> => {
    calls.push({ url: String(input), init, headers: Object.fromEntries(new Headers(init?.headers)) });
    return new Response(JSON.stringify({ ...ANSWER, status }), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { calls, fetch };
}

/** Answers a run's start and cancel at once and everything else after delayMs, or with the signal's reason if it aborts first. */
function slow(delayMs: number) {
  const fetch = vi.fn((input: string, init?: Init): Promise<Response> => new Promise((resolve, reject) => {
    const url = String(input);
    const fast = init?.method === "POST";
    const timer = setTimeout(() => {
      resolve(new Response(JSON.stringify({ ...ANSWER, status: fast ? "running" : "succeeded" }), { status: 200, headers: { "content-type": "application/json" } }));
    }, fast ? 0 : delayMs);
    const signal = init?.signal;
    if (url === "" || signal === undefined || signal === null) return;
    const stop = (): void => { clearTimeout(timer); reject(signal.reason); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  }));
  return { fetch };
}

/**
 * Answers by path. A POST is held for holdMs before it answers (or ends with the signal's reason if it aborts first);
 * the interrupt list, the join and every other GET answer at once.
 */
function holding(holdMs: number) {
  const fetch = vi.fn((input: string, init?: Init): Promise<Response> => new Promise((resolve, reject) => {
    const url = String(input);
    const post = init?.method === "POST";
    const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const answer = (): Response => {
      if (url.includes("/interrupts?")) return json({ interrupts: [{ id: "i1", runId: "r1" }] });
      if (url.includes("/interrupts/i1/resolve")) return json({ run: { id: "r1", status: "running" } });
      return json({ ...ANSWER, status: post ? "running" : "succeeded" });
    };
    const timer = setTimeout(() => { resolve(answer()); }, post ? holdMs : 0);
    const signal = init?.signal;
    if (signal === undefined || signal === null) return;
    const stop = (): void => { clearTimeout(timer); reject(signal.reason); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  }));
  return { fetch };
}

async function caught(work: () => unknown): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  throw new Error("expected a failure");
}

const FRAMING = ["host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "upgrade", "expect", "proxy-authorization", "proxy-connection"];
const CLIENT_OWNED = ["authorization", "idempotency-key", "last-event-id", "accept", "content-type", "accept-encoding", "origin", "cookie", "prefer"];

describe("the header rule at the client level", () => {
  it.each([...CLIENT_OWNED, ...FRAMING])("refuses a default %s header at construction, in any case, without naming its value", (name) => {
    for (const spelled of [name, name.toUpperCase()]) {
      const { fetch } = recorder();
      for (const build of [
        () => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: { [spelled]: SECRET } }),
        () => connect(BASE, { token: TOKEN, fetch, defaultHeaders: { [spelled]: SECRET } })
      ]) {
        const error = await_(() => build());
        expect(error).toMatchObject({ code: "invalid_request" });
        expect((error as Error).message).not.toContain(SECRET);
      }
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("says where a default authorization belongs", () => {
    const { fetch } = recorder();
    const error = await_(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: { authorization: "Bearer other" } }));
    expect((error as Error).message).toMatch(/apiKey/);
    expect((error as Error).message).toMatch(/onRequest/);
    const viaConnect = await_(() => connect(BASE, { token: TOKEN, fetch, defaultHeaders: { authorization: "Bearer other" } }));
    expect((viaConnect as Error).message).toMatch(/token/);
  });

  it("allows other headers, and omits a null or undefined value", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: { "x-team": "blue", traceparent: "00-aa-bb-01", "user-agent": "fixture/1", "x-skip": undefined, "x-unset": null }
    });
    await client.info();
    expect(calls[0]!.headers).toMatchObject({ "x-team": "blue", traceparent: "00-aa-bb-01", "user-agent": "fixture/1" });
    expect(calls[0]!.headers["x-skip"]).toBeUndefined();
    expect(calls[0]!.headers["x-unset"]).toBeUndefined();
  });

  it("sends no content-type on a request without a body", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    await client.info();
    await client.request("DELETE", "/studio/v1/custom");
    expect(calls[0]!.headers["content-type"]).toBeUndefined();
    expect(calls[1]!.headers["content-type"]).toBeUndefined();
  });
});

describe("the header rule on the generic request()", () => {
  it.each(["last-event-id", ...FRAMING])("refuses a %s header before any request", async (name) => {
    const { fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    for (const spelled of [name, name.toUpperCase()]) {
      const error = await caught(() => client.request("POST", "/studio/v1/custom", { body: {}, headers: { [spelled]: SECRET } }));
      expect(error).toMatchObject({ code: "invalid_request" });
      expect((error as Error).message).not.toContain(SECRET);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an authorization that differs from the token, and allows the same one", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const error = await caught(() => client.request("GET", "/studio/v1/custom", { headers: { Authorization: `Bearer ${SECRET}` } }));
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as Error).message).not.toContain(SECRET);
    expect(fetch).not.toHaveBeenCalled();
    await client.request("GET", "/studio/v1/custom", { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(calls[0]!.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("allows idempotency-key, accept, content-type, accept-encoding, origin, cookie and prefer, and the call's value wins", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    await client.request("POST", "/studio/v1/custom", {
      body: { a: 1 },
      headers: { "idempotency-key": "k1", accept: "text/plain", "content-type": "application/merge-patch+json", "accept-encoding": "identity", origin: "https://a.example", cookie: "a=b", prefer: "respond-async", "x-extra": "1" }
    });
    expect(calls[0]!.headers).toMatchObject({
      "idempotency-key": "k1", accept: "text/plain", "content-type": "application/merge-patch+json", "accept-encoding": "identity",
      origin: "https://a.example", cookie: "a=b", prefer: "respond-async", "x-extra": "1", authorization: `Bearer ${TOKEN}`
    });
  });

  it("omits a header whose value is null or undefined", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    await client.request("GET", "/studio/v1/custom", { headers: { "x-a": undefined, "x-b": null } });
    expect(calls[0]!.headers["x-a"]).toBeUndefined();
    expect(calls[0]!.headers["x-b"]).toBeUndefined();
  });
});

describe("header values and names on request() and as defaults", () => {
  const generic = async (headers: Record<string, unknown>, body?: unknown) => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const error = await caught(() => client.request("POST", "/studio/v1/custom", { ...(body === undefined ? {} : { body }), headers: headers as Record<string, string> }));
    return { error, calls };
  };

  it.each([
    ["a name with a space", { "bad name": SECRET }],
    ["a name with a colon", { "x:y": SECRET }],
    ["a value with a newline", { "x-a": `${SECRET}\nx-b: 1` }],
    ["a value with a non-ASCII character", { "x-a": `${SECRET}\u00e9` }],
    ["a value with a control character", { "x-a": `${SECRET}\u0001` }]
  ])("request() refuses %s as invalid_request, without the value, and sends nothing", async (_label, headers) => {
    const { error, calls } = await generic(headers, {});
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(error).toBeInstanceOf(remote.RemoteAgentError);
    expect((error as Error).message).not.toContain(SECRET);
    expect(calls).toEqual([]);
  });

  it("request() names the header that has a bad value, not the value", async () => {
    const { error } = await generic({ "x-bad": `${SECRET}\u0001` }, {});
    expect((error as Error).message).toContain("x-bad");
  });

  it("request() refuses names that differ only in case, naming the lower-cased header", async () => {
    const { error, calls } = await generic({ "X-A": SECRET, "x-a": `${SECRET}2` }, {});
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as Error).message).toContain("x-a");
    expect((error as Error).message).not.toContain(SECRET);
    expect(calls).toEqual([]);
  });

  it("request() refuses case-duplicate names even when one value is null", async () => {
    const { error } = await generic({ "X-A": null, "x-a": "1" }, {});
    expect(error).toMatchObject({ code: "invalid_request" });
  });

  it("defaultHeaders refuses case-duplicate names and invalid values on both entry points, without the value", () => {
    const { fetch } = recorder();
    for (const defaultHeaders of [{ "X-A": SECRET, "x-a": SECRET }, { "x-a": `${SECRET}\u0001` }, { "x-a": `${SECRET}\u00e9` }, { "x-a": 5 }, { "x-a": true }, { "x-a": "   " }, { "bad name": SECRET }]) {
      for (const build of [
        () => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: defaultHeaders as Record<string, string> }),
        () => connect(BASE, { token: TOKEN, fetch, defaultHeaders })
      ]) {
        const error = await_(() => build());
        expect(error).toMatchObject({ code: "invalid_request" });
        expect((error as Error).message).not.toContain(SECRET);
      }
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["last-event-id", ...FRAMING, "authorization", ...CLIENT_OWNED])("refuses an owned or framing name %s with a null or undefined value in defaultHeaders", (name) => {
    const { fetch } = recorder();
    for (const value of [null, undefined]) {
      expect(await_(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: { [name]: value } }))).toMatchObject({ code: "invalid_request" });
    }
  });

  it.each(["last-event-id", ...FRAMING])("request() refuses %s with a null or undefined value", async (name) => {
    for (const value of [null, undefined]) {
      const { error, calls } = await generic({ [name]: value }, {});
      expect(error).toMatchObject({ code: "invalid_request" });
      expect(calls).toEqual([]);
    }
  });

  it("trims spaces and tabs from a value, in request() and in defaultHeaders", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: { "x-d": " \t blue \t " } });
    await client.request("GET", "/studio/v1/custom", { headers: { "x-r": "\t  green  " } });
    expect(calls[0]!.headers["x-d"]).toBe("blue");
    expect(calls[0]!.headers["x-r"]).toBe("green");
  });

  it.each(["", "   ", " \t "])("refuses a value that is empty after trimming (%j), without sending", async (value) => {
    const { error, calls } = await generic({ "x-a": value }, {});
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as Error).message).toContain("x-a");
    expect(calls).toEqual([]);
  });

  it.each([5, true, false, {}, ["a"]])("request() refuses the non-string value %j instead of coercing it", async (value) => {
    const { error, calls } = await generic({ "x-a": value }, {});
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("request() refuses a content-type header on a request without a body, and sends one with a body", async () => {
    const { error, calls } = await generic({ "content-type": "application/json" });
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as Error).message).toContain("content-type");
    expect(calls).toEqual([]);
    const sent = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch: sent.fetch } });
    await client.request("POST", "/studio/v1/custom", { body: {}, headers: { "Content-Type": "application/merge-patch+json" } });
    expect(sent.calls[0]!.headers["content-type"]).toBe("application/merge-patch+json");
    await client.request("GET", "/studio/v1/custom", { headers: { "content-type": null } });
    expect(sent.calls[1]!.headers["content-type"]).toBeUndefined();
  });
});

describe("headers given as a Map or a Headers instance", () => {
  it("are read by entry, as Python reads any mapping, in defaultHeaders and on request()", async () => {
    for (const make of [
      (pairs: Array<[string, string]>) => new Map(pairs),
      (pairs: Array<[string, string]>) => new Headers(pairs)
    ]) {
      const { calls, fetch } = recorder();
      const client = new Client({
        apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
        defaultHeaders: make([["x-team", "blue"]]) as unknown as Record<string, string>
      });
      await client.request("GET", "/studio/v1/custom", { headers: make([["x-call", "one"]]) as unknown as Record<string, string> });
      expect(calls[0]!.headers).toMatchObject({ "x-team": "blue", "x-call": "one" });
    }
  });

  it("refuse an owned name or a case-duplicate in a Map without naming a value", () => {
    const { fetch } = recorder();
    const owned = await_(() => new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: new Map([["Content-Type", SECRET]]) as unknown as Record<string, string>
    }));
    expect(owned).toMatchObject({ code: "invalid_request" });
    expect((owned as Error).message).not.toContain(SECRET);
    const twice = await_(() => new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: new Map([["X-A", SECRET], ["x-a", SECRET]]) as unknown as Record<string, string>
    }));
    expect((twice as Error).message).toContain("x-a");
    expect((twice as Error).message).not.toContain(SECRET);
  });
});

describe("a join cut after its headers", () => {
  it("fails as a network error or an invalid response, not as a run", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.flushHeaders();
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const client = new Client({ apiUrl: `http://127.0.0.1:${port}`, apiKey: TOKEN });
      const error = await caught(() => client.runs.join("r1"));
      expect(["network_error", "invalid_response"]).toContain((error as { code?: string }).code);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("timeoutMs and the blocking calls", () => {
  it("still times out a plain GET", async () => {
    const { fetch } = slow(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await caught(() => client.runs.get("r1"))).toMatchObject({ name: "TimeoutError" });
  });

  it("lets runs.join, runs.wait and cancel({ wait: true }) outlast timeoutMs", async () => {
    const { fetch } = slow(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await client.runs.join("r1")).toMatchObject({ status: "succeeded" });
    expect(await client.runs.wait({ input: "hi" })).toMatchObject({ status: "succeeded" });
    expect(await client.runs.cancel("r1", "interrupt", { wait: true })).toMatchObject({ status: "succeeded" });
  });

  it("still lets the caller's signal end a blocking join", async () => {
    const { fetch } = slow(5_000);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    const controller = new AbortController();
    const reason = new Error("stopped");
    const pending = caught(() => client.runs.join("r1", { signal: controller.signal }));
    setTimeout(() => { controller.abort(reason); }, 60);
    expect(await pending).toBe(reason);
  });

  it("takes a per-request timeoutMs on request(): a number overrides, null removes it", async () => {
    const { fetch } = slow(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await caught(() => client.request("GET", "/studio/v1/custom"))).toMatchObject({ name: "TimeoutError" });
    expect(await caught(() => client.request("GET", "/studio/v1/custom", { timeoutMs: 30 }))).toMatchObject({ name: "TimeoutError" });
    expect(await client.request("GET", "/studio/v1/custom", { timeoutMs: null })).toMatchObject({ status: "succeeded" });
    expect(await client.request("GET", "/studio/v1/custom", { timeoutMs: 5_000 })).toMatchObject({ status: "succeeded" });
    expect(await caught(() => client.request("GET", "/studio/v1/custom", { timeoutMs: 0 }))).toMatchObject({ code: "invalid_request" });
  });
});

describe("a blocking start or cancel is not cut off by timeoutMs", () => {
  it("lets runs.wait outlast timeoutMs on its start POST", async () => {
    const { fetch } = holding(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await client.runs.wait({ input: "hi" })).toMatchObject({ status: "succeeded" });
  });

  it("lets a waiting command.resume outlast timeoutMs on its resolve POST", async () => {
    const { fetch } = holding(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await client.runs.wait({ command: { resume: "yes" } }, { threadId: "t1" })).toMatchObject({ status: "succeeded" });
  });

  it("lets cancel({ wait: true }) outlast timeoutMs on its cancel POST", async () => {
    const { fetch } = holding(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await client.runs.cancel("r1", "interrupt", { wait: true })).toMatchObject({ status: "succeeded" });
  });

  it("still times out calls that do not block: create, cancel without wait, and a rollback with wait", async () => {
    const { fetch } = holding(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await caught(() => client.runs.create({ input: "hi" }))).toMatchObject({ name: "TimeoutError" });
    expect(await caught(() => client.runs.cancel("r1", "interrupt"))).toMatchObject({ name: "TimeoutError" });
    expect(await caught(() => client.runs.cancel("r1", "rollback", { wait: true }))).toMatchObject({ name: "TimeoutError" });
  });

  it("still lets the caller's signal end a held waiting start", async () => {
    const { fetch } = holding(5_000);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    const controller = new AbortController();
    const reason = new Error("stopped");
    const pending = caught(() => client.runs.wait({ input: "hi" }, { signal: controller.signal }));
    setTimeout(() => { controller.abort(reason); }, 60);
    expect(await pending).toBe(reason);
  });
});

/** Answers the headers at once and the body after bodyMs; rejects like a headers timeout when the headers are late. */
function lateBody(bodyMs: number, headersMs = 30) {
  const fetch = vi.fn((input: string, init?: Init): Promise<Response> => {
    const post = init?.method === "POST";
    const response = new Response(JSON.stringify({ ...ANSWER, status: post ? "running" : "succeeded" }), { status: 200, headers: { "content-type": "application/json" } });
    const real = response.text.bind(response);
    vi.spyOn(response, "text").mockImplementation(() => new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { real().then(resolve, reject); }, post ? 0 : bodyMs);
      const signal = init?.signal;
      if (signal !== undefined && signal !== null) signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("headers timeout")); }, headersMs);
      queueMicrotask(() => { clearTimeout(timer); resolve(response); });
      void String(input);
    });
  });
  return { fetch };
}

describe("a late body after early headers", () => {
  it("lets join and wait finish when the body arrives well after the headers", async () => {
    const { fetch } = lateBody(120);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    expect(await client.runs.join("r1")).toMatchObject({ status: "succeeded" });
    expect(await client.runs.wait({ input: "hi" })).toMatchObject({ status: "succeeded" });
  });
});

describe("connectTimeoutMs bounds the wait for response headers of an untimed request", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Stays silent until the signal aborts, then ends with its reason. */
  function silent() {
    return vi.fn((_input: string, init?: Init): Promise<Response> => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) return;
      const stop = (): void => { reject(signal.reason); };
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    }));
  }

  it.each([0, -1, 1.5, 2_147_483_648, "5", null, Number.NaN])("refuses connectTimeoutMs %s at construction, on both entry points", (value) => {
    const { fetch } = recorder();
    for (const build of [
      () => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: value as number }),
      () => connect(BASE, { token: TOKEN, fetch, connectTimeoutMs: value })
    ]) {
      expect(await_(() => build())).toMatchObject({ code: "invalid_request" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts a join whose headers do not arrive, with a TimeoutError that names the bound and not the token", async () => {
    const fetch = silent();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: 30 });
    const error = await caught(() => client.runs.join("r1"));
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect((error as Error).message).toContain("30 ms");
    expect((error as Error).message).toMatch(/response headers/);
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it("applies to a join through connect() too", async () => {
    const fetch = silent();
    const client = connect(BASE, { token: TOKEN, fetch, connectTimeoutMs: 30 });
    expect(await caught(() => client.runs.join("r1"))).toMatchObject({ name: "TimeoutError" });
  });

  it("does not bound a cancel wait, which asks for no early head, and bounds a waiting start that does", async () => {
    const { fetch } = holding(120);
    const client = connect(BASE, { token: TOKEN, fetch, connectTimeoutMs: 30 });
    expect(await client.runs.cancel("r1", "interrupt", { wait: true })).toMatchObject({ status: "succeeded" });
    expect(await caught(() => client.runs.wait({ input: "hi" }))).toMatchObject({ name: "TimeoutError" });
  });

  it("leaves a waiting start unbounded when the caller sets no connectTimeoutMs", async () => {
    const { fetch } = holding(120);
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.runs.wait({ input: "hi" })).toMatchObject({ status: "succeeded" });
  });

  it("is cleared once the headers arrive: a body that comes later is not cut off", async () => {
    const { fetch } = lateBody(150);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: 40 });
    expect(await client.runs.join("r1")).toMatchObject({ status: "succeeded" });
  });

  it("does not bound a request that keeps the client's timeoutMs", async () => {
    const { fetch } = slow(80);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: 20 });
    expect(await client.runs.get("r1")).toMatchObject({ status: "succeeded" });
  });

  it("lets the caller's signal win over the bound", async () => {
    const fetch = silent();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: 5_000 });
    const controller = new AbortController();
    const reason = new Error("stopped");
    const pending = caught(() => client.runs.join("r1", { signal: controller.signal }));
    setTimeout(() => { controller.abort(reason); }, 20);
    expect(await pending).toBe(reason);
  });

  it("keeps the bound when the onRequest hook returns an init without a signal", async () => {
    const fetch = silent();
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, connectTimeoutMs: 30,
      onRequest: (_url, init) => { const { signal: _signal, ...rest } = init; return rest; }
    });
    expect(await caught(() => client.runs.join("r1"))).toMatchObject({ name: "TimeoutError" });
  });

  it("has no bound unless the caller sets one: a silent join is still waiting after ten minutes", async () => {
    vi.useFakeTimers();
    try {
      const fetch = silent();
      const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
      const controller = new AbortController();
      let settled: unknown;
      void caught(() => client.runs.join("r1", { signal: controller.signal })).then((error) => { settled = error; });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(settled).toBeUndefined();
      controller.abort(new Error("stopped"));
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toMatchObject({ message: "stopped" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("onRequest and the prepared signal", () => {
  it("keeps the timeout when the hook returns an init without a signal", async () => {
    const { fetch } = slow(200);
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20,
      onRequest: (_url, init) => { const { signal: _signal, ...rest } = init; return rest; }
    });
    expect(await caught(() => client.runs.get("r1"))).toMatchObject({ name: "TimeoutError" });
  });

  it("keeps the caller's abort when the hook returns an init without a signal", async () => {
    const { fetch } = slow(5_000);
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      onRequest: (_url, init) => { const { signal: _signal, ...rest } = init; return rest; }
    });
    const controller = new AbortController();
    const reason = new Error("caller stopped");
    const pending = caught(() => client.request("GET", "/studio/v1/custom", { signal: controller.signal }));
    setTimeout(() => { controller.abort(reason); }, 30);
    expect(await pending).toBe(reason);
  });

  it("joins the hook's own signal with the prepared one", async () => {
    const { fetch } = slow(5_000);
    const own = new AbortController();
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 40,
      onRequest: (_url, init) => ({ ...init, signal: own.signal })
    });
    expect(await caught(() => client.runs.get("r1"))).toMatchObject({ name: "TimeoutError" });
    const reason = new Error("hook stopped");
    const pending = caught(() => client.runs.get("r2"));
    setTimeout(() => { own.abort(reason); }, 10);
    expect(await pending).toBe(reason);
  });

  it("puts a stream connection's hook inside the idle watchdog", async () => {
    const fetch = vi.fn(async () => new Response("", { status: 200 }));
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest: () => new Promise<void>(() => undefined) });
    const outcome = await Promise.race([
      caught(async () => { for await (const _part of client.runs.joinStream("r1", { idleTimeoutMs: 20, maxReconnects: 0 })) { /* drain */ } }),
      new Promise((resolve) => setTimeout(() => { resolve("hung"); }, 1_000))
    ]);
    expect(outcome).not.toBe("hung");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("callerOptions the client does not honour", () => {
  it.each(["maxRetries", "onFailedResponseHook", "streamProtocol"])("refuses %s before any request", (name) => {
    const { fetch } = recorder();
    const error = await_(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch, [name]: name === "onFailedResponseHook" ? () => undefined : 3 } }));
    expect(error).toMatchObject({ code: "invalid_request" });
    expect((error as Error).message).toContain(name);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts callerOptions with only a fetch", async () => {
    const { fetch } = recorder();
    await new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } }).info();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("the stream cursor belongs to the client", () => {
  it("leaves a caller's last-event-id off the first connection", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const stream = client.runs.joinStream("r1", { maxReconnects: 0 });
    try { for await (const _part of stream) { /* drain */ } } catch { /* the fixture answers JSON, not a stream */ }
    expect(calls[0]!.headers["last-event-id"]).toBeUndefined();
  });
});

function await_(work: () => unknown): unknown {
  try { work(); } catch (error) { return error; }
  throw new Error("expected a failure");
}
