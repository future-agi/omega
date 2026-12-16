// MCP progress notifications for long tool calls, and per-request timeouts that progress extends, in both built-in clients,
// against scripted fake servers: a mocked stdio child process and an injected HTTP fetch that answers tools/call over SSE.
// No network, no real process.
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient, McpStdioClient, type McpCallToolOptions, type McpClient } from "./mcp.js";
import type { JsonObject } from "./types.js";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), spawn: spawnMock }));

// Structural contract keeps the RED tests collectable before the options exist.
interface Progress { readonly progress: number; readonly total?: number; readonly message?: string }
type ProgressOptions = McpCallToolOptions & {
  readonly onProgress?: (progress: Progress) => void;
  readonly resetTimeoutOnProgress?: boolean;
  readonly maxTotalTimeoutMs?: number;
};
type Call = (name: string, args: JsonObject, options?: ProgressOptions) => Promise<JsonObject>;
interface Wire { id?: number | string; method?: string; params?: JsonObject; result?: unknown }

/** One tools/call the fake server holds open: push raw notification lines on its channel, then reply. */
interface HeldCall {
  readonly id: number | string;
  readonly params: JsonObject;
  /** Sends a raw JSON-RPC text (already serialized) to the client on this call's channel. */
  raw(text: string): void;
  progress(params: unknown): void;
  reply(result: JsonObject): void;
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const done = (text = "done"): JsonObject => ({ content: [{ type: "text", text }] });
const progressLine = (params: unknown): string => JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params });
const tokenOf = (call: HeldCall): unknown => (call.params._meta as JsonObject | undefined)?.progressToken;

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  vi.useRealTimers();
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await flush();
  }
  throw new Error("fixture: condition never held");
}

/** A scripted server over one transport. Every tools/call is held until the test replies to it. */
async function harness(kind: "stdio" | "http", requestTimeoutMs = 3_000, cacheToolsList = false) {
  const held: HeldCall[] = [], cancels: JsonObject[] = [];
  let client: McpClient;
  if (kind === "stdio") {
    const stdout = new PassThrough(), stderr = new PassThrough();
    const write = (text: string) => stdout.write(`${text}\n`);
    const stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as Wire;
          if (request.method === "notifications/cancelled") cancels.push(request.params!);
          if (request.method === "initialize") {
            queueMicrotask(() => write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
              protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } } })));
          } else if (request.method === "tools/call") {
            held.push({
              id: request.id!, params: request.params!, raw: write,
              progress: (params) => write(progressLine(params)),
              reply: (result) => write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
            });
          }
        }
        callback();
      }
    });
    const child = Object.assign(new EventEmitter(), {
      stdin, stdout, stderr, exitCode: null, signalCode: null, kill: vi.fn(() => { child.emit("exit", 0, null); return true; })
    });
    spawnMock.mockReturnValueOnce(child);
    client = new McpStdioClient({ command: "progress-fixture", requestTimeoutMs });
  } else {
    const encoder = new TextEncoder();
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as Wire;
      if (request.method === "notifications/cancelled") cancels.push(request.params!);
      if (request.id === undefined) return new Response(null, { status: 202 });
      if (request.method !== "tools/call") {
        return Response.json({ jsonrpc: "2.0", id: request.id, result: {
          protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } } });
      }
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
      init.signal?.addEventListener("abort", () => { if (!closed) { closed = true; controller.error(new Error("aborted")); } }, { once: true });
      const raw = (text: string) => { if (!closed) controller.enqueue(encoder.encode(`event: message\ndata: ${text}\n\n`)); };
      held.push({
        id: request.id, params: request.params!, raw,
        progress: (params) => raw(progressLine(params)),
        reply: (result) => { raw(JSON.stringify({ jsonrpc: "2.0", id: request.id, result })); if (!closed) { closed = true; controller.close(); } }
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    client = new McpHttpClient({ url: "https://mcp.example/mcp", fetch: fetchImpl, requestTimeoutMs, cacheToolsList });
  }
  closers.push(() => client.close?.());
  const call = client.callTool.bind(client) as unknown as Call;
  /** The n-th tools/call the server received, once it has arrived. */
  const nth = (index: number) => waitFor(() => held[index]);
  return { client, call, held, cancels, nth };
}

const TIMED_OUT = { stdio: "MCP request timed out: tools/call", http: "MCP HTTP request timed out." } as const;

describe.each(["stdio", "http"] as const)("%s client: MCP progress notifications", (kind) => {
  it("sends a fresh progress token only with onProgress, merged with the caller _meta", async () => {
    const { call, nth } = await harness(kind);
    const first = call("t", {}, { onProgress: () => undefined, _meta: { trace: "abc" } });
    const a = await nth(0);
    a.reply(done());
    await first;
    const second = call("t", {}, { onProgress: () => undefined });
    const b = await nth(1);
    b.reply(done());
    await second;
    const third = call("t", {}, { _meta: { trace: "plain" } });
    const c = await nth(2);
    c.reply(done());
    await third;
    expect(typeof tokenOf(a)).toBe("string");
    expect(typeof tokenOf(b)).toBe("string");
    expect(tokenOf(a)).not.toEqual(tokenOf(b));
    expect((a.params._meta as JsonObject).trace).toBe("abc");
    expect(Object.hasOwn(c.params._meta as JsonObject, "progressToken")).toBe(false);
    expect((c.params._meta as JsonObject).trace).toBe("plain");
  });

  it("delivers the call's progress notifications to onProgress in order", async () => {
    const { call, nth } = await harness(kind);
    const seen: Progress[] = [];
    const pending = call("t", {}, { onProgress: (p) => { seen.push(p); } });
    const held = await nth(0);
    const progressToken = tokenOf(held);
    held.progress({ progressToken, progress: 1 });
    held.progress({ progressToken, progress: 2, total: 5 });
    held.progress({ progressToken, progress: 2, total: 5, message: "halfway" });
    held.progress({ progressToken, progress: 5, total: 5, message: "finished" });
    await waitFor(() => seen.length === 4 ? true : undefined);
    held.reply(done("ok"));
    expect(await pending).toEqual(done("ok"));
    expect(seen).toEqual([
      { progress: 1 }, { progress: 2, total: 5 }, { progress: 2, total: 5, message: "halfway" }, { progress: 5, total: 5, message: "finished" }
    ]);
  });

  it("drops decreasing, non-finite, extra-key, inherited-key, oversize and malformed notifications", async () => {
    const { call, nth } = await harness(kind);
    const seen: Progress[] = [];
    const pending = call("t", {}, { onProgress: (p) => { seen.push(p); } });
    const held = await nth(0);
    const progressToken = tokenOf(held);
    const token = JSON.stringify(progressToken);
    held.progress({ progressToken, progress: 3 });
    held.progress({ progressToken, progress: 2 }); // decreases
    held.raw(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${token},"progress":1e999}}`); // Infinity
    held.raw(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${token},"progress":4,"total":1e999}}`);
    held.progress({ progressToken, progress: "4" });
    held.progress({ progressToken, progress: 4, total: "9" });
    held.progress({ progressToken });
    held.progress({ progressToken, progress: 4, extra: true });
    held.raw(`{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":${token},"progress":4,"__proto__":{"total":9}}}`);
    held.progress({ progressToken, progress: 4, message: "x".repeat(1001) });
    held.progress({ progressToken, progress: 4, message: 7 });
    held.progress([progressToken, 4]);
    held.progress(null);
    held.progress({ progressToken, progress: 4, message: "y".repeat(1000) }); // exactly at the cap: kept
    held.progress({ progressToken, progress: 5 });
    await waitFor(() => seen.length >= 3 ? true : undefined);
    held.reply(done());
    await pending;
    expect(seen).toEqual([{ progress: 3 }, { progress: 4, message: "y".repeat(1000) }, { progress: 5 }]);
  });

  it("ignores another call's token, unknown tokens and notifications after the call finished", async () => {
    const { call, nth } = await harness(kind);
    const seenA: Progress[] = [], seenB: Progress[] = [];
    const callA = call("a", {}, { onProgress: (p) => { seenA.push(p); } });
    const a = await nth(0);
    const callB = call("b", {}, { onProgress: (p) => { seenB.push(p); } });
    const b = await nth(1);
    a.progress({ progressToken: tokenOf(b), progress: 7 });
    a.progress({ progressToken: "someone-else", progress: 8 });
    a.progress({ progressToken: 12345, progress: 9 });
    a.progress({ progressToken: tokenOf(a), progress: 1 });
    await waitFor(() => seenA.length === 1 && seenB.length === 1 ? true : undefined);
    a.reply(done("a"));
    expect(await callA).toEqual(done("a"));
    b.progress({ progressToken: tokenOf(a), progress: 2 }); // A finished: dropped
    b.progress({ progressToken: tokenOf(b), progress: 8 });
    await waitFor(() => seenB.length === 2 ? true : undefined);
    b.reply(done("b"));
    expect(await callB).toEqual(done("b"));
    expect(seenA).toEqual([{ progress: 1 }]);
    expect(seenB).toEqual([{ progress: 7 }, { progress: 8 }]);
  });

  it("a throwing onProgress does not break the call", async () => {
    const { call, nth } = await harness(kind);
    let calls = 0;
    const pending = call("t", {}, { onProgress: () => { calls++; throw new Error("callback boom"); } });
    const held = await nth(0);
    held.progress({ progressToken: tokenOf(held), progress: 1 });
    held.progress({ progressToken: tokenOf(held), progress: 2 });
    await waitFor(() => calls === 2 ? true : undefined);
    held.reply(done("survived"));
    expect(await pending).toEqual(done("survived"));
  });

  it("an async onProgress that rejects does not break the call or leave an unhandled rejection", async () => {
    const { call, nth } = await harness(kind);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let calls = 0;
      const pending = call("t", {}, { onProgress: async () => { calls++; await Promise.resolve(); throw new Error("journal down"); } });
      const held = await nth(0);
      held.progress({ progressToken: tokenOf(held), progress: 1 });
      await waitFor(() => calls === 1 ? true : undefined);
      await flush();
      held.reply(done("survived"));
      expect(await pending).toEqual(done("survived"));
      await flush();
      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("http client: progress on another call's stream", () => {
  it("routes another live call's progress that follows this stream's reply, and drops this call's own", async () => {
    const { call, nth } = await harness("http", 3_000, true);
    const seenA: number[] = [], seenB: number[] = [];
    const callA = call("a", {}, { onProgress: (p) => { seenA.push(p.progress); } });
    const a = await nth(0);
    const callB = call("b", {}, { onProgress: (p) => { seenB.push(p.progress); } });
    const b = await nth(1);
    // One read on B's stream: B's reply, then progress for A (still running) and for B (finished).
    b.raw([
      JSON.stringify({ jsonrpc: "2.0", id: b.id, result: done("b") }),
      progressLine({ progressToken: tokenOf(a), progress: 3 }),
      progressLine({ progressToken: tokenOf(b), progress: 9 })
    ].join("\n\nevent: message\ndata: "));
    expect(await callB).toEqual(done("b"));
    await waitFor(() => seenA.length === 1 ? true : undefined);
    a.reply(done("a"));
    expect(await callA).toEqual(done("a"));
    expect(seenA).toEqual([3]);
    expect(seenB).toEqual([]);
  });
});

describe.each(["stdio", "http"] as const)("%s client: progress-extended timeouts", (kind) => {
  it("restarts the per-request timer on progress: a 3 s timeout with progress every 1 s for 6 s succeeds", async () => {
    const { call, nth } = await harness(kind, 3_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = call("slow", {}, { onProgress: () => undefined });
    const held = await nth(0);
    for (let second = 1; second <= 6; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      held.progress({ progressToken: tokenOf(held), progress: second, total: 6 });
      await flush();
    }
    await vi.advanceTimersByTimeAsync(1_000);
    held.reply(done("slow done"));
    expect(await pending).toEqual(done("slow done"));
  });

  it("an invalid notification does not restart the timer", async () => {
    const { call, nth } = await harness(kind, 3_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = call("slow", {}, { onProgress: () => undefined });
    const outcome = pending.then(() => "resolved", (error: Error) => error.message);
    const held = await nth(0);
    held.progress({ progressToken: tokenOf(held), progress: 5 });
    await flush();
    for (let second = 1; second <= 3; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      held.progress({ progressToken: tokenOf(held), progress: 1 }); // decreasing: dropped, no reset
      await flush();
    }
    expect(await outcome).toBe(TIMED_OUT[kind]);
  });

  it("maxTotalTimeoutMs still fails the call with the timeout error and sends notifications/cancelled", async () => {
    const { call, nth, cancels } = await harness(kind, 3_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = call("slow", {}, { onProgress: () => undefined, maxTotalTimeoutMs: 4_500 });
    const outcome = pending.then(() => "resolved", (error: Error) => error.message);
    const held = await nth(0);
    for (let second = 1; second <= 5; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      held.progress({ progressToken: tokenOf(held), progress: second });
      await flush();
    }
    expect(await outcome).toBe(TIMED_OUT[kind]);
    await waitFor(() => cancels.length > 0 ? true : undefined);
    expect(cancels).toEqual([expect.objectContaining({ requestId: held.id })]);
  });

  it("resetTimeoutOnProgress: false keeps the per-request timeout while still delivering progress", async () => {
    const { call, nth } = await harness(kind, 3_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seen: number[] = [];
    const pending = call("slow", {}, { onProgress: (p) => { seen.push(p.progress); }, resetTimeoutOnProgress: false });
    const outcome = pending.then(() => "resolved", (error: Error) => error.message);
    const held = await nth(0);
    for (let second = 1; second <= 3; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      held.progress({ progressToken: tokenOf(held), progress: second });
      await flush();
    }
    expect(await outcome).toBe(TIMED_OUT[kind]);
    expect(seen).toEqual([1, 2]);
  });

  it("rejects an out-of-range maxTotalTimeoutMs before sending", async () => {
    const { call, held } = await harness(kind);
    for (const maxTotalTimeoutMs of [0, -1, 1.5, 60 * 60_000 + 1, Number.NaN]) {
      await expect(call("t", {}, { onProgress: () => undefined, maxTotalTimeoutMs })).rejects.toThrow(TypeError);
    }
    expect(held).toHaveLength(0);
  });

  it("without onProgress: no token, notifications do not extend the timeout, and the timeout is unchanged", async () => {
    const { call, nth, cancels } = await harness(kind, 3_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = call("slow", {});
    const outcome = pending.then(() => "resolved", (error: Error) => error.message);
    const held = await nth(0);
    expect(Object.hasOwn((held.params._meta ?? {}) as JsonObject, "progressToken")).toBe(false);
    for (let second = 1; second <= 3; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      held.progress({ progressToken: "guess", progress: second });
      held.progress({ progressToken: 1, progress: second });
      await flush();
    }
    expect(await outcome).toBe(TIMED_OUT[kind]);
    await flush();
    expect(cancels).toEqual([]);
  });
});
