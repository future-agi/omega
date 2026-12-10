import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { a2aMount } from "./a2a.js";
import type { ServeMountContext } from "./types.js";

// Use the mount's real StudioClient and frame formatter, with deterministic Studio responses and clock.
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setTimeout: <T>(ms: number, value?: T, options?: { signal?: AbortSignal }) => new Promise<T | undefined>((resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(value); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  })
}));
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});
// Let Readable's real nextTick callbacks and the async mount settle without advancing the poll clock.
const flush = async () => { for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve)); };
const tick = async (ms = 1000) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };
const send = { message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "hello" }] } };
const readPath = "/studio/v1/runs/r1";
type OpenOptions = { rest?: boolean; send?: boolean; legacy?: boolean; blocked?: boolean; metadata?: Record<string, unknown>;
  authorize?: ServeMountContext["authorize"] };
function fixture(metadata?: Record<string, unknown>) {
  const state = { holdRead: false, readAborts: 0, run: { id: "r1", entryId: "greet", threadId: "t1", status: "running", output: "hello",
    ...(metadata === undefined ? {} : { metadata }), updatedAt: "2026-11-16T10:00:00Z" } };
  const seen: string[] = [], server = new EventEmitter();
  const upstream = { host: "127.0.0.1", port: 1, token: Buffer.alloc(32, 65).toString("base64url") };
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname;
    seen.push(pathname);
    if (pathname === readPath && state.holdRead) await new Promise<never>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => { state.readAborts++; reject(signal?.reason); };
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    const value = pathname === "/studio/v1/entries/greet" ? { id: "greet", label: "Greet", status: "ready", runnable: true }
      : pathname === "/studio/v1/threads" ? { id: "t1", entryId: "greet" } : { ...state.run };
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const open = async (options: OpenOptions = {}) => {
    const rest = options.rest ?? false;
    const pathname = rest ? `/a2a/greet/v1/${options.send ? "message:stream" : "tasks/r1:subscribe"}` : "/a2a/greet";
    const method = options.send ? options.legacy ? "message/stream" : "SendStreamingMessage"
      : options.legacy ? "tasks/resubscribe" : "SubscribeToTask";
    const message = options.legacy ? { message: { kind: "message", role: "user", messageId: "m1",
      parts: [{ kind: "text", text: "hello" }] } } : send;
    const params = options.send ? { ...message, ...(options.metadata === undefined ? {} : { metadata: options.metadata }) } : { id: "r1" };
    const body = rest ? options.send ? params : {} : { jsonrpc: "2.0", id: "stream", method, params };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      headers: { "content-type": "application/json", accept: "text/event-stream" }, url: pathname, socket: { server }
    });
    const frames: Array<ReturnType<typeof JSON.parse>> = [];
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableFinished: false, writableEnded: false, writableNeedDrain: false, headersSent: false,
      blocked: options.blocked ?? false,
      writeHead: vi.fn(() => { res.headersSent = true; }),
      write: vi.fn((wire: string) => {
        expect(wire).toMatch(/^data: [^\n]+\n\n$/);
        frames.push(JSON.parse(wire.slice(6)));
        res.writableNeedDrain = res.blocked;
        return !res.blocked;
      }),
      end: vi.fn(() => { res.writableFinished = true; res.writableEnded = true; res.emit("close"); }),
      destroy: vi.fn(() => { res.destroyed = true; res.emit("close"); })
    });
    const authorize = vi.fn(options.authorize ?? (async () => undefined));
    const sendJson = vi.fn((_status: number, _body: unknown) => { res.end(); });
    const pending = Promise.resolve(a2aMount.handle({ req, res, method: "POST", pathname, cors: {}, upstream,
      authorize, draining: () => false, sendJson } as unknown as ServeMountContext));
    const disconnect = async () => { res.destroy(); await pending; };
    cleanups.push(disconnect);
    await flush();
    return { res, frames, pending, disconnect, authorize, sendJson,
      results: () => frames.map((frame) => rest ? frame : frame.result) };
  };
  return { state, seen, server, open, reads: () => seen.filter((path) => path === readPath).length };
}

describe.each([
  { method: "message/stream", send: true, legacy: true },
  { method: "SendStreamingMessage", send: true, legacy: false },
  { method: "tasks/resubscribe", send: false, legacy: true },
  { method: "SubscribeToTask", send: false, legacy: false }
])("A2A task stream metadata via $method", ({ send: sending, legacy }) => {
  it.each([
    { name: "carries validated metadata on every ordered status and artifact update", metadata: { trace: "x" } },
    { name: "keeps metadata-free stream frames byte-identical", metadata: undefined }
  ])("$name", async ({ metadata }) => {
    const f = fixture(metadata === undefined ? undefined : {
      a2aTask: metadata, workflowResumes: { answer: "internal" }, foreign: { private: true }
    });
    const md = metadata === undefined ? {} : { metadata };
    const stream = await f.open({ send: sending, legacy, ...md });
    const status = (state: string) => ({ state, ...(legacy ? {} : { timestamp: f.state.run.updatedAt }) });
    const initial = { ...(legacy ? { kind: "task" } : {}), id: "r1", contextId: "t1",
      status: status(legacy ? "working" : "TASK_STATE_WORKING"), ...md };
    expect(stream.results()).toEqual([legacy ? initial : { task: initial }]);
    f.state.run.status = "waiting"; await tick();
    expect(stream.res.writableFinished).toBe(false);
    f.state.run.status = "running"; await tick();
    f.state.run.status = "succeeded"; await tick(); await stream.pending;
    const common = { taskId: "r1", contextId: "t1", ...md };
    const artifact = { ...common, artifact: { artifactId: "r1:output",
      parts: [legacy ? { kind: "text", text: "hello" } : { text: "hello" }] }, append: false, lastChunk: true };
    const updates = legacy ? [
      { kind: "status-update", ...common, status: status("input-required"), final: false },
      { kind: "status-update", ...common, status: status("working"), final: false },
      { kind: "artifact-update", ...artifact },
      { kind: "status-update", ...common, status: status("completed"), final: true }
    ] : [
      { statusUpdate: { ...common, status: status("TASK_STATE_INPUT_REQUIRED") } },
      { statusUpdate: { ...common, status: status("TASK_STATE_WORKING") } },
      { artifactUpdate: artifact },
      { statusUpdate: { ...common, status: status("TASK_STATE_COMPLETED") } }
    ];
    expect(stream.results().slice(1)).toEqual(updates);
    // Exact bytes also pin the no-metadata wire contract, not just parsed object equivalence.
    expect(stream.res.write.mock.calls.map(([wire]) => wire)).toEqual([
      legacy ? initial : { task: initial }, ...updates
    ].map((result) => `data: ${JSON.stringify({ jsonrpc: "2.0", id: "stream", result })}\n\n`));
    expect(stream.res.writableFinished).toBe(true);
  });

  it("emits no update or metadata when the fourth task-policy hook denies delivery", async () => {
    const metadata = { trace: "x" }, f = fixture({ a2aTask: metadata });
    let taskChecks = 0;
    const stream = await f.open({ send: sending, legacy, metadata, authorize: async (_method, path) => {
      if (path !== readPath && path !== `${readPath}/stream`) return undefined;
      // Initial read, stream admission, shared producer read, then queued batch delivery.
      return ++taskChecks === 4 ? 403 : undefined;
    } });
    expect(taskChecks).toBe(2);
    expect(stream.results()).toHaveLength(1);
    expect(stream.results()[0]).toMatchObject(legacy ? { kind: "task", metadata } : { task: { metadata } });
    f.state.run.metadata = { a2aTask: { trace: "revoked" } };
    f.state.run.status = "succeeded"; await tick(); await stream.pending;
    expect(taskChecks).toBe(4);
    expect(f.reads()).toBe(2); // The producer read succeeded; only delivery was refused.
    expect(stream.frames.slice(1)).toEqual([{ jsonrpc: "2.0", id: "stream",
      error: { code: -32000, message: "Operation not permitted" } }]);
    expect(stream.res.writableFinished).toBe(true);
  });
});

describe("A2A shared task stream ordering", () => {
  it.each([false, true])("staggered subscribers share every waiting/working/artifact event in order (send=%s)", async (sending) => {
    const f = fixture(), early = await f.open({ send: sending });
    await tick(400);
    const late = await f.open();
    expect(late.results()).toEqual(early.results());
    f.state.run.status = "waiting"; await tick(600);
    expect(early.results()).toHaveLength(2);
    expect(late.results()).toEqual(early.results());
    // The old second poller would miss the short wait entirely at its offset poll.
    f.state.run.status = "running"; await tick(1000);
    expect(early.results()).toHaveLength(3);
    expect(late.results()).toEqual(early.results());
    f.state.run.status = "succeeded"; await tick(1000);
    expect(early.results()).toHaveLength(5);
    expect(late.results()).toEqual(early.results());
    expect(early.results()[3]).toHaveProperty("artifactUpdate");
    expect(early.results()[4]).toMatchObject({ statusUpdate: { status: { state: "TASK_STATE_COMPLETED" } } });
    expect(early.res.writableFinished).toBe(true);
    expect(late.res.writableFinished).toBe(true);
    expect(f.reads()).toBe(5); // Two independently authorized admissions, then three shared polls.
    await tick(3000);
    expect(f.reads()).toBe(5);
  });

  it("polls Studio once per interval regardless of staggered subscriber count", async () => {
    const f = fixture(); await f.open();
    await tick(400); await f.open();
    expect(f.reads()).toBe(2);
    await tick(600); expect(f.reads()).toBe(3);
    await tick(400); expect(f.reads()).toBe(3);
    await tick(600); expect(f.reads()).toBe(4);
  });

  it("gives a late subscriber the current Task snapshot without replaying earlier events", async () => {
    const f = fixture(), early = await f.open();
    f.state.run.status = "waiting"; await tick();
    await tick(400); const late = await f.open();
    expect(late.results()).toEqual([{ task: { id: "r1", contextId: "t1", status: {
      state: "TASK_STATE_INPUT_REQUIRED", timestamp: f.state.run.updatedAt } } }]);
    f.state.run.status = "running"; await tick(600);
    f.state.run.status = "succeeded"; await tick();
    expect(late.results().slice(1)).toEqual(early.results().slice(2));
    expect(late.results()).toHaveLength(4);
  });

  it("disconnecting the original subscriber never stops another subscriber", async () => {
    const f = fixture(), first = await f.open({ send: true });
    await tick(400); const second = await f.open();
    await first.disconnect();
    f.state.run.status = "waiting"; await tick(600);
    expect(second.results()[1]).toMatchObject({ statusUpdate: { status: { state: "TASK_STATE_INPUT_REQUIRED" } } });
    f.state.run.status = "succeeded"; await tick();
    expect(second.results()).toHaveLength(4);
    expect(second.res.writableFinished).toBe(true);
    expect(first.frames).toHaveLength(1);
    expect(f.reads()).toBe(4);
  });

  it("refuses an unauthorized subscriber without disclosing or disturbing the shared task", async () => {
    const f = fixture(), allowed = await f.open();
    const refused = await f.open({ authorize: async () => 403 });
    expect(refused.sendJson).toHaveBeenCalledWith(403, { jsonrpc: "2.0", id: "stream",
      error: { code: -32000, message: "Operation not permitted" } }, false, {});
    expect(refused.frames).toEqual([]);
    expect(f.reads()).toBe(1);
    f.state.run.status = "succeeded"; await tick();
    expect(allowed.results()).toHaveLength(3);
    expect(allowed.res.writableFinished).toBe(true);
    expect(f.reads()).toBe(2);
  });

  it("reauthorizes subscribers independently and removes only the revoked reader", async () => {
    const f = fixture(); let allowed = true;
    const first = await f.open({ authorize: async () => allowed ? undefined : 403 });
    const second = await f.open(); allowed = false;
    f.state.run.status = "waiting"; await tick();
    expect(first.frames.at(-1)).toMatchObject({ error: { code: -32000, message: "Operation not permitted" } });
    expect(first.res.writableFinished).toBe(true);
    expect(second.results()[1]).toMatchObject({ statusUpdate: { status: { state: "TASK_STATE_INPUT_REQUIRED" } } });
    expect(f.reads()).toBe(3);
    f.state.run.status = "succeeded"; await tick();
    expect(second.results()).toHaveLength(4);
  });

  it("reauthorizes a backpressured subscriber before delivering its queued final batch", async () => {
    const f = fixture(); let allowed = true;
    const slow = await f.open({ authorize: async (_method, path) => path === readPath && !allowed ? 403 : undefined });
    const fast = await f.open();
    slow.res.blocked = true;
    f.state.run.status = "waiting"; await tick();
    expect(slow.frames).toEqual(fast.frames);
    expect(slow.res.writableNeedDrain).toBe(true);
    f.state.run.status = "succeeded"; await tick();
    await fast.pending;
    expect(fast.results()).toEqual([
      { task: { id: "r1", contextId: "t1", status: { state: "TASK_STATE_WORKING", timestamp: f.state.run.updatedAt } } },
      { statusUpdate: { taskId: "r1", contextId: "t1", status: {
        state: "TASK_STATE_INPUT_REQUIRED", timestamp: f.state.run.updatedAt } } },
      { artifactUpdate: { taskId: "r1", contextId: "t1", artifact: { artifactId: "r1:output", parts: [{ text: "hello" }] },
        append: false, lastChunk: true } },
      { statusUpdate: { taskId: "r1", contextId: "t1", status: {
        state: "TASK_STATE_COMPLETED", timestamp: f.state.run.updatedAt } } }
    ]);
    expect(fast.res.writableFinished).toBe(true);
    expect(slow.frames).toHaveLength(2);
    expect(slow.res.writableFinished).toBe(false);
    expect(f.reads()).toBe(4); // Two admissions and two shared polls; the final batch is queued for slow.
    allowed = false;
    await tick(3000);
    expect(f.reads()).toBe(4); // The stopped producer cannot discover this revocation.
    slow.res.blocked = false; slow.res.writableNeedDrain = false; slow.res.emit("drain");
    await flush(); await slow.pending;
    expect(slow.frames.slice(0, 2)).toEqual(fast.frames.slice(0, 2));
    expect(slow.frames.slice(2)).toEqual([{ jsonrpc: "2.0", id: "stream",
      error: { code: -32000, message: "Operation not permitted" } }]);
    expect(slow.res.writableFinished).toBe(true);
    expect(fast.frames).toHaveLength(4);
    await tick(3000);
    expect(f.reads()).toBe(4);
  });

  it("does not reuse a newer pending producer check to deliver an older queued batch", async () => {
    const f = fixture(); let allowed = true, hold = false;
    let release!: (value: undefined) => void;
    const policy = new Promise<undefined>((resolve) => { release = resolve; });
    const slow = await f.open({ authorize: async (_method, path) => {
      if (path !== readPath) return undefined;
      if (!allowed) return 403;
      return hold ? policy : undefined;
    } });
    const fast = await f.open();
    slow.res.blocked = true;
    f.state.run.status = "waiting"; await tick();
    f.state.run.status = "running"; await tick();
    hold = true;
    f.state.run.status = "succeeded"; await tick();
    expect(fast.frames).toHaveLength(5);
    expect(fast.res.writableFinished).toBe(true);
    expect(slow.frames).toHaveLength(2);
    allowed = false;
    slow.res.blocked = false; slow.res.writableNeedDrain = false; slow.res.emit("drain");
    await flush();
    // This allow belongs to the producer check begun before revocation, not a delivery-time check.
    release(undefined); await flush(); await slow.pending;
    expect(slow.frames.slice(0, 2)).toEqual(fast.frames.slice(0, 2));
    expect(slow.frames.slice(2)).toEqual([{ jsonrpc: "2.0", id: "stream",
      error: { code: -32000, message: "Operation not permitted" } }]);
    expect(slow.res.writableFinished).toBe(true);
    await tick(3000);
    expect(f.reads()).toBe(5);
  });

  it.each(["deadline", "disconnect"] as const)("pending delivery reauthorization settles on %s without releasing the final batch", async (cutoff) => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const f = fixture(); let hold = false, deliveryChecks = 0;
    const slow = await f.open({ authorize: async (_method, path) => {
      if (hold && path === readPath) { deliveryChecks++; return new Promise<undefined>(() => {}); }
      return undefined;
    } });
    const fast = await f.open();
    slow.res.blocked = true;
    f.state.run.status = "waiting"; await tick();
    f.state.run.status = "succeeded"; await tick();
    expect(fast.res.writableFinished).toBe(true);
    expect(fast.frames).toHaveLength(4);
    expect(slow.frames).toHaveLength(2);
    hold = true;
    slow.res.blocked = false; slow.res.writableNeedDrain = false; slow.res.emit("drain");
    await flush();
    expect(deliveryChecks).toBe(1);
    expect(slow.res.writableFinished).toBe(false);
    expect(timeout).toHaveBeenCalledWith(60_000);
    if (cutoff === "deadline") deadline.abort();
    else slow.res.destroy();
    await flush(); await slow.pending;
    expect(slow.res.writableFinished || slow.res.destroyed).toBe(true);
    expect(slow.frames).toEqual(fast.frames.slice(0, 2));
    await tick(3000);
    expect(f.reads()).toBe(4);
  });

  it("a pending reader policy never stalls an independently authorized subscriber", async () => {
    const f = fixture(); let hold = false;
    let release!: (value: undefined) => void;
    const policy = new Promise<undefined>((resolve) => { release = resolve; });
    const slow = await f.open({ authorize: async (_method, path) => hold && path === readPath ? policy : undefined });
    const fast = await f.open(); hold = true;
    f.state.run.status = "waiting"; await tick();
    expect(fast.results()).toHaveLength(2);
    expect(slow.results()).toHaveLength(1);
    f.state.run.status = "running"; await tick();
    expect(fast.results()).toHaveLength(3);
    release(undefined); await flush();
    expect(slow.results()).toEqual(fast.results());
    expect(f.reads()).toBe(4);
  });

  it("stops the producer after its last subscriber leaves and starts fresh on reattachment", async () => {
    const f = fixture(), first = await f.open(), second = await f.open();
    await tick(); expect(f.reads()).toBe(3);
    await first.disconnect(); await second.disconnect();
    await tick(3000); expect(f.reads()).toBe(3);
    f.state.run.status = "waiting";
    const next = await f.open();
    expect(next.results()[0]).toMatchObject({ task: { status: { state: "TASK_STATE_INPUT_REQUIRED" } } });
    await tick(); expect(f.reads()).toBe(5);
  });

  it("keeps an in-flight shared read until the last subscriber leaves, then aborts it", async () => {
    const f = fixture(), first = await f.open(), second = await f.open();
    f.state.holdRead = true; await tick();
    expect(f.reads()).toBe(3);
    await first.disconnect();
    expect(f.state.readAborts).toBe(0);
    await second.disconnect(); await flush();
    expect(f.state.readAborts).toBe(1);
    await tick(3000);
    expect(f.reads()).toBe(3);
  });

  it("closes only the lagging subscriber when its bounded queue fills", async () => {
    const f = fixture(), slow = await f.open(), fast = await f.open();
    slow.res.blocked = true;
    for (let step = 0; step < 36; step++) {
      f.state.run.status = step % 2 === 0 ? "waiting" : "running";
      await tick();
    }
    expect(slow.res.destroyed).toBe(true);
    expect(fast.res.destroyed).toBe(false);
    expect(fast.results()).toHaveLength(37);
    expect(f.reads()).toBe(38);
    f.state.run.status = "succeeded"; await tick();
    expect(fast.results()).toHaveLength(39);
    expect(fast.res.writableFinished).toBe(true);
  });

  it("closing a REST interrupted stream does not close a JSON-RPC subscriber", async () => {
    const f = fixture(), rpc = await f.open(), rest = await f.open({ rest: true });
    f.state.run.status = "waiting"; await tick();
    expect(rest.res.writableFinished).toBe(true);
    expect(rpc.res.writableFinished).toBe(false);
    expect(rest.results()).toEqual(rpc.results());
    f.state.run.status = "running"; await tick();
    f.state.run.status = "succeeded"; await tick();
    expect(rpc.results()).toHaveLength(5);
    expect(rest.results()).toHaveLength(2);
    expect(f.reads()).toBe(5);
  });

  it("server lifetime closure stops all subscribers and future polling", async () => {
    const f = fixture(), first = await f.open(), second = await f.open();
    f.server.emit("close"); await flush();
    expect(first.res.writableFinished || first.res.destroyed).toBe(true);
    expect(second.res.writableFinished || second.res.destroyed).toBe(true);
    await tick(3000);
    expect(f.reads()).toBe(2);
  });
});

describe("A2A HTTP+JSON interrupted stream close", () => {
  it.each([false, true])("REST initially waiting stream closes after its Task snapshot (send=%s)", async (sending) => {
    const f = fixture(); f.state.run.status = "waiting";
    const stream = await f.open({ rest: true, send: sending });
    expect(stream.results()).toEqual([{ task: { id: "r1", contextId: "t1", status: {
      state: "TASK_STATE_INPUT_REQUIRED", timestamp: f.state.run.updatedAt } } }]);
    expect(stream.res.writableFinished).toBe(true);
    await tick(2000);
    expect(f.reads()).toBe(1);
  });

  it.each(["waiting", "paused"])("REST closes immediately after a later %s status event", async (status) => {
    const f = fixture(), stream = await f.open({ rest: true });
    f.state.run.status = status;
    await tick();
    expect(stream.results()).toHaveLength(2);
    expect(stream.results()[1]).toEqual({ statusUpdate: { taskId: "r1", contextId: "t1",
      status: { state: "TASK_STATE_INPUT_REQUIRED", timestamp: f.state.run.updatedAt } } });
    expect(stream.res.writableFinished).toBe(true);
    await tick(2000);
    expect(f.reads()).toBe(2);
  });

  it("REST terminal success still sends the artifact before status and closes", async () => {
    const f = fixture(), stream = await f.open({ rest: true });
    f.state.run.status = "succeeded";
    await tick();
    expect(stream.results().slice(1)).toEqual([
      { artifactUpdate: { taskId: "r1", contextId: "t1", artifact: { artifactId: "r1:output", parts: [{ text: "hello" }] },
        append: false, lastChunk: true } },
      { statusUpdate: { taskId: "r1", contextId: "t1", status: { state: "TASK_STATE_COMPLETED", timestamp: f.state.run.updatedAt } } }
    ]);
    expect(stream.res.writableFinished).toBe(true);
  });

  it.each([false, true])("JSON-RPC remains open through initial and later input-required states (legacy=%s)", async (legacy) => {
    const f = fixture(); f.state.run.status = "waiting";
    const stream = await f.open({ legacy });
    expect(stream.results()).toHaveLength(1);
    expect(stream.res.writableFinished).toBe(false);
    f.state.run.status = "running"; await tick();
    f.state.run.status = "waiting"; await tick();
    expect(stream.results()).toHaveLength(3);
    expect(stream.results()[2]).toMatchObject(legacy ? { kind: "status-update", status: { state: "input-required" }, final: false }
      : { statusUpdate: { status: { state: "TASK_STATE_INPUT_REQUIRED" } } });
    expect(stream.res.writableFinished).toBe(false);
    f.state.run.status = "succeeded"; await tick();
    expect(stream.results()).toHaveLength(5);
    expect(stream.res.writableFinished).toBe(true);
  });
});
