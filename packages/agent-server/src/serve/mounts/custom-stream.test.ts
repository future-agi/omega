import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { importUserModule } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import type { ServeAuthHandlers } from "../auth/actions.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import { createCustomMount } from "./custom.js";
import { SERVE_MOUNTS } from "./index.js";
import type { ServeMountContext } from "./types.js";

const N = 1_048_576;
const upstreamToken = "ababab_PRIVATE_UPSTREAM_SENTINEL";
const operation = { method: "GET", path: "/studio/v1/info" };
const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
type Handler = (request: Request) => Response | Promise<Response>;
type Middleware = (request: Request, next: () => Promise<Response>) => Response | Promise<Response>;
function gate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function deadline<T>(promise: Promise<T>, label = "fixture progress"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline: ${label}`)), 3_000);
    })]);
  } finally { clearTimeout(timer); }
}
// An event-loop checkpoint, never a sleep or an automatic fixture-gate release.
const checkpoint = () => deadline(new Promise<void>(resolve => setImmediate(resolve)));
function source(chunks: Uint8Array[], finish?: Promise<void>) {
  let reads = 0, cancellations = 0;
  const cancelled = gate(), waiting = gate();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = chunks[reads++];
      if (chunk) controller.enqueue(chunk);
      else { waiting.resolve(); if (finish) await deadline(finish, "source EOF gate"); controller.close(); }
    },
    cancel() { cancellations++; cancelled.resolve(); }
  }, { highWaterMark: 0 });
  return { body, cancelled: cancelled.promise, waiting: waiting.promise, reads: () => reads, cancellations: () => cancellations };
}
const bytes = (text: string) => new TextEncoder().encode(text);
async function project(handler: Handler, middleware?: Middleware, extra: Record<string, unknown> = { stream: true }) {
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-stream-"));
  dirs.push(root);
  await writeFile(path.join(root, "routes.mjs"), `let handler, middleware;
export function configure(h, m) { handler = h; middleware = m; }
export function app(request) { return handler(request); }
export function around(request, next) { return middleware(request, next); }
`);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: {
    mounts: [{ prefix: "/stream/", module: "./routes.mjs", export: "app", authorize: operation, ...extra }],
    middleware: middleware ? [{ module: "./routes.mjs", export: "around" }] : []
  } }));
  const module = await importUserModule("./routes.mjs", root);
  module.configure(handler, middleware);
  return root;
}
async function serve(handler: Handler, middleware?: Middleware, extra: Record<string, unknown> = { stream: true }, auth: ServeAuthHandlers = {}) {
  const mount = await createCustomMount(await project(handler, middleware, extra));
  closers.push(() => mount.close());
  const upstream = createServer((_req, res) => res.end("builtin"));
  await deadline(new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve)));
  closers.push(() => new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const token = mintServeToken();
  let draining = false;
  const front = await startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: upstreamToken },
    origins: new ServeOriginPolicy(["https://allowed.example"]), studioPage: false, auth,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => draining, mounts: [mount, ...SERVE_MOUNTS] });
  closers.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/stream/`;
  const get = (init: RequestInit = {}) => deadline(fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } }), "response headers");
  return { get, url, token, close: () => front.close(0), drain: () => { draining = true; } };
}
async function prefix(reader: ReadableStreamDefaultReader<Uint8Array>, length: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < length) {
    const next = await deadline(reader.read(), "early bytes before EOF");
    expect(next.done).toBe(false);
    chunks.push(next.value!); size += next.value!.byteLength;
  }
  return Buffer.concat(chunks);
}
async function remainder(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await deadline(reader.read(), "body completion");
    if (next.done) return Buffer.concat(chunks);
    chunks.push(next.value);
  }
}
async function aborted(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try { next = await deadline(reader.read(), "abnormal body termination"); }
    catch (error) {
      expect(String(error)).not.toContain("Deadline:");
      return Buffer.concat(chunks);
    }
    expect(next.done, "must abort, not produce a successful EOF").toBe(false);
    chunks.push(next.value!);
  }
}
afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await deadline(close(), "fixture cleanup"); }
  finally { await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true }))); }
});

// Deterministic transport for backpressure, prefix holdback and delayed output completion.
// Other cases use the authenticated real HTTP front.
class Sink extends Writable {
  headersSent = false;
  statusCode = 0;
  readonly chunks: Buffer[] = [];
  written = gate();
  release: (() => void) | undefined;
  constructor(highWaterMark = 1) { super({ highWaterMark }); }
  writeHead(status: number) { this.statusCode = status; this.headersSent = true; return this; }
  flushHeaders() {}
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.chunks.push(Buffer.from(chunk)); this.release = callback; this.written.resolve();
  }
}
async function pump(handler: Handler, res = new Sink()) {
  const mount = await createCustomMount(await project(handler));
  closers.push(() => mount.close());
  const incoming = Object.assign(new PassThrough(), { url: "/stream/", headers: {} });
  incoming.end();
  const req = incoming as unknown as IncomingMessage;
  res.on("error", () => undefined);
  const context = { req, res: res as unknown as ServerResponse, cors: {}, method: "GET", pathname: "/stream/",
    studioPage: false, tokenAccepted: true, upstream: { token: upstreamToken, host: "127.0.0.1", port: 1 },
    authorize: async () => undefined, draining: () => false,
    sendError: () => { throw new Error("Unexpected pre-header failure"); }
  } as unknown as ServeMountContext;
  const done = Promise.resolve(mount.handle(context));
  return { req, res, done };
}

describe("opt-in custom Fetch streaming", () => {
  it("F1: flushes headers and a short SSE event before gated EOF, retaining mount header policy", async () => {
    const finish = gate();
    const stream = source([bytes("data: ok\n\n")], finish.promise);
    const s = await serve(() => new Response(stream.body, { headers: {
      "content-type": "text/event-stream", "content-length": "999", "transfer-encoding": "chunked",
      connection: "x-private", "x-private": "drop", "set-cookie": "drop=x", "www-authenticate": "Basic",
      "access-control-allow-origin": "*", vary: "Accept", "cache-control": "private", "x-kept": "yes"
    } }));
    try {
      const response = await s.get({ headers: { origin: "https://allowed.example" } });
      expect(response.headers.get("content-length")).toBeNull();
      for (const name of ["x-private", "set-cookie", "www-authenticate"]) expect(response.headers.get(name)).toBeNull();
      expect(response.headers.get("x-kept")).toBe("yes");
      expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
      expect(response.headers.get("vary")?.toLowerCase()).toContain("origin");
      expect(response.headers.get("vary")).toContain("Accept");
      expect(response.headers.get("cache-control")).toBe("private");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const reader = response.body!.getReader();
      expect((await prefix(reader, 10)).toString()).toBe("data: ok\n\n");
      finish.resolve();
      expect((await remainder(reader)).length).toBe(0);
    } finally { finish.resolve(); }
  });

  it("F2: preserves early opaque binary bytes and split UTF-8 without SSE detection", async () => {
    const finish = gate();
    const chunks = [Uint8Array.of(0, 128, 255, 0xe2), Uint8Array.of(0x82), Uint8Array.of(0xac, 1)];
    const s = await serve(() => new Response(source(chunks, finish.promise).body));
    try {
      const reader = (await s.get()).body!.getReader();
      const early = await prefix(reader, 7);
      expect(early).toEqual(Buffer.concat(chunks));
      finish.resolve();
      expect((await remainder(reader)).length).toBe(0);
    } finally { finish.resolve(); }
  });

  it.each(["drain", "close", "error"])("F3/F8: stops reads at write(false), resumes only on drain, handles %s", async terminal => {
    const stream = source([bytes("first"), bytes("second")]);
    const signalSeen = gate<AbortSignal>();
    const { res, done } = await pump(request => { signalSeen.resolve(request.signal); return new Response(stream.body); });
    await deadline(res.written.promise);
    await checkpoint();
    expect(stream.reads()).toBe(1);
    const signal = await deadline(signalSeen.promise);
    if (terminal === "drain") {
      res.written = gate(); res.release!();
      await deadline(res.written.promise);
      expect(stream.reads()).toBe(2);
      res.release!();
      await deadline(done);
      expect(res.writableEnded).toBe(true);
      expect(Buffer.concat(res.chunks).toString()).toBe("firstsecond");
    } else {
      res.destroy(terminal === "error" ? new Error("PRIVATE_FAILURE") : undefined);
      await deadline(done);
      await deadline(stream.cancelled);
      expect(signal.aborted).toBe(true);
      expect(stream.reads()).toBe(1);
      expect(stream.cancellations()).toBe(1);
      expect(res.writableEnded).toBe(false);
    }
  });

  it.each(["close", "error", "finish"])("F-repair-2: monitors accepted final bytes until %s, not merely end()", async terminal => {
    const signalSeen = gate<AbortSignal>();
    let aborts = 0;
    const { req, res, done } = await pump(request => {
      signalSeen.resolve(request.signal);
      request.signal.addEventListener("abort", () => { aborts++; });
      return new Response(source([bytes("final")]).body);
    }, new Sink(1024));
    try {
      await deadline(res.written.promise);
      await deadline(done, "source EOF and end before delayed write completion");
      const signal = await deadline(signalSeen.promise);
      expect(res.writableNeedDrain).toBe(false);
      expect(res.writableEnded).toBe(true);
      expect(res.writableFinished).toBe(false);
      expect(signal.aborted).toBe(false);
      expect(Buffer.concat(res.chunks).toString()).toBe("final");
      const closed = gate(); res.once("close", () => closed.resolve());
      if (terminal === "finish") res.release!();
      else res.destroy(terminal === "error" ? new Error("PRIVATE_FAILURE") : undefined);
      await deadline(closed.promise, "delayed transport terminal event");
      expect(res.writableFinished).toBe(terminal === "finish");
      expect(signal.aborted).toBe(terminal !== "finish");
      expect(aborts).toBe(terminal === "finish" ? 0 : 1);
      expect(req.listenerCount("aborted")).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
      expect(res.listenerCount("finish")).toBe(0);
      expect(res.listenerCount("error")).toBe(1); // Only the fixture's error observer remains.
    } finally { res.destroy(); }
  });

  it("F4: withholds both protected tokens at every byte split, one-byte chunks and overlapping prefixes", async () => {
    let selected: ReturnType<typeof source>;
    let release = gate();
    const s = await serve(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes("data: ok\n\n")); },
      async pull(controller) {
        await deadline(release.promise, "release protected bytes");
        const reader = selected.body.getReader();
        try { for (;;) { const next = await reader.read(); if (next.done) break; controller.enqueue(next.value); } controller.close(); }
        finally { reader.releaseLock(); }
      },
      cancel() { return selected.body.cancel(); }
    }, { highWaterMark: 0 })));
    for (const token of [upstreamToken, s.token]) {
      const secret = bytes(token);
      const splits = Array.from({ length: secret.length - 1 }, (_, index) => [secret.slice(0, index + 1), secret.slice(index + 1)]);
      splits.push([...secret].map(byte => Uint8Array.of(byte)));
      for (const chunks of splits) {
        release = gate(); selected = source(chunks);
        const reader = (await s.get()).body!.getReader();
        expect((await prefix(reader, 10)).toString()).toBe("data: ok\n\n");
        release.resolve();
        const leaked = await aborted(reader);
        expect(leaked.length, "no bytes of the pending complete token may escape").toBe(0);
      }
    }
  }, 30_000);

  it("F4/F-repair-3: withholds an incomplete token prefix until genuine EOF", async () => {
    const finish = gate();
    const incomplete = upstreamToken.slice(0, -1);
    const stream = source([bytes(incomplete)], finish.promise);
    const { res, done } = await pump(() => new Response(stream.body), new Sink(1024));
    try {
      await deadline(stream.waiting, "adapter read past prefix and reached EOF gate");
      expect(res.headersSent).toBe(true);
      expect(res.chunks).toEqual([]);
      expect(res.writableEnded).toBe(false);
      finish.resolve();
      await deadline(res.written.promise, "prefix flushed after EOF");
      expect(Buffer.concat(res.chunks).toString()).toBe(incomplete);
      res.release!();
      await deadline(done);
      expect(res.writableEnded).toBe(true);
    } finally { finish.resolve(); res.destroy(); }
  });

  it.each(["error", "cancel"])("F-repair-3: never flushes a held prefix on %s", async terminal => {
    const release = gate(), waiting = gate(), cancelled = gate();
    const incomplete = upstreamToken.slice(0, -1);
    let reads = 0, signal: AbortSignal | undefined;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (++reads === 1) { controller.enqueue(bytes(incomplete)); return; }
        waiting.resolve(); await deadline(release.promise, "abnormal prefix termination gate");
        throw new Error("PRIVATE_FAILURE");
      },
      cancel() { cancelled.resolve(); }
    }, { highWaterMark: 0 });
    const { res, done } = await pump(request => { signal = request.signal; return new Response(body); }, new Sink(1024));
    try {
      await deadline(waiting.promise, "adapter consumed prefix without EOF");
      expect(res.chunks).toEqual([]);
      if (terminal === "error") release.resolve(); else res.destroy();
      await deadline(done, "abnormal prefix termination");
      if (terminal === "cancel") await deadline(cancelled.promise);
      expect(signal!.aborted).toBe(true);
      expect(res.chunks).toEqual([]);
      expect(res.destroyed).toBe(true);
      expect(res.writableEnded).toBe(false);
    } finally { release.resolve(); res.destroy(); }
  });

  it.each(["location", "x-custom", "set-cookie"])("F5: scans %s before headers commit/filtering and cancels the source", async name => {
    const stream = source([bytes("unused")]);
    const s = await serve(() => new Response(stream.body, { headers: { [name]: upstreamToken } }));
    const response = await s.get();
    expect(response.status).toBe(500);
    const text = await deadline(response.text());
    expect(text).toContain("custom_http_error"); expect(text).not.toContain(upstreamToken);
    await deadline(stream.cancelled);
    expect(stream.reads()).toBe(0);
  });

  it.each([N - 1, N, N + 1])("F6: counts raw bytes across small chunks at %i", async size => {
    const finish = gate();
    const chunks = [bytes("!")];
    for (let remaining = size - 1; remaining > 0; remaining -= 4096) chunks.push(new Uint8Array(Math.min(remaining, 4096)).fill(120));
    const stream = source(chunks.slice(1));
    const s = await serve(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(chunks[0]!); },
      async pull(controller) {
        await deadline(finish.promise);
        const reader = stream.body.getReader();
        try { const next = await reader.read(); if (next.done) controller.close(); else controller.enqueue(next.value); }
        finally { reader.releaseLock(); }
      }, cancel() { return stream.body.cancel(); }
    }, { highWaterMark: 0 })));
    try {
      const response = await s.get();
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await prefix(reader, 1)).toString()).toBe("!"); finish.resolve();
      if (size <= N) expect((await remainder(reader)).length + 1).toBe(size);
      else { expect((await aborted(reader)).length + 1).toBeLessThanOrEqual(N); await deadline(stream.cancelled); }
    } finally { finish.resolve(); }
  });

  it.each(["oversize", "endless"])("F6: %s overflow aborts rather than ending successfully", async mode => {
    const release = gate(), cancelled = gate();
    const s = await serve(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes("!")); },
      async pull(controller) { await deadline(release.promise); controller.enqueue(new Uint8Array(mode === "oversize" ? N + 1 : 8192).fill(120)); },
      cancel() { cancelled.resolve(); }
    }, { highWaterMark: 0 })));
    try {
      const reader = (await s.get()).body!.getReader();
      await prefix(reader, 1); release.resolve();
      expect((await aborted(reader)).length).toBeLessThanOrEqual(N - 1);
      await deadline(cancelled.promise);
    } finally { release.resolve(); }
  });

  it("F8: disconnect before headers aborts once, cancels a late Response and permits a sibling request", async () => {
    const entered = gate(), released = gate(), cancelled = gate(), abortedSignal = gate();
    let calls = 0, aborts = 0;
    const s = await serve(async request => {
      if (++calls > 1) return new Response("healthy");
      request.signal.addEventListener("abort", () => { aborts++; abortedSignal.resolve(); }, { once: true });
      entered.resolve(); await deadline(released.promise);
      return new Response(new ReadableStream({ cancel() { cancelled.resolve(); } }, { highWaterMark: 0 }));
    });
    const req = httpRequest(s.url, { headers: { authorization: `Bearer ${s.token}` } });
    req.on("error", () => undefined); req.end();
    try {
      await deadline(entered.promise); req.destroy();
      await deadline(abortedSignal.promise);
      released.resolve(); await deadline(cancelled.promise);
      expect(aborts).toBe(1);
      expect(await deadline((await s.get()).text())).toBe("healthy");
    } finally { req.destroy(); released.resolve(); }
  });

  it.each(["client", "shutdown"])("F8: %s disconnect mid-body cancels source and request signal exactly once", async mode => {
    const entered = gate(), finish = gate(), abortedSignal = gate();
    let aborts = 0;
    const stream = source([bytes("data: ok\n\n")], finish.promise);
    const s = await serve(request => {
      request.signal.addEventListener("abort", () => { aborts++; abortedSignal.resolve(); });
      entered.resolve(); return new Response(stream.body);
    });
    const controller = new AbortController();
    try {
      const reader = (await s.get({ signal: controller.signal })).body!.getReader();
      await prefix(reader, 10); await deadline(entered.promise);
      if (mode === "client") controller.abort(); else await deadline(s.close());
      await deadline(abortedSignal.promise); await deadline(stream.cancelled);
      expect(aborts).toBe(1); expect(stream.cancellations()).toBe(1);
    } finally { finish.resolve(); controller.abort(); }
  });

  it.each(["clone", "transform", "replace"])("F-repair-1: %s middleware keeps the selected signal-aware producer alive", async mode => {
    const finish = gate();
    const discarded = source([bytes("unused")]);
    const calls: string[] = [];
    let signal: AbortSignal | undefined;
    const live = (request: Request) => {
      let abort = () => {};
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          abort = () => controller.error(new Error("request aborted"));
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) abort(); else controller.enqueue(bytes("data: ok\n\n"));
        },
        async pull(controller) {
          await deadline(finish.promise, "selected signal-aware producer EOF gate");
          if (request.signal.aborted) return;
          request.signal.removeEventListener("abort", abort);
          controller.enqueue(bytes("data: done\n\n")); controller.close();
        },
        cancel() { request.signal.removeEventListener("abort", abort); }
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
    };
    const s = await serve(request => {
      calls.push("handler"); signal = request.signal;
      return mode === "replace" ? new Response(discarded.body) : live(request);
    }, async (request, next) => {
      calls.push("in"); const response = await next(); calls.push("out");
      if (mode === "clone") return response.clone();
      if (mode === "replace") return live(request);
      return new Response(response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { controller.enqueue(chunk); }
      })), { headers: response.headers });
    });
    try {
      const reader = (await s.get()).body!.getReader();
      expect((await prefix(reader, 10)).toString()).toBe("data: ok\n\n");
      expect(signal!.aborted).toBe(false);
      expect(calls).toEqual(["in", "handler", "out"]);
      if (mode === "replace") {
        await deadline(discarded.cancelled, "genuinely discarded body cancellation");
        expect(discarded.reads()).toBe(0);
        expect(discarded.cancellations()).toBe(1);
      }
      finish.resolve();
      expect((await remainder(reader)).toString()).toBe("data: done\n\n");
      expect(signal!.aborted).toBe(false);
    } finally { finish.resolve(); }
  });

  it.each(["record", "short", "replace", "failure", "twice"])("F9: single middleware chain with %s ownership", async mode => {
    const calls: string[] = [];
    const stream = source([bytes("data: ok\n\n")]);
    let signal: AbortSignal | undefined;
    const s = await serve(request => { calls.push("handler"); signal = request.signal; return new Response(stream.body); }, async (_request, next) => {
      calls.push("in");
      if (mode === "short") return new Response("short");
      const response = await next(); calls.push("out");
      if (mode === "failure") throw new Error("PRIVATE_FAILURE");
      if (mode === "twice") { try { await next(); } catch {} return response; }
      return mode === "replace" ? new Response("replacement") : response;
    });
    const response = await s.get();
    const text = await deadline(response.text());
    expect(calls).toEqual(mode === "short" ? ["in"] : ["in", "handler", "out"]);
    if (mode === "record") expect(text).toBe("data: ok\n\n");
    else if (mode === "short") expect(text).toBe("short");
    else {
      await deadline(stream.cancelled); expect(stream.reads()).toBe(0);
      expect(signal!.aborted).toBe(mode !== "replace");
      if (mode === "replace") expect(text).toBe("replacement");
      else { expect(response.status).toBe(500); expect(text).not.toContain("PRIVATE_FAILURE"); }
    }
  });

  it("F9: a deferred next cannot enter the handler after client cancellation", async () => {
    const entered = gate(), release = gate(), signalAborted = gate(), nextRejected = gate();
    let handlers = 0;
    const s = await serve(() => { handlers++; return new Response("wrong"); }, async (request, next) => {
      request.signal.addEventListener("abort", () => signalAborted.resolve());
      entered.resolve(); await deadline(release.promise);
      try { await next(); } catch { nextRejected.resolve(); }
      return new Response("late");
    });
    const req = httpRequest(s.url, { headers: { authorization: `Bearer ${s.token}` } });
    req.on("error", () => undefined); req.end();
    try {
      await deadline(entered.promise); req.destroy(); await deadline(signalAborted.promise);
      release.resolve(); await deadline(nextRejected.promise); expect(handlers).toBe(0);
    } finally { req.destroy(); release.resolve(); }
  });

  it("F10: HEAD cancels without pulling an endless body", async () => {
    const finish = gate();
    const stream = source([bytes("never pull")], finish.promise);
    const s = await serve(() => new Response(stream.body, { headers: { "x-head": "yes" } }));
    try {
      const response = await s.get({ method: "HEAD" });
      expect(response.status).toBe(200); expect(response.headers.get("x-head")).toBe("yes");
      expect(await deadline(response.text())).toBe("");
      await deadline(stream.cancelled); expect(stream.reads()).toBe(0);
    } finally { finish.resolve(); }
  });

  it.each([200, 204, 205, 304])("F10: preserves null-body status %i", async status => {
    const s = await serve(() => new Response(null, { status }));
    const response = await s.get();
    expect(response.status).toBe(status); expect(await deadline(response.text())).toBe("");
  });

  it("F10: a late body exception aborts, with no appended JSON or successful end", async () => {
    const release = gate();
    const s = await serve(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes("data: ok\n\n")); },
      async pull() { await deadline(release.promise); throw new Error("PRIVATE_FAILURE"); }
    }, { highWaterMark: 0 })));
    try {
      const reader = (await s.get()).body!.getReader();
      expect((await prefix(reader, 10)).toString()).toBe("data: ok\n\n"); release.resolve();
      expect((await aborted(reader)).length).toBe(0);
    } finally { release.resolve(); }
  });

  it.each([{}, { stream: false }])("regression: omitted/false stays buffered with content length", async extra => {
    const s = await serve(() => new Response("buffered"), undefined, extra);
    const response = await s.get();
    expect(response.headers.get("content-length")).toBe("8"); expect(await deadline(response.text())).toBe("buffered");
  });

  it.each(["true", 1, null, {}])("regression: nonboolean stream %j fails startup", async stream => {
    const root = await project(() => new Response("unused"), undefined, { stream });
    await expect(createCustomMount(root)).rejects.toThrow("Invalid custom HTTP configuration");
  });

  it("regression: inherited stream never opts a mount into streaming", async () => {
    const root = await project(() => new Response("buffered"), undefined, {});
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "stream");
    let mount: Awaited<ReturnType<typeof createCustomMount>>;
    try {
      Object.defineProperty(Object.prototype, "stream", { configurable: true, value: true });
      mount = await createCustomMount(root);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "stream", previous); else Reflect.deleteProperty(Object.prototype, "stream");
    }
    closers.push(() => mount.close());
    const req = Object.assign(new PassThrough(), { url: "/stream/", headers: {} }); req.end();
    let reply: Record<string, unknown> = {};
    const res = Object.assign(new PassThrough(), { writeHead: (_status: number, headers: Record<string, unknown>) => { reply = headers; } });
    await deadline(Promise.resolve(mount.handle({ req, res, method: "GET", pathname: "/stream/", cors: {}, tokenAccepted: true,
      upstream: { token: upstreamToken }, authorize: async () => undefined, draining: () => false,
      sendError: () => { throw new Error("unexpected refusal"); }
    } as unknown as ServeMountContext)));
    expect(reply["content-length"]).toBe(8);
  });

  it("regression: ASGI stream:true reaches child startup rather than configuration refusal", async () => {
    const root = await project(() => new Response("unused"));
    await writeFile(path.join(root, "app.py"), "raise RuntimeError('must not launch')\n");
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: {
      mounts: [{ prefix: "/python/", asgi: "app:app", stream: true, authorize: operation }]
    } }));
    await expect(createCustomMount(root)).rejects.toThrow("Custom ASGI mount /python/ failed to start:");
  });

  it("regression: auth, origin, request bytes, raw target and drain checks precede stream producers", async () => {
    let calls = 0;
    const s = await serve(() => { calls++; return new Response("ok"); });
    expect((await deadline(fetch(s.url))).status).toBe(401);
    expect((await s.get({ headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await s.get({ headers: { origin: "https://denied.example" } })).status).toBe(403);
    expect((await s.get({ method: "POST", body: "x".repeat(N + 1) })).status).toBe(413);
    const rawStatus = await deadline(new Promise<number>((resolve, reject) => {
      const req = httpRequest(s.url, { path: "/stream/#fragment", headers: { authorization: `Bearer ${s.token}` } }, res => {
        res.resume(); resolve(res.statusCode!);
      });
      req.on("error", reject); req.end();
    }));
    expect(rawStatus).toBe(400);
    s.drain(); expect((await s.get({ method: "POST" })).status).toBe(503); expect(calls).toBe(0);
    expect(await deadline((await s.get()).text())).toBe("ok"); expect(calls).toBe(1);
  });

  it.each([403, 404] as const)("regression: declared authorization %i does not enter the stream chain", async status => {
    let calls = 0;
    const s = await serve(() => { calls++; return new Response("unused"); }, undefined, { stream: true }, {
      "server:read": () => ({ allow: false, status, reason: "refused" })
    });
    expect((await s.get()).status).toBe(status); expect(calls).toBe(0);
  });
});
