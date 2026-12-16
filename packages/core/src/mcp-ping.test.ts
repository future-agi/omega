// MCP liveness (`ping`, base protocol): both clients answer a server's ping with {} and offer ping() with its own bounded
// timer. Fakes only: a mocked stdio child process (as in mcp-elicitation.test.ts) and an injected HTTP fetch answering JSON
// or SSE (as in mcp-input-rounds.test.ts). No network, no real process.
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient, type McpClient, type McpStdioClientOptions } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

interface Wire { id?: number | string; method?: string; params?: JsonObject; result?: unknown; error?: { code: number; message: string } }
type PingOptions = { signal?: AbortSignal; timeoutMs?: number };
/** ping() typed loosely so these tests load before it exists. */
const ping = (client: unknown, options?: PingOptions): Promise<number> =>
  (client as { ping(options?: PingOptions): Promise<number> }).ping(options);

const closers: Array<() => unknown> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  spawnMock.mockReset();
  vi.restoreAllMocks();
});
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A scripted stdio server. `hold` lists methods it never answers; `delay` answers a method after so many ms. */
function stdioServer(options: { hold?: readonly string[]; delay?: Readonly<Record<string, number>> } = {}) {
  const writes: Wire[] = [];
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: Wire) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const answer = (request: Wire): unknown => request.method === "initialize"
    ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
    : request.method === "tools/list" ? { tools: [] } : request.method === "tools/call" ? { content: [{ type: "text", text: "ok" }] } : {};
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as Wire;
        writes.push(request);
        if (request.id === undefined || request.method === undefined || options.hold?.includes(request.method)) continue;
        const reply = () => send({ id: request.id!, result: answer(request) });
        const wait = options.delay?.[request.method];
        if (wait === undefined) queueMicrotask(reply); else setTimeout(reply, wait);
      }
      callback();
    }
  });
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, exitCode: null, signalCode: null, kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
  });
  spawnMock.mockReturnValueOnce(child);
  return { writes, send, reply: (id: string | number) => writes.find((item) => item.id === id && item.method === undefined) };
}

function stdioClient(extra: Partial<McpStdioClientOptions> = {}) {
  const client = new McpStdioClient({ command: "ping-fixture", requestTimeoutMs: 5_000, ...extra });
  closers.push(() => client.close());
  return client;
}

/** A scripted HTTP server: `hold` methods wait until their fetch is aborted; `sse` answers requests as one SSE event. */
function httpClient(options: { hold?: readonly string[]; sse?: boolean; requestTimeoutMs?: number } = {}) {
  const posts: Wire[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as Wire;
    posts.push(request);
    if (request.id === undefined) return new Response(null, { status: 202 });
    if (request.method !== undefined && options.hold?.includes(request.method)) {
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }
    const result = request.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } }
      : request.method === "tools/call" ? { content: [{ type: "text", text: "ok" }] } : {};
    const body = { jsonrpc: "2.0", id: request.id, result };
    return options.sse === true
      ? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json(body);
  }) as unknown as typeof fetch;
  const client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs: options.requestTimeoutMs ?? 5_000 });
  closers.push(() => client.close());
  return { client, posts };
}

/** The delays of every setTimeout call made while `run` runs. */
async function timerDelays(run: () => Promise<unknown>): Promise<number[]> {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
    delays.push(ms ?? 0);
    return original(handler, ms, ...rest);
  }) as typeof setTimeout);
  try { await run(); } finally { spy.mockRestore(); }
  return delays;
}

const BAD_TIMEOUTS: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "100", null];

describe("stdio client: answering a server ping", () => {
  it("answers a server ping with an empty result right away, for numeric and string ids", async () => {
    const server = stdioServer(), client = stdioClient();
    await client.listTools();
    server.send({ id: 41, method: "ping" });
    server.send({ id: "liveness-1", method: "ping", params: {} });
    await flush();
    expect(server.reply(41)).toEqual({ jsonrpc: "2.0", id: 41, result: {} });
    expect(server.reply("liveness-1")).toEqual({ jsonrpc: "2.0", id: "liveness-1", result: {} });
  });

  it("never hands a ping to the sampling or elicitation callbacks", async () => {
    const server = stdioServer();
    const ask = vi.fn(async () => ({ action: "cancel" as const }));
    const generate = vi.fn(async () => ({ content: "answer" }));
    const policy = vi.fn(() => true);
    const client = stdioClient({ elicitation: { ask }, sampling: { provider: { id: "fixture", generate }, policy } } as Partial<McpStdioClientOptions>);
    await client.listTools();
    server.send({ id: 7, method: "ping" });
    await flush();
    expect(server.reply(7)).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(ask).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
  });

  it("answers a ping while one of its own requests is in flight, and that request still resolves", async () => {
    const server = stdioServer({ delay: { "tools/call": 30 } }), client = stdioClient();
    await client.listTools();
    const call = client.callTool("slow", {});
    server.send({ id: 9, method: "ping" });
    await flush();
    expect(server.reply(9)).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
    expect(await call).toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});

describe("stdio client: ping()", () => {
  it("is an McpClient method that sends one ping request and resolves with the round-trip milliseconds", async () => {
    const server = stdioServer(), client = stdioClient();
    const asClient: McpClient = client;
    expect(typeof (asClient as { ping?: unknown }).ping).toBe("function");
    const ms = await ping(client);
    expect(typeof ms).toBe("number");
    expect(Number.isFinite(ms) && ms >= 0).toBe(true);
    const pings = server.writes.filter((item) => item.method === "ping");
    expect(pings).toHaveLength(1);
    expect(typeof pings[0]!.id).toBe("number");
  });

  it("rejects with the request timeout error after its own timeoutMs", async () => {
    stdioServer({ hold: ["ping"] });
    const client = stdioClient();
    const started = Date.now();
    await expect(ping(client, { timeoutMs: 60 })).rejects.toThrow("MCP request timed out: ping");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("defaults its timeout to the request timeout and caps it at 60 s", async () => {
    stdioServer();
    const defaulted = stdioClient({ requestTimeoutMs: 4_321 });
    await defaulted.listTools();
    expect(await timerDelays(() => ping(defaulted))).toContain(4_321);
    stdioServer();
    const long = stdioClient({ requestTimeoutMs: 300_000 });
    await long.listTools();
    const capped = await timerDelays(() => ping(long));
    expect(capped).toContain(60_000);
    expect(capped).not.toContain(300_000);
    stdioServer();
    const explicit = stdioClient();
    await explicit.listTools();
    const asked = await timerDelays(() => ping(explicit, { timeoutMs: 120_000 }));
    expect(asked).toContain(60_000);
    expect(asked).not.toContain(120_000);
  });

  it("refuses a timeout that is not a positive whole number of milliseconds before any request", async () => {
    const server = stdioServer(), client = stdioClient();
    for (const timeoutMs of BAD_TIMEOUTS) {
      await expect(ping(client, { timeoutMs } as PingOptions), String(timeoutMs)).rejects.toThrow(TypeError);
    }
    expect(server.writes).toHaveLength(0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("rejects an already aborted signal without sending a ping, and cancels a ping aborted in flight", async () => {
    const server = stdioServer({ hold: ["ping"] }), client = stdioClient();
    const aborted = new AbortController(); aborted.abort();
    await expect(ping(client, { signal: aborted.signal })).rejects.toThrow("MCP request was cancelled: ping");
    expect(server.writes.filter((item) => item.method === "ping")).toHaveLength(0);
    const controller = new AbortController();
    const pending = ping(client, { signal: controller.signal });
    await flush(); await flush();
    const sent = server.writes.find((item) => item.method === "ping");
    expect(sent).toBeDefined();
    controller.abort();
    await expect(pending).rejects.toThrow("MCP request was cancelled: ping");
    expect(server.writes.some((item) => item.method === "notifications/cancelled" && item.params?.requestId === sent!.id)).toBe(true);
  });

  it("neither resets nor disturbs another request's timer", async () => {
    stdioServer({ hold: ["tools/call"] });
    const client = stdioClient({ requestTimeoutMs: 300 });
    await client.listTools();
    const started = Date.now();
    const call = client.callTool("held", {}).then(() => "resolved", (error: Error) => error.message);
    await sleep(120);
    expect(await ping(client)).toBeGreaterThanOrEqual(0);
    expect(await call).toBe("MCP request timed out: tools/call");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(380);
  });

  it("a timed-out ping leaves an in-flight call to resolve", async () => {
    stdioServer({ hold: ["ping"], delay: { "tools/call": 120 } });
    const client = stdioClient();
    await client.listTools();
    const call = client.callTool("slow", {});
    await expect(ping(client, { timeoutMs: 30 })).rejects.toThrow("MCP request timed out: ping");
    expect(await call).toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});

describe.each([false, true])("HTTP client (SSE answers: %s): ping()", (sse) => {
  it("posts one ping request and resolves with the round-trip milliseconds", async () => {
    const { client, posts } = httpClient({ sse });
    const asClient: McpClient = client;
    expect(typeof (asClient as { ping?: unknown }).ping).toBe("function");
    const ms = await ping(client);
    expect(Number.isFinite(ms) && ms >= 0).toBe(true);
    expect(posts.filter((item) => item.method === "ping")).toHaveLength(1);
  });

  it("rejects with the HTTP timeout error after its own timeoutMs", async () => {
    const { client } = httpClient({ sse, hold: ["ping"] });
    const started = Date.now();
    await expect(ping(client, { timeoutMs: 60 })).rejects.toThrow("MCP HTTP request timed out.");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("defaults its timeout to the request timeout and caps it at 60 s", async () => {
    const defaulted = httpClient({ sse, requestTimeoutMs: 4_321 }).client;
    await defaulted.listTools();
    expect(await timerDelays(() => ping(defaulted))).toContain(4_321);
    const long = httpClient({ sse, requestTimeoutMs: 300_000 }).client;
    await long.listTools();
    const capped = await timerDelays(() => ping(long));
    expect(capped).toContain(60_000);
    expect(capped).not.toContain(300_000);
    const asked = await timerDelays(() => ping(long, { timeoutMs: 90_000 }));
    expect(asked).toContain(60_000);
    expect(asked).not.toContain(90_000);
  });

  it("refuses a timeout that is not a positive whole number of milliseconds before any request", async () => {
    const { client, posts } = httpClient({ sse });
    for (const timeoutMs of BAD_TIMEOUTS) {
      await expect(ping(client, { timeoutMs } as PingOptions), String(timeoutMs)).rejects.toThrow(TypeError);
    }
    expect(posts).toHaveLength(0);
  });

  it("rejects an aborted signal without posting a ping, and cancels a ping aborted in flight", async () => {
    const { client, posts } = httpClient({ sse, hold: ["ping"] });
    const aborted = new AbortController(); aborted.abort();
    await expect(ping(client, { signal: aborted.signal })).rejects.toThrow("MCP request was cancelled: ping");
    expect(posts.filter((item) => item.method === "ping")).toHaveLength(0);
    const controller = new AbortController();
    const pending = ping(client, { signal: controller.signal });
    await sleep(20);
    expect(posts.filter((item) => item.method === "ping")).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toThrow("MCP request was cancelled: ping");
  });

  it("a timed-out ping leaves a concurrent call to resolve", async () => {
    const { client } = httpClient({ sse, hold: ["ping"] });
    await client.listTools();
    const timedOut = ping(client, { timeoutMs: 30 });
    const call = client.callTool("t", {});
    await expect(timedOut).rejects.toThrow("MCP HTTP request timed out.");
    expect(await call).toEqual({ content: [{ type: "text", text: "ok" }] });
  });
});
