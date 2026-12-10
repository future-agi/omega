// Client-wide request settings: default headers, a request timeout, a hook that sees each request before it is sent,
// and a custom fetch. A deterministic fetch records what goes out; no server runs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as remote from "./index.js";
import type { RemoteAgentClient } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "client-options-token";
const ANSWER = { id: "fixture", status: "succeeded" };
const END = "event: studio.end\ndata: {}\n\n";

type Init = RequestInit;
type Hook = (url: URL, init: Init) => Init | void | Promise<Init | void>;
type Options = {
  apiUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string | null | undefined>;
  timeoutMs?: number;
  onRequest?: Hook;
  callerOptions?: { fetch?: (input: string, init?: Init) => Promise<Response> };
};
type ClientConstructor = new (options: Options) => RemoteAgentClient;
type ConnectExtras = Omit<Options, "apiUrl" | "apiKey" | "callerOptions"> & { token: string; fetch?: (input: string, init?: Init) => Promise<Response> };
const Client = remote.Client as unknown as ClientConstructor;
const connect = remote.connect as unknown as (url: string, options: ConnectExtras) => RemoteAgentClient;

interface Call { readonly url: string; readonly init: Init | undefined; readonly headers: Record<string, string> }

function answer(url: string): Response {
  return url.includes("/stream")
    ? new Response(END, { status: 200, headers: { "content-type": "text/event-stream" } })
    : new Response(JSON.stringify(ANSWER), { status: 200, headers: { "content-type": "application/json" } });
}

function recorder() {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: Init): Promise<Response> => {
    calls.push({ url: String(input), init, headers: Object.fromEntries(new Headers(init?.headers)) });
    return answer(String(input));
  });
  return { calls, fetch };
}

/** A fetch that answers only when its signal aborts, with the signal's reason. */
function hanging() {
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetch = vi.fn((_input: string, init?: Init): Promise<Response> => {
    signals.push(init?.signal);
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) return;
      if (signal.aborted) { reject(signal.reason); return; }
      signal.addEventListener("abort", () => { reject(signal.reason); }, { once: true });
    });
  });
  return { fetch, signals };
}

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const parts: unknown[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

async function caught(work: () => unknown): Promise<unknown> {
  try { await work(); } catch (error) { return error; }
  throw new Error("expected a failure");
}

// No test reaches the network: a request that falls through to the global fetch fails at once.
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("the global fetch is not used in these tests"); })); });
afterEach(() => { vi.unstubAllGlobals(); });

describe("Client callerOptions.fetch", () => {
  it("sends every JSON request and stream connection through the given fetch, not the global one", async () => {
    const global = recorder();
    vi.stubGlobal("fetch", global.fetch);
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    expect(await client.info()).toEqual(ANSWER);
    expect(await client.threads.create({ name: "Ada" })).toEqual(ANSWER);
    await drain(client.runs.joinStream("r1"));
    expect(calls.map((call) => `${call.init?.method} ${call.url}`)).toEqual([
      `GET ${BASE}/studio/v1/info`, `POST ${BASE}/studio/v1/threads`, `GET ${BASE}/studio/v1/runs/r1/stream`
    ]);
    expect(calls.every((call) => call.headers["authorization"] === `Bearer ${TOKEN}`)).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([123, "fetch", {}, null])("refuses a fetch that is not a function (%j) before any request", (bad) => {
    const global = recorder();
    vi.stubGlobal("fetch", global.fetch);
    expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch: bad as unknown as typeof fetch } }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("refuses callerOptions that is not an object", () => {
    expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: "fetch" as unknown as Options["callerOptions"] }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
  });
});

describe("Client defaultHeaders", () => {
  it("sends the default headers on every JSON request, under the call's own headers", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({
      apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch },
      defaultHeaders: { "X-Team": "blue", "x-trace": "default", "x-skip": undefined, "x-unset": null }
    });
    await client.info();
    await client.request("POST", "/studio/v1/custom", { body: { a: 1 }, headers: { "x-trace": "call" } });
    expect(calls[0]!.headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`, "x-team": "blue", "x-trace": "default" });
    expect(calls[1]!.headers).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-team": "blue", "x-trace": "call"
    });
  });

  it("refuses a default for the headers the client sets, instead of dropping it", () => {
    const { fetch } = recorder();
    for (const defaultHeaders of [{ Authorization: "Bearer other" }, { accept: "text/plain" }, { "content-type": "text/plain" }]) {
      expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders }))
        .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends the default headers on stream connections and their reconnects", async () => {
    const calls: Call[] = [];
    let connections = 0;
    const fetch = vi.fn(async (input: string, init?: Init): Promise<Response> => {
      calls.push({ url: String(input), init, headers: Object.fromEntries(new Headers(init?.headers)) });
      connections += 1;
      const body = connections === 1 ? "id: 1\nevent: values\ndata: {}\n\n" : END;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: { "x-team": "blue" } });
    await drain(client.runs.joinStream("r1", { reconnectDelayMs: 0 }));
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.headers).toMatchObject({ "x-team": "blue", accept: "text/event-stream", authorization: `Bearer ${TOKEN}` });
    expect(calls[1]!.headers["last-event-id"]).toBe("1");
  });

  it.each([
    ["a string", "x-team: blue"],
    ["an array", [["x-team", "blue"]]],
    ["a number value", { "x-team": 1 }],
    ["an invalid name", { "bad name": "x" }],
    ["an invalid value", { "x-team": "a\nb" }]
  ])("refuses %s before any request", (_label, defaultHeaders) => {
    const { fetch } = recorder();
    expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders: defaultHeaders as unknown as Options["defaultHeaders"] }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not read the default headers again after construction", async () => {
    const { calls, fetch } = recorder();
    const defaultHeaders: Record<string, string> = { "x-team": "blue" };
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, defaultHeaders });
    defaultHeaders["x-team"] = "red";
    defaultHeaders["x-late"] = "1";
    await client.info();
    expect(calls[0]!.headers["x-team"]).toBe("blue");
    expect(calls[0]!.headers["x-late"]).toBeUndefined();
  });
});

describe("Client timeoutMs", () => {
  it("aborts a JSON request that has not answered in time with a TimeoutError", async () => {
    const { fetch } = hanging();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 20 });
    const error = await caught(() => client.info());
    expect(error).toMatchObject({ name: "TimeoutError" });
  });

  it("still aborts with the caller's own signal, whichever fires first", async () => {
    const { fetch, signals } = hanging();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 60_000 });
    const controller = new AbortController();
    const reason = new Error("stopped by the caller");
    const pending = caught(() => client.request("GET", "/studio/v1/info", { signal: controller.signal }));
    await vi.waitFor(() => { expect(signals).toHaveLength(1); });
    expect(signals[0]).not.toBe(controller.signal);
    expect(signals[0]!.aborted).toBe(false);
    controller.abort(reason);
    expect(await pending).toBe(reason);
  });

  it("passes the caller's signal through unchanged when no timeout is set", async () => {
    const { calls, fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch } });
    const controller = new AbortController();
    await client.request("GET", "/studio/v1/info", { signal: controller.signal });
    await client.info();
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expect(calls[1]!.init?.signal).toBeUndefined();
  });

  it("answers normally when the server replies in time", async () => {
    const { fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 60_000 });
    expect(await client.info()).toEqual(ANSWER);
  });

  it("does not cut an event stream off at the request timeout", async () => {
    const fetch = vi.fn(async (_input: string, init?: Init): Promise<Response> => {
      const signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            if (signal?.aborted === true) { controller.error(signal.reason); return; }
            controller.enqueue(new TextEncoder().encode("event: values\ndata: {\"n\":1}\n\n" + END));
            controller.close();
          }, 80);
        }
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: 10 });
    const parts = await drain(client.runs.joinStream("r1", { maxReconnects: 0 }));
    expect(parts).toEqual([{ event: "values", id: undefined, data: { n: 1 } }, { event: "studio.end", id: undefined, data: {} }]);
  });

  it.each([0, -1, 1.5, 2_147_483_648, Number.NaN, Number.POSITIVE_INFINITY, "100", null])("refuses timeoutMs %j before any request", (timeoutMs) => {
    const { fetch } = recorder();
    expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, timeoutMs: timeoutMs as unknown as number }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Client onRequest", () => {
  it("is called with the URL and the prepared init before each request, and its init is sent", async () => {
    const { calls, fetch } = recorder();
    const seen: Array<[URL, Init]> = [];
    const onRequest = vi.fn(async (url: URL, init: Init): Promise<Init> => {
      seen.push([url, init]);
      const headers = new Headers(init.headers);
      headers.set("x-signed", `${init.method} ${url.pathname}`);
      return { ...init, headers };
    });
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest });
    await client.threads.create({ name: "Ada" });
    await drain(client.runs.joinStream("r 1"));
    expect(onRequest).toHaveBeenCalledTimes(2);
    expect(seen[0]![0]).toBeInstanceOf(URL);
    expect(seen[0]![0].href).toBe(`${BASE}/studio/v1/threads`);
    expect(seen[0]![1]).toMatchObject({ method: "POST", body: JSON.stringify({ name: "Ada" }), credentials: "omit", redirect: "manual" });
    expect(new Headers(seen[0]![1].headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(seen[1]![0].href).toBe(`${BASE}/studio/v1/runs/r%201/stream`);
    expect(calls[0]!.headers["x-signed"]).toBe("POST /team/studio/v1/threads");
    expect(calls[1]!.headers["x-signed"]).toBe("GET /team/studio/v1/runs/r%201/stream");
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/threads`);
  });

  it("gives JSON requests and stream connections their headers as a plain object a hook can spread", async () => {
    const { calls, fetch } = recorder();
    const onRequest = (_url: URL, init: Init): Init => ({ ...init, headers: { ...(init.headers as Record<string, string>), "x-sig": "s" } });
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest, defaultHeaders: { "x-team": "blue" } });
    await client.info();
    await drain(client.runs.joinStream("r1"));
    expect(calls[0]!.headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`, "x-team": "blue", "x-sig": "s" });
    expect(calls[1]!.headers).toMatchObject({ accept: "text/event-stream", authorization: `Bearer ${TOKEN}`, "x-team": "blue", "x-sig": "s" });
  });

  it("is called again on each stream reconnect, with the last event id", async () => {
    const inits: Init[] = [];
    let connections = 0;
    const fetch = vi.fn(async (_input: string, _init?: Init): Promise<Response> => {
      connections += 1;
      const body = connections === 1 ? "id: 1\nevent: values\ndata: {}\n\n" : END;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const onRequest = vi.fn((_url: URL, init: Init): void => { inits.push(init); });
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest });
    await drain(client.runs.joinStream("r1", { reconnectDelayMs: 0 }));
    expect(onRequest).toHaveBeenCalledTimes(2);
    expect(new Headers(inits[0]!.headers).get("last-event-id")).toBeNull();
    expect(new Headers(inits[1]!.headers).get("last-event-id")).toBe("1");
  });

  it("keeps the prepared init when the hook returns nothing", async () => {
    const { calls, fetch } = recorder();
    const onRequest = vi.fn((_url: URL, _init: Init): void => undefined);
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest, defaultHeaders: { "x-team": "blue" } });
    await client.info();
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(calls[0]!.headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`, "x-team": "blue" });
  });

  it("fails the request with the hook's own error, without sending it", async () => {
    const { fetch } = recorder();
    const failure = new Error("signing key missing");
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest: () => { throw failure; } });
    expect(await caught(() => client.info())).toBe(failure);
    expect(await caught(() => drain(client.runs.joinStream("r1", { reconnectDelayMs: 0 })))).toBe(failure);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a hook that is not a function before any request", () => {
    const { fetch } = recorder();
    expect(() => new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, onRequest: "sign" as unknown as Options["onRequest"] }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("connect takes the same request settings", () => {
  it("sends what Client sends for the same settings", async () => {
    const { calls, fetch } = recorder();
    const onRequest = (_url: URL, init: Init): Init => ({ ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-hook": "1" } });
    const settings = { defaultHeaders: { "x-team": "blue" }, timeoutMs: 60_000, onRequest };
    await new Client({ apiUrl: BASE, apiKey: TOKEN, callerOptions: { fetch }, ...settings }).info();
    await connect(BASE, { token: TOKEN, fetch, ...settings }).info();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers).toEqual(calls[1]!.headers);
    expect(calls[0]!.headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`, "x-team": "blue", "x-hook": "1" });
    expect(calls[0]!.url).toBe(calls[1]!.url);
  });
});
