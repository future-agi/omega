// Cloud-only execution. Deterministic lifecycle clocks plus real HTTP and real uvicorn wiring.
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { importUserModule } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import { createCustomMount } from "./custom.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMountContext } from "./types.js";

const operation = { method: "GET", path: "/studio/v1/info" };
const FIRST = "data: first\n\n";
const FIXTURE = fileURLToPath(new URL("../../../../studio-adapter-bridge/fixtures/asgi/app.py", import.meta.url));
const dirs: string[] = [], closers: (() => Promise<unknown>)[] = [];
const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
type Handler = (request: Request) => Response | Promise<Response>;
type Middleware = (request: Request, next: () => Promise<Response>) => Response | Promise<Response>;
type Limits = { streamIdleMs?: number; streamDurationMs?: number };
const limits: Limits = { streamIdleMs: 300, streamDurationMs: 1_500 };
// Keep RED runnable against the two-argument implementation: it ignores this internal seam.
const createWithLimits = createCustomMount as (root: string, dataRoot?: string, options?: Limits) => ReturnType<typeof createCustomMount>;
function gate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function deadline<T>(pending: Promise<T>, label: string, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = realSetTimeout(() => reject(new Error(`Deadline: ${label}`)), ms);
    })]);
  } finally { realClearTimeout(timer); }
}
const advance = (ms: number) => deadline(vi.advanceTimersByTimeAsync(ms), "advance lifecycle clock");
afterEach(async () => {
  vi.useRealTimers();
  try { for (const close of closers.splice(0).reverse()) await deadline(close(), "fixture cleanup", 5_000); }
  finally { await deadline(Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true }))), "remove fixtures"); }
});
async function project(handler: Handler, middleware?: Middleware, stream = true) {
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-limits-"));
  dirs.push(root);
  await writeFile(path.join(root, "routes.mjs"), `let handler, middleware;
export function configure(h, m) { handler = h; middleware = m; }
export function app(request) { return handler(request); }
export function around(request, next) { return middleware(request, next); }
`);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: {
    mounts: [{ prefix: "/stream/", module: "./routes.mjs", export: "app", authorize: operation, stream }],
    middleware: middleware ? [{ module: "./routes.mjs", export: "around" }] : []
  } }));
  (await importUserModule("./routes.mjs", root)).configure(handler, middleware);
  return root;
}
async function serve(root: string, options: Limits = limits) {
  const mount = await deadline(createWithLimits(root, path.join(root, "state"), options), "mount startup", 15_000);
  closers.push(() => mount.close());
  const token = mintServeToken();
  const front = await deadline(startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port: 1, token: "PRIVATE_UPSTREAM_SENTINEL" },
    origins: new ServeOriginPolicy([]), studioPage: false, auth: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false, mounts: [mount, ...SERVE_MOUNTS] }), "front startup");
  closers.push(() => front.close(100));
  return (route = "/stream/") => {
    const client = new AbortController();
    closers.push(async () => client.abort());
    return deadline(fetch(`http://127.0.0.1:${front.port}${route}`, {
      headers: { authorization: `Bearer ${token}` }, signal: client.signal
    }), "public headers");
  };
}
function source(first = FIRST) {
  const cancelled = gate();
  let controller!: ReadableStreamDefaultController<Uint8Array>, cancellations = 0;
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; if (first) value.enqueue(Buffer.from(first)); },
    cancel() { cancellations++; cancelled.resolve(); }
  }, { highWaterMark: 0 });
  return { body, cancelled: cancelled.promise, cancellations: () => cancellations,
    enqueue: (value: string) => controller.enqueue(Buffer.from(value)), close: () => controller.close() };
}
async function first(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return deadline((async () => {
    let text = "";
    while (text.length < FIRST.length) {
      const next = await reader.read();
      expect(next.done, "first event precedes EOF").toBe(false);
      text += Buffer.from(next.value!).toString();
    }
    expect(text.startsWith(FIRST), "transport may coalesce a heartbeat with the first event").toBe(true);
  })(), "first event");
}
async function failedBody(reader: ReadableStreamDefaultReader<Uint8Array>) {
  // The outer deadline cannot be mistaken for a successful transport rejection.
  return deadline((async () => {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try { next = await reader.read(); }
      catch (error) { expect(error).toBeInstanceOf(Error); return; }
      expect(next.done, "timeout must reject reads, never return done:true").toBe(false);
    }
  })(), "public body rejection");
}

// Low HWM = stopped reader, high HWM = accepted output awaiting final transport completion.
class Sink extends Writable {
  headersSent = false;
  statusCode = 0;
  readonly chunks: Buffer[] = [];
  written = gate();
  readonly closed = gate();
  release: (() => void) | undefined;
  constructor(readonly hold = false, highWaterMark = 1) {
    super({ highWaterMark });
    this.on("error", () => undefined);
    this.once("close", () => this.closed.resolve());
  }
  writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; }
  flushHeaders() {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
    this.chunks.push(Buffer.from(chunk)); this.release = callback; this.written.resolve();
    if (!this.hold) callback();
  }
}
async function harness(handler: Handler, options: Limits = limits, res = new Sink(false, 1024), middleware?: Middleware, stream = true, method = "GET") {
  const mount = await deadline(createWithLimits(await project(handler, middleware, stream), undefined, options), "fixture mount");
  closers.push(() => mount.close());
  closers.push(async () => { res.destroy(); });
  const incoming = Object.assign(new PassThrough(), { url: "/stream/", headers: {} });
  incoming.end();
  const errors: { status: number; code: string; message: string }[] = [];
  const context = { req: incoming as unknown as IncomingMessage, res: res as unknown as ServerResponse,
    cors: {}, method, pathname: "/stream/", studioPage: false, tokenAccepted: true,
    upstream: { token: "PRIVATE_UPSTREAM_SENTINEL", host: "127.0.0.1", port: 1 },
    authorize: async () => undefined, draining: () => false,
    sendError(status: number, code: string, message: string) { errors.push({ status, code, message }); res.writeHead(status); res.end(); }
  } as unknown as ServeMountContext;
  return { res, errors, start: () => Promise.resolve(mount.handle(context)) };
}

describe("custom stream time limits", () => {
  it.each(["handler", "middleware"])("idle before %s returns is a fixed 504 and aborts its signal", async layer => {
    const entered = gate<AbortSignal>(), release = gate<Response>();
    let handlerCalls = 0;
    const stalled: Handler = request => { entered.resolve(request.signal); return deadline(release.promise, "stalled fixture release"); };
    const handler: Handler = request => { handlerCalls++; return layer === "handler" ? stalled(request) : new Response("unexpected"); };
    const get = await serve(await project(handler, layer === "middleware" ? request => stalled(request) : undefined));
    try {
      const response = await get();
      expect(response.status).toBe(504);
      expect(await deadline(response.json(), "idle error JSON")).toMatchObject({ error: {
        code: "custom_http_stream_idle_timeout", message: "Custom HTTP stream made no progress for 30000 ms"
      } });
      expect((await deadline(entered.promise, "handler entry")).aborted).toBe(true);
      expect(handlerCalls).toBe(layer === "handler" ? 1 : 0);
    } finally { release.resolve(new Response("late")); }
  });

  it("duration also bounds pre-header middleware and cancels a late Response", async () => {
    const entered = gate<AbortSignal>(), release = gate<Response>(), late = source();
    const h = await harness(() => new Response("unused"), { streamIdleMs: 1_000, streamDurationMs: 300 }, undefined,
      request => { entered.resolve(request.signal); return deadline(release.promise, "late middleware release"); });
    vi.useFakeTimers();
    const done = h.start();
    try {
      const signal = await deadline(entered.promise, "middleware entry");
      await advance(300);
      await deadline(done, "duration before headers");
      expect(h.errors).toEqual([{ status: 504, code: "custom_http_stream_duration_timeout", message: "Custom HTTP stream exceeded 300000 ms" }]);
      expect(signal.aborted).toBe(true);
      release.resolve(new Response(late.body));
      await deadline(late.cancelled, "late body cancellation");
      expect(late.cancellations()).toBe(1);
    } finally { release.resolve(new Response("late")); }
  });

  it.each(["idle", "empty", "heartbeat"])("%s after the first event rejects real HTTP reads and cancels upstream", async mode => {
    const stream = source(), signalSeen = gate<AbortSignal>();
    let timer: ReturnType<typeof setInterval> | undefined;
    const get = await serve(await project(request => {
      signalSeen.resolve(request.signal);
      if (mode !== "idle") timer = setInterval(() => { stream.enqueue(mode === "empty" ? "" : "data: beat\n\n"); }, 50);
      request.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      return new Response(stream.body, { headers: { "content-type": "text/event-stream" } });
    }));
    try {
      const response = await get();
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await first(reader);
      await failedBody(reader);
      await deadline(stream.cancelled, "source cancellation");
      expect((await deadline(signalSeen.promise, "signal capture")).aborted).toBe(true);
      expect(stream.cancellations()).toBe(1);
    } finally { clearInterval(timer); }
  });

  it.each(["empty", "heartbeat"])("%s has an exact deterministic deadline", async mode => {
    const stream = source();
    let timer: ReturnType<typeof setInterval> | undefined;
    const h = await harness(request => {
      timer = setInterval(() => stream.enqueue(mode === "empty" ? "" : "data: beat\n\n"), 100);
      request.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      return new Response(stream.body);
    });
    vi.useFakeTimers();
    const done = h.start();
    try {
      await deadline(h.res.written.promise, "initial output");
      await advance(mode === "empty" ? 299 : 1_499);
      expect(h.res.destroyed).toBe(false);
      await advance(1);
      await deadline(done, "timeout releases pump");
      await deadline(stream.cancelled, "timed-out source cancellation");
      expect(h.res.destroyed).toBe(true);
      expect(h.res.writableEnded).toBe(false);
      expect(h.errors).toEqual([]);
    } finally { clearInterval(timer); }
  });

  it("nonempty source bytes rearm idle even while token-prefix holdback prevents output", async () => {
    const stream = source("");
    const entered = gate();
    const h = await harness(() => { entered.resolve(); return new Response(stream.body); });
    vi.useFakeTimers();
    const done = h.start();
    await deadline(entered.promise, "source entry");
    await advance(0);
    for (const byte of "PRIVATE") {
      await advance(200);
      expect(h.res.destroyed).toBe(false);
      stream.enqueue(byte);
      await advance(0);
    }
    // Duration remains absolute, even when every byte is held for token disambiguation.
    await advance(99);
    expect(h.res.destroyed).toBe(false);
    await advance(1);
    await deadline(done, "duration while holding source bytes");
    await deadline(stream.cancelled, "held source cancellation");
    expect(h.res.destroyed).toBe(true);
    expect(h.res.chunks).toEqual([]);
    expect(h.res.writableEnded).toBe(false);
  });

  it("the default maximum duration is 300000 ms despite continuing nonempty progress", async () => {
    const stream = source();
    let timer: ReturnType<typeof setInterval> | undefined;
    const h = await harness(request => {
      timer = setInterval(() => stream.enqueue("data: beat\n\n"), 10_000);
      request.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      return new Response(stream.body);
    }, {});
    vi.useFakeTimers();
    const done = h.start();
    try {
      await deadline(h.res.written.promise, "default duration start");
      await advance(299_999);
      expect(h.res.destroyed).toBe(false);
      await advance(1);
      await deadline(done, "default duration timeout");
      await deadline(stream.cancelled, "default duration cancellation");
      expect(h.res.destroyed).toBe(true);
      expect(h.res.writableEnded).toBe(false);
    } finally { clearInterval(timer); }
  });

  it("a stopped reader times out during drain without reading another source chunk", async () => {
    const stream = source(), signalSeen = gate<AbortSignal>();
    const h = await harness(request => { signalSeen.resolve(request.signal); return new Response(stream.body); }, limits, new Sink(true));
    vi.useFakeTimers();
    const done = h.start();
    await deadline(h.res.written.promise, "backpressured output");
    stream.enqueue("queued but not forwarded");
    await advance(299);
    expect(h.res.destroyed).toBe(false);
    expect(h.res.writableNeedDrain).toBe(true);
    await advance(1);
    await deadline(done, "drain wait released");
    await deadline(stream.cancelled, "backpressure cancellation");
    expect(h.res.destroyed).toBe(true);
    expect(h.res.writableEnded).toBe(false);
    expect(h.res.listenerCount("drain")).toBe(0);
    expect(Buffer.concat(h.res.chunks).toString()).toBe(FIRST);
    expect((await deadline(signalSeen.promise, "signal")).aborted).toBe(true);
  });

  it("successful drain rearms idle, but final output still has a deadline after end()", async () => {
    const stream = source(), h = await harness(() => new Response(stream.body), limits, new Sink(true));
    vi.useFakeTimers();
    const done = h.start();
    await deadline(h.res.written.promise, "first write");
    await advance(250);
    h.res.release!();
    await advance(0);
    await advance(299);
    expect(h.res.destroyed).toBe(false);
    await advance(1);
    await deadline(done, "idle after drain");
    expect(h.res.destroyed).toBe(true);
  });

  it.each(["idle", "duration"])("%s remains armed after source EOF and end until actual transport finish", async kind => {
    const stream = source(); stream.close();
    const signalSeen = gate<AbortSignal>();
    const h = await harness(request => { signalSeen.resolve(request.signal); return new Response(stream.body); },
      kind === "idle" ? limits : { streamIdleMs: 1_000, streamDurationMs: 300 }, new Sink(true, 1024));
    vi.useFakeTimers();
    const done = h.start();
    await deadline(h.res.written.promise, "accepted final output");
    await deadline(done, "queued end");
    expect(h.res.writableEnded).toBe(true);
    expect(h.res.writableFinished).toBe(false);
    await advance(300);
    await deadline(h.res.closed.promise, "unfinished output destroyed");
    expect(h.res.writableFinished).toBe(false);
    expect((await deadline(signalSeen.promise, "signal")).aborted).toBe(true);
  });

  it("HEAD cancels its body but retains the deadline through final transport completion", async () => {
    class FinalSink extends Sink {
      readonly finalizing = gate();
      override _final(callback: () => void) { this.release = callback; this.finalizing.resolve(); }
    }
    const stream = source(), sink = new FinalSink();
    const h = await harness(() => new Response(stream.body), limits, sink, undefined, true, "HEAD");
    vi.useFakeTimers();
    const done = h.start();
    await deadline(sink.finalizing.promise, "HEAD final output");
    await deadline(done, "HEAD queued end");
    await deadline(stream.cancelled, "unused HEAD body cancellation");
    expect(sink.writableFinished).toBe(false);
    await advance(300);
    await deadline(sink.closed.promise, "HEAD final output timeout");
    expect(sink.writableFinished).toBe(false);
    expect(stream.cancellations()).toBe(1);
  });

  it("response arrival rearms idle and normal finish removes both timers", async () => {
    const entered = gate(), release = gate<Response>(), stream = source();
    const h = await harness(() => { entered.resolve(); return deadline(release.promise, "response release"); });
    vi.useFakeTimers();
    const done = h.start();
    try {
      await deadline(entered.promise, "handler entry");
      await advance(250);
      release.resolve(new Response(stream.body));
      await deadline(h.res.written.promise, "response arrival");
      await advance(299);
      expect(h.res.destroyed).toBe(false);
      stream.close();
      await deadline(done, "normal EOF");
      await deadline(h.res.closed.promise, "transport finish");
      expect(h.res.writableFinished).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(stream.cancellations()).toBe(0);
    } finally { release.resolve(new Response("late")); }
  });

  it("buffered mounts ignore the seam, even while their handler waits past both limits", async () => {
    const entered = gate<AbortSignal>(), release = gate<Response>();
    const h = await harness(request => { entered.resolve(request.signal); return deadline(release.promise, "buffered release"); },
      { streamIdleMs: 1, streamDurationMs: 2 }, undefined, undefined, false);
    vi.useFakeTimers();
    const done = h.start();
    try {
      const signal = await deadline(entered.promise, "buffered handler");
      await advance(2_000);
      expect(signal.aborted).toBe(false);
      expect(h.res.headersSent).toBe(false);
      expect(h.errors).toEqual([]);
      release.resolve(new Response("buffered"));
      await deadline(done, "buffered completion");
      expect(h.res.statusCode).toBe(200);
      expect(Buffer.concat(h.res.chunks).toString()).toBe("buffered");
    } finally { release.resolve(new Response("late")); }
  });

  it("inherited seam values cannot replace the fixed 30000 ms default", async () => {
    const entered = gate(), release = gate<Response>();
    const h = await harness(() => { entered.resolve(); return deadline(release.promise, "inherited options release"); },
      Object.create({ streamIdleMs: 1, streamDurationMs: 2 }) as Limits);
    vi.useFakeTimers();
    const done = h.start();
    try {
      await deadline(entered.promise, "default timer start");
      await advance(29_999);
      expect(h.errors).toEqual([]);
      await advance(1);
      await deadline(done, "default idle timeout");
      expect(h.errors).toEqual([{ status: 504, code: "custom_http_stream_idle_timeout", message: "Custom HTTP stream made no progress for 30000 ms" }]);
    } finally { release.resolve(new Response("late")); }
  });
});

it("ASGI idle after the first event cancels only that loopback request and preserves the same child", async () => {
  const venv = process.env.ASGI_TEST_VENV;
  expect(Boolean(venv), "NOT_RUN: ASGI_TEST_VENV must name the prepared real uvicorn venv").toBe(true);
  if (!venv) throw new Error("NOT_RUN: missing ASGI_TEST_VENV");
  expect(existsSync(path.join(venv, "bin/python")), "prepared Python exists").toBe(true);
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-asgi-limits-"));
  dirs.push(root);
  await copyFile(FIXTURE, path.join(root, "app.py"));
  await symlink(venv, path.join(root, ".venv"), "dir");
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: {
    mounts: [{ prefix: "/python/", asgi: "app:app", authorize: operation, stream: true }]
  } }));
  const get = await serve(root, { streamIdleMs: 600, streamDurationMs: 3_000 });
  const inspect = async () => await deadline((await get("/python/inspect")).json(), "child PID") as { pid: number };
  const pid = (await inspect()).pid;
  const response = await get("/python/sse?id=idle");
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  await first(reader);
  await failedBody(reader);
  const observed = await deadline((async () => {
    for (;;) {
      const state = await deadline((await get("/python/stream-state?id=idle")).json(), "ASGI disconnect state") as {
        pid: number; disconnected: boolean; generator_closed: boolean; closed: boolean; eof: boolean; released: boolean;
      };
      if (state.disconnected && state.generator_closed && state.closed) return state;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  })(), "ASGI generator cleanup", 2_000);
  expect(observed).toMatchObject({ pid, disconnected: true, generator_closed: true, eof: false, released: false });
  expect(await deadline((await get("/python/state")).json(), "healthy child")).toEqual({ started: true });
  expect((await inspect()).pid).toBe(pid);
  const sibling = (await get("/python/sse?id=sibling")).body!.getReader();
  await first(sibling);
  await deadline((await get("/python/stream-state?id=sibling&release=1")).json(), "release sibling");
  const tail = await deadline((async () => {
    let text = "";
    for (;;) { const next = await sibling.read(); if (next.done) return text; text += Buffer.from(next.value).toString(); }
  })(), "healthy sibling EOF");
  expect(tail).toBe("data: last\n\n");
  expect((await inspect()).pid).toBe(pid);
}, 25_000);
