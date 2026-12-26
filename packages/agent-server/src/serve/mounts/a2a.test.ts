import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { a2aMount } from "./a2a.js";
import type { ServeMountContext } from "./types.js";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { startAgentServer } from "../agent-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "../auth/actions.js";

const TOKEN = Buffer.alloc(32, 3).toString("base64url");
const PRIVATE = Buffer.alloc(32, 4).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const message = { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] };
const send = { message };
const v1Message = { role: "ROLE_USER", messageId: "v1", parts: [{ text: "Ada" }] };
const v1Send = { message: v1Message };
const joinPath = "/studio/v1/runs/r1/join";
// A2A 1.0 §9.5: a v1 JSON-RPC error with an A2A-specific code carries its google.rpc.ErrorInfo in error.data.
const errorInfo = (reason: string) => [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "a2a-protocol.org" }];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function serve(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; authorization?: string; prefer?: string; body: unknown }> = [];
  const state = { draining: false, outcome: "running", entryId: "greet", upstreamError: false,
    redirect: false, hang: false, upstreamClosed: false, cancelRefused: false, upstreamTooLarge: false,
    output: { greeting: "Hello, Ada" } as unknown, readId: "r1", threadId: null as string | null,
    holdJoin: false, joinClosed: false, joinOutcome: "succeeded", joinId: "r1", joinEntryId: "greet",
    joinError: false, joinRedirect: false, cancelError: false, cancelRedirect: false,
    cancelId: null as string | null, cancelEntryId: null as string | null, updatedAt: undefined as string | undefined };
  let completeJoin: () => void = () => { throw new Error("No pending join"); };
  const entry = { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
    source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null };
  const run = () => ({ id: "r1", entryId: state.entryId, threadId: state.threadId, status: state.outcome,
    output: state.outcome === "succeeded" ? state.output : null, error: { message: PRIVATE },
    ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }) });
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const pathname = req.url ?? "/";
      seen.push({ method: req.method ?? "GET", path: pathname, authorization: req.headers.authorization,
        prefer: req.headers.prefer, body: text ? JSON.parse(text) : null });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      if (state.hang) { res.on("close", () => { state.upstreamClosed = true; }); return; }
      if (state.redirect) { res.writeHead(302, { location: "/redirect-target" }); res.end(); return; }
      if (state.upstreamError) return reply(500, { error: { code: "internal", message: PRIVATE } });
      if (pathname === "/studio/v1/entries/greet") return reply(200, entry);
      if (pathname === "/studio/v1/threads" && req.method === "POST") {
        state.threadId = state.threadId ?? "thread-1";
        return reply(201, { id: state.threadId, entryId: state.entryId, name: "", metadata: {}, status: "idle", runs: [],
          runCount: 0, lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
      }
      if ((pathname === "/studio/v1/runs" || pathname === `/studio/v1/threads/${state.threadId}/runs`) && req.method === "POST") {
        if (state.upstreamTooLarge) return reply(413, { error: { code: "body_too_large", message: PRIVATE } });
        return reply(202, run());
      }
      if (pathname === "/studio/v1/runs/r1") return reply(200, { ...run(), id: state.readId });
      if (pathname === joinPath) {
        if (state.joinError) return reply(500, { error: { code: "internal", message: PRIVATE } });
        if (state.joinRedirect) { res.writeHead(302, { location: "/redirect-target" }); res.end(); return; }
        res.on("close", () => { if (!res.writableFinished) state.joinClosed = true; });
        completeJoin = () => {
          state.outcome = state.joinOutcome;
          reply(200, { ...run(), id: state.joinId, entryId: state.joinEntryId });
        };
        if (!state.holdJoin) completeJoin();
        return;
      }
      if (pathname === "/studio/v1/runs/r1/cancel") {
        if (state.cancelError) return reply(500, { error: { code: "internal", message: PRIVATE } });
        if (state.cancelRedirect) { res.writeHead(302, { location: "/redirect-target" }); res.end(); return; }
        if (state.cancelRefused) return reply(409, { error: { code: "run_not_cancellable", message: PRIVATE } });
        state.outcome = "cancelled";
        return reply(200, { ...run(), id: state.cancelId ?? "r1", entryId: state.cancelEntryId ?? state.entryId });
      }
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: (req: { headers: { origin?: string } }) => req.headers.origin === "https://blocked.example"
      ? { kind: "refused", origin: req.headers.origin } : { kind: "cross", origin: "https://allowed.example" },
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); }
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, origins, draining: () => state.draining,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/a2a/greet`;
  const post = (value: unknown, extra: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { ...headers, ...extra }, body: typeof value === "string" ? value : JSON.stringify(value)
  });
  const rpc = (method: string, params: unknown, id: string | number = 1) => post({ jsonrpc: "2.0", id, method, params });
  const card = (extra: Record<string, string> = {}) => fetch(`${url}/.well-known/agent-card.json`, { headers: { ...headers, ...extra } });
  return { seen, state, url, post, rpc, card, completeJoin: () => completeJoin(),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE } };
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toHaveProperty("result");
  expect(body).not.toHaveProperty("error");
  return body.result;
}

async function fault(response: Response, status: number, code?: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
  const body = await response.json();
  expect(body).toHaveProperty("error");
  expect(body).not.toHaveProperty("result");
  if (code !== undefined) expect(body.error.code).toBe(code);
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}

const streamHeaders = { ...headers, accept: "text/event-stream" };
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function sendStream(f: { url: string }, method = "SendStreamingMessage", params: unknown = v1Send,
  id: string | number = 0, signal?: AbortSignal, accept = "text/event-stream") {
  return fetch(f.url, { method: "POST", headers: { ...streamHeaders, accept },
    ...(signal ? { signal } : {}), body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
}
async function sse(response: Response, cors = true) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream(?:;|$)/);
  expect(response.headers.get("cache-control")).toBe("no-store");
  if (cors) expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
  const reader = response.body!.getReader();
  cleanups.push(async () => { await reader.cancel().catch(() => {}); });
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<ReturnType<typeof JSON.parse> | undefined> => {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        expect(frame).toMatch(/^data: /);
        expect(frame.split("\n")).toHaveLength(1);
        const value = JSON.parse(frame.slice(6));
        expect(value.jsonrpc).toBe("2.0");
        expect(JSON.stringify(value)).not.toContain(PRIVATE);
        expect(Number("result" in value) + Number("error" in value)).toBe(1);
        return value;
      }
      const chunk = await reader.read();
      if (chunk.done) { expect(buffer).toBe(""); return undefined; }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return { next, cancel: () => reader.cancel(), rest: async () => {
    const frames: Array<ReturnType<typeof JSON.parse>> = [];
    for (let frame = await next(); frame !== undefined; frame = await next()) frames.push(frame);
    return frames;
  } };
}
// The front-wide Studio change feed a task stream opens: a read-only wakeup subscription, never a task read or an execution.
const changeFeedPath = "/studio/v1/changes/stream";
function oneExecution(f: Awaited<ReturnType<typeof serve>>) {
  expect(f.seen.filter((request) => request.method === "POST").map((request) => request.path))
    .toEqual(["/studio/v1/threads", "/studio/v1/threads/thread-1/runs"]);
  expect(f.seen.find((request) => request.path === "/studio/v1/threads/thread-1/runs")).toMatchObject({ prefer: "respond-async" });
  expect(f.seen.some((request) => request.path !== changeFeedPath && /\/(cancel|join|resume|continue|stream)$/.test(request.path))).toBe(false);
}

describe("deployment A2A v1 stream wire shape", () => {
  const streamOf = (f: Awaited<ReturnType<typeof serve>>, method: string, version = "1.0") => f.post({
    jsonrpc: "2.0", id: "wire-shape", method,
    params: method === "SendStreamingMessage" ? v1Send : method === "message/stream" ? send : { id: "r1" }
  }, { accept: "text/event-stream", "a2a-version": version });

  it.each(["SendStreamingMessage", "SubscribeToTask"])(
    "A2A 1.0 %s emits single-arm StreamResponse frames with UTC timestamps and matching ids", async (method) => {
      const f = await serve(); f.state.threadId = "thread-1";
      f.state.updatedAt = "2026-11-16T15:30:00.123+05:30";
      f.state.output = { kind: "user-data", greeting: "Hello, Ada" };
      const stream = await sse(await streamOf(f, method));
      const first = await stream.next();
      expect(first).toEqual({ jsonrpc: "2.0", id: "wire-shape", result: { task: {
        id: "r1", contextId: "thread-1", status: { state: "TASK_STATE_WORKING", timestamp: "2026-11-16T10:00:00.123Z" }
      } } });
      f.state.outcome = "waiting"; f.state.updatedAt = "2026-11-16T10:00:01.123456Z";
      const waiting = await stream.next();
      expect(waiting).toEqual({ jsonrpc: "2.0", id: "wire-shape", result: { statusUpdate: {
        taskId: "r1", contextId: "thread-1", status: { state: "TASK_STATE_INPUT_REQUIRED", timestamp: f.state.updatedAt }
      } } });
      f.state.outcome = "succeeded"; f.state.updatedAt = "2026-11-16T10:00:02.999Z";
      const tail = await stream.rest();
      expect(tail).toEqual([
        { jsonrpc: "2.0", id: "wire-shape", result: { artifactUpdate: { taskId: "r1", contextId: "thread-1",
          artifact: { artifactId: "r1:output", parts: [{ data: { output: f.state.output } }] }, append: false, lastChunk: true } } },
        { jsonrpc: "2.0", id: "wire-shape", result: { statusUpdate: { taskId: "r1", contextId: "thread-1",
          status: { state: "TASK_STATE_COMPLETED", timestamp: f.state.updatedAt } } } }
      ]);
      for (const frame of [first, waiting, ...tail]) {
        expect(Object.keys(frame)).toEqual(["jsonrpc", "id", "result"]);
        const arms = Object.keys(frame.result);
        expect(arms).toHaveLength(1);
        expect(["task", "message", "statusUpdate", "artifactUpdate"]).toContain(arms[0]);
        const event = frame.result[arms[0]!];
        expect(event).not.toHaveProperty("kind");
        expect(event.contextId).toBe(first.result.task.contextId);
        expect(event.id ?? event.taskId).toBe(first.result.task.id);
        if (event.status) {
          expect(event.status.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
          expect(Number.isFinite(Date.parse(event.status.timestamp))).toBe(true);
          expect(event.status).not.toHaveProperty("kind");
        }
      }
      expect(tail[0].result.artifactUpdate.artifact).not.toHaveProperty("kind");
      expect(tail[0].result.artifactUpdate.artifact.parts[0]).not.toHaveProperty("kind");
      // v1 has no final flag (§4.2.1): terminal state followed by EOF completes the stream.
      expect(tail.at(-1)?.result.statusUpdate).not.toHaveProperty("final");
      expect(await stream.next()).toBeUndefined();
    }, 10_000);

  describe.each(["SendStreamingMessage", "SubscribeToTask"])("A2A 1.0 %s terminal frame", (method) => {
    it.each([["failed", "TASK_STATE_FAILED"], ["interrupted", "TASK_STATE_FAILED"], ["cancelled", "TASK_STATE_CANCELED"]])(
      "ends with a timestamped %s status update and no artifact", async (outcome, state) => {
        const f = await serve();
        const stream = await sse(await streamOf(f, method));
        const first = await stream.next();
        f.state.outcome = outcome; f.state.updatedAt = "2026-11-16T11:00:00+01:00";
        expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: "wire-shape", result: { statusUpdate: {
          taskId: first.result.task.id, contextId: first.result.task.contextId,
          status: { state, timestamp: "2026-11-16T10:00:00.000Z" }
        } } }]);
        expect(await stream.next()).toBeUndefined();
      }, 10_000);
  });

  it.each(["SendStreamingMessage", "SubscribeToTask"])(
    "A2A 1.0 %s refuses a changed context before emitting an update", async (method) => {
      const f = await serve(); f.state.threadId = "thread-1";
      const stream = await sse(await streamOf(f, method));
      expect((await stream.next()).result.task.contextId).toBe("thread-1");
      f.state.threadId = "other-context"; f.state.outcome = "succeeded";
      expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: "wire-shape",
        error: { code: -32001, message: "Entry or task not found", data: errorInfo("TASK_NOT_FOUND") } }]);
    }, 10_000);

  it.each(["message/stream", "tasks/resubscribe"])(
    "A2A 0.3 %s retains the exact legacy Task artifact and final-status shapes", async (method) => {
      const f = await serve(); f.state.threadId = "thread-1"; f.state.updatedAt = "2026-11-16T10:00:00.000Z";
      const stream = await sse(await streamOf(f, method, "0.3"));
      expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: "wire-shape", result: {
        kind: "task", id: "r1", contextId: "thread-1", status: { state: "working" }
      } });
      f.state.outcome = "waiting";
      expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: "wire-shape", result: {
        kind: "status-update", taskId: "r1", contextId: "thread-1", status: { state: "input-required" }, final: false
      } });
      f.state.outcome = "succeeded";
      expect(await stream.rest()).toEqual([
        { jsonrpc: "2.0", id: "wire-shape", result: { kind: "artifact-update", taskId: "r1", contextId: "thread-1",
          artifact: { artifactId: "r1:output", parts: [{ kind: "data", data: { output: f.state.output } }] },
          append: false, lastChunk: true } },
        { jsonrpc: "2.0", id: "wire-shape", result: { kind: "status-update", taskId: "r1", contextId: "thread-1",
          status: { state: "completed" }, final: true } }
      ]);
    }, 10_000);

  it("A2A 0.3 already-terminal send retains its exact SSE bytes", async () => {
    const f = await serve(); f.state.outcome = "succeeded"; f.state.updatedAt = "2026-11-16T10:00:00.000Z";
    const response = await streamOf(f, "message/stream", "0.3");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`data: ${JSON.stringify({ jsonrpc: "2.0", id: "wire-shape", result: {
      kind: "task", id: "r1", contextId: "thread-1", status: { state: "completed" },
      artifacts: [{ artifactId: "r1:output", parts: [{ kind: "data", data: { output: f.state.output } }] }]
    } })}\n\n`);
  });
});

describe("deployment A2A send SSE", () => {
  it("v1 send stream emits Task first with id zero and one real background run", async () => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => { asked.push(request.operationId); return { allow: true }; },
      "runs:stream": (request) => { asked.push(request.operationId); return { allow: true }; } });
    f.state.holdJoin = true; f.state.threadId = "thread-1";
    const stream = await sse(await sendStream(f));
    expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: 0, result: { task: {
      id: "r1", contextId: "thread-1", status: { state: "TASK_STATE_WORKING" }
    } } });
    expect(asked).toEqual(["getRun", "streamRun"]);
    expect(f.seen[2]?.body).toEqual({ entry: "greet", input: "Ada" });
    expect(f.state.outcome).toBe("running");
    oneExecution(f);
    await stream.cancel();
  });

  it("legacy send stream preserves flat event kinds and lowercase states", async () => {
    const f = await serve();
    const stream = await sse(await sendStream(f, "message/stream", send, "legacy"));
    expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: "legacy", result: {
      kind: "task", id: "r1", contextId: "thread-1", status: { state: "working" }
    } });
    f.state.outcome = "waiting";
    expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: "legacy", result: {
      kind: "status-update", taskId: "r1", contextId: "thread-1", status: { state: "input-required" }, final: false
    } });
    f.state.outcome = "succeeded";
    expect(await stream.rest()).toEqual([
      { jsonrpc: "2.0", id: "legacy", result: { kind: "artifact-update", taskId: "r1", contextId: "thread-1",
        artifact: { artifactId: "r1:output", parts: [{ kind: "data", data: { output: f.state.output } }] },
        append: false, lastChunk: true } },
      { jsonrpc: "2.0", id: "legacy", result: { kind: "status-update", taskId: "r1", contextId: "thread-1",
        status: { state: "completed" }, final: true } }
    ]);
    oneExecution(f);
  }, 30_000);

  it("stream controls are validated but cannot disable streaming", async () => {
    for (const method of ["SendStreamingMessage", "message/stream"]) {
      const params = method === "message/stream" ? send : v1Send;
      for (const configuration of [undefined, {}, { blocking: true }, { blocking: false },
        { returnImmediately: true }, { returnImmediately: false }, { blocking: null, returnImmediately: null },
        { blocking: true, returnImmediately: true }, { blocking: false, returnImmediately: false },
        { blocking: true, returnImmediately: null }, { blocking: null, returnImmediately: false }, { unknown: true }]) {
        const f = await serve(); f.state.holdJoin = true;
        const stream = await sse(await sendStream(f, method, { ...params,
          ...(configuration === undefined ? {} : { configuration }) }));
        const first = await stream.next();
        expect(first.result.task?.status.state ?? first.result.status.state).toBe(
          method === "message/stream" ? "working" : "TASK_STATE_WORKING");
        oneExecution(f);
        await stream.cancel();
      }
      const f = await serve();
      for (const configuration of [null, false, { returnImmediately: "true" }, { returnImmediately: 1 },
        { returnImmediately: {} }, { returnImmediately: [] }, { blocking: "false" }, { blocking: 0 },
        { blocking: {} }, { blocking: [] }, { returnImmediately: true, blocking: "ignored" },
        { returnImmediately: false, blocking: 0 }, { historyLength: -1 }, { acceptedOutputModes: "text/plain" }]) {
        await fault(await sendStream(f, method, { ...params, configuration }), 200, -32602);
      }
      await fault(await sendStream(f, method, method === "message/stream" ? v1Send : send), 200, -32602);
      await fault(await sendStream(f, method, { ...params, contextId: "other" }), 200, -32602);
      expect(f.seen).toEqual([]);
      f.state.draining = true;
      await fault(await sendStream(f, method, params), 503, -32000);
      expect(f.seen).toEqual([]);
      let drain = () => {};
      const g = await serve({ "threads:create": () => { drain(); return { allow: true }; } });
      drain = () => { g.state.draining = true; };
      await fault(await sendStream(g, method, params), 503, -32000);
      expect(g.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet"]);
    }
  }, 30_000);

  it("send stream rejects incompatible Accept before execution", async () => {
    const f = await serve();
    for (const accept of ["application/json", "text/event-stream;q=0", "text/*;q=0, */*;q=1",
      "text/event-stream;q=0, */*;q=1", "text/event-stream;q=invalid"]) {
      await fault(await sendStream(f, "SendStreamingMessage", v1Send, 0, undefined, accept), 406, -32600);
    }
    expect(f.seen).toEqual([]);
    f.state.outcome = "succeeded";
    for (const accept of ["text/event-stream", "text/event-stream;q=0.5, application/json",
      "text/*", "*/*", "application/json;q=1, text/event-stream;q=0.1"]) {
      const stream = await sse(await sendStream(f, "SendStreamingMessage", v1Send, 0, undefined, accept));
      expect(await stream.rest()).toHaveLength(1);
    }
    // An absent Accept means any representation is acceptable.
    const stream = await sse(await f.post({ jsonrpc: "2.0", id: 0, method: "SendStreamingMessage", params: v1Send }));
    expect(await stream.rest()).toHaveLength(1);
  }, 30_000);

  it("stream advertises capability and supports subscription without claiming history or full v1", async () => {
    const f = await serve();
    expect(await (await f.card()).json()).toMatchObject({ protocolVersion: "0.3.0", preferredTransport: "JSONRPC",
      capabilities: { streaming: true, pushNotifications: true, stateTransitionHistory: false }, // P2 activates independent delivery.
      supportsAuthenticatedExtendedCard: true /* Card hook now advertises authenticated extended cards. */ });
    const before = f.seen.length;
    for (const method of ["SubscribeToTask", "tasks/resubscribe"]) {
      const stream = await sse(await sendStream(f, method, { id: "r1" }));
      const first = await stream.next();
      expect(first.result.task?.id ?? first.result.id).toBe("r1");
      await stream.cancel();
    }
    expect(f.seen.slice(before).filter(({ path }) => path !== changeFeedPath).map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "GET", path: "/studio/v1/runs/r1" }, { method: "GET", path: "/studio/v1/runs/r1" }
    ]);
    await fault(await f.rpc("ListTasks", {}), 200, -32601);
  });

  it("stream completion emits actual artifact before terminal status and closes", async () => {
    for (const output of ["Computed greeting", { greeting: "Computed greeting", nested: { count: 7 } }]) {
      for (const terminalFirst of [false, true]) {
        const f = await serve(); f.state.output = output;
        if (terminalFirst) f.state.outcome = "succeeded";
        const stream = await sse(await sendStream(f));
        const part = typeof output === "string" ? { text: output } : { data: { output } };
        const artifact = { artifactId: "r1:output", parts: [part] };
        const first = await stream.next();
        expect(Object.keys(first.result)).toEqual(["task"]);
        expect(first.result.task).toEqual({ id: "r1", contextId: "thread-1",
          status: { state: terminalFirst ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING" },
          ...(terminalFirst ? { artifacts: [artifact] } : {}) });
        f.state.outcome = "succeeded";
        expect(await stream.rest()).toEqual(terminalFirst ? [] : [
          { jsonrpc: "2.0", id: 0, result: { artifactUpdate: { taskId: "r1", contextId: "thread-1",
            artifact, append: false, lastChunk: true } } },
          { jsonrpc: "2.0", id: 0, result: { statusUpdate: { taskId: "r1", contextId: "thread-1",
            status: { state: "TASK_STATE_COMPLETED" } } } }
        ]);
        oneExecution(f);
      }
    }
  }, 30_000);

  it("stream non-success terminal states close without success artifacts", async () => {
    for (const [outcome, expected] of [["failed", "TASK_STATE_FAILED"], ["interrupted", "TASK_STATE_FAILED"],
      ["cancelled", "TASK_STATE_CANCELED"]]) {
      for (const terminalFirst of [false, true]) {
        const f = await serve(); f.state.output = PRIVATE;
        if (terminalFirst) f.state.outcome = outcome!;
        const stream = await sse(await sendStream(f));
        const first = await stream.next();
        expect(first.result.task).toEqual({ id: "r1", contextId: "thread-1",
          status: { state: terminalFirst ? expected : "TASK_STATE_WORKING" } });
        f.state.outcome = outcome!;
        expect(await stream.rest()).toEqual(terminalFirst ? [] : [{ jsonrpc: "2.0", id: 0,
          result: { statusUpdate: { taskId: "r1", contextId: "thread-1", status: { state: expected } } } }]);
        oneExecution(f);
      }
    }
  }, 30_000);

  it("stream input-required remains open and observes external completion", async () => {
    const f = await serve();
    const stream = await sse(await sendStream(f));
    await stream.next();
    f.state.outcome = "waiting";
    expect((await stream.next()).result).toEqual({ statusUpdate: { taskId: "r1", contextId: "thread-1",
      status: { state: "TASK_STATE_INPUT_REQUIRED" } } });
    // Paused has the same public state: it must not emit a duplicate status or close.
    const reads = f.seen.length;
    f.state.outcome = "paused";
    let settled = false;
    const pending = stream.next().then((frame) => { settled = true; return frame; });
    await vi.waitFor(() => expect(f.seen.length).toBeGreaterThan(reads), { timeout: 3000 });
    await pause(50);
    expect(settled).toBe(false);
    f.state.outcome = "succeeded";
    expect((await pending).result.artifactUpdate.artifact.parts).toEqual([{ data: { output: f.state.output } }]);
    expect((await stream.next()).result.statusUpdate.status.state).toBe("TASK_STATE_COMPLETED");
    expect(await stream.next()).toBeUndefined();
    oneExecution(f);
  }, 30_000);

  it("stream read and stream authorization both precede disclosure", async () => {
    for (const action of ["runs:read", "runs:stream"] as const) {
      for (const status of [403, 404] as const) {
        const asked: string[] = [];
        const f = await serve({ "runs:read": (request) => {
          asked.push(request.operationId);
          return action === "runs:read" ? { allow: false, status, reason: PRIVATE } : { allow: true };
        }, "runs:stream": (request) => {
          asked.push(request.operationId);
          expect(request).toMatchObject({ operationId: "streamRun", method: "GET", pathname: "/studio/v1/runs/r1/stream" });
          return { allow: false, status, reason: PRIVATE };
        } });
        f.state.output = PRIVATE;
        const response = await sendStream(f);
        expect(response.headers.get("content-type")).not.toContain("text/event-stream");
        const clone = response.clone();
        await fault(response, status, -32000);
        const body = await clone.text();
        expect(body).not.toContain("r1");
        expect(body).not.toContain("contextId");
        expect(asked).toEqual(action === "runs:read" ? ["getRun"] : ["getRun", "streamRun"]);
        expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs",
          ...(action === "runs:stream" ? ["/studio/v1/runs/r1"] : [])]);
        oneExecution(f);
      }
    }
    for (const mismatch of ["id", "entry"]) {
      const asked: string[] = [];
      const f = await serve({ "runs:stream": (request) => { asked.push(request.operationId); return { allow: true }; } });
      if (mismatch === "id") f.state.readId = "other";
      else f.state.entryId = "other";
      f.state.outcome = "succeeded"; f.state.output = PRIVATE;
      await fault(await sendStream(f), 200, -32001);
      expect(asked).toEqual([]);
      oneExecution(f);
    }
  }, 30_000);

  it("stream revalidates id entry and read authorization on every snapshot", async () => {
    for (const mode of ["id", "entry", "deny403", "deny404"]) {
      let reads = 0;
      let deny = false;
      const f = await serve({ "runs:read": () => {
        reads++;
        return deny ? { allow: false, status: mode === "deny404" ? 404 : 403, reason: PRIVATE } : { allow: true };
      } });
      const stream = await sse(await sendStream(f));
      await stream.next();
      if (mode === "id") f.state.readId = "other";
      else if (mode === "entry") f.state.entryId = "other";
      else deny = true;
      f.state.outcome = "succeeded"; f.state.output = PRIVATE; f.state.threadId = "other-private-context";
      const frames = await stream.rest();
      expect(frames).toEqual([{ jsonrpc: "2.0", id: 0, error: {
        code: deny ? -32000 : -32001, message: deny ? "Operation not permitted" : "Entry or task not found",
        ...(deny ? {} : { data: errorInfo("TASK_NOT_FOUND") })
      } }]);
      expect(JSON.stringify(frames)).not.toContain("other-private-context");
      expect(reads).toBe(2);
      oneExecution(f);
    }
  }, 30_000);

  it("stream disconnect stops reads and waits without cancelling execution", async () => {
    for (const blockedRead of [false, true]) {
      const f = await serve();
      const abort = new AbortController();
      const stream = await sse(await sendStream(f, "SendStreamingMessage", v1Send, 0, abort.signal));
      await stream.next();
      // The shared change feed opens with the first subscriber; let its request land so the count below is exact.
      await vi.waitFor(() => expect(f.seen.some((request) => request.path === changeFeedPath)).toBe(true), { timeout: 3000 });
      if (blockedRead) {
        f.state.hang = true;
        await vi.waitFor(() => expect(f.seen.filter((request) => request.path === "/studio/v1/runs/r1")).toHaveLength(2),
          { timeout: 3000 });
      }
      abort.abort();
      await stream.cancel().catch(() => {});
      if (blockedRead) await vi.waitFor(() => expect(f.state.upstreamClosed).toBe(true));
      const reads = f.seen.length;
      await pause(1150);
      expect(f.seen).toHaveLength(reads);
      expect(f.state.outcome).toBe("running");
      oneExecution(f);
    }
  }, 30_000);

  it("stream deadline is a transport cutoff not a task terminal status", async () => {
    for (const outcome of ["running", "waiting"]) {
      const f = await serve(); f.state.outcome = outcome;
      const deadline = new AbortController();
      const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const stream = await sse(await sendStream(f));
      const first = await stream.next();
      expect(first.result.task.status.state).toBe(outcome === "running" ? "TASK_STATE_WORKING" : "TASK_STATE_INPUT_REQUIRED");
      expect(spy).toHaveBeenCalledWith(60_000);
      deadline.abort();
      // The 60 s bound now covers each upstream read, not the stream: an expired read ends the stream with the
      // masked upstream error (the client resubscribes), never with a terminal task status.
      expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "Upstream operation failed" } }]);
      const reads = f.seen.length;
      await pause(1150);
      expect(f.seen).toHaveLength(reads);
      expect(f.state.outcome).toBe(outcome);
      oneExecution(f);
      spy.mockRestore();
    }
  }, 30_000);

  it("stream maximum duration is a transport cutoff not a task terminal status", async () => {
    vi.stubEnv("OMEGA_A2A_MAX_STREAM_MS", "300");
    try {
      for (const outcome of ["running", "waiting"]) {
        const f = await serve(); f.state.outcome = outcome;
        const stream = await sse(await sendStream(f));
        const first = await stream.next();
        expect(first.result.task.status.state).toBe(outcome === "running" ? "TASK_STATE_WORKING" : "TASK_STATE_INPUT_REQUIRED");
        expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: 0,
          error: { code: -32000, message: "Stream maximum duration reached; resubscribe to continue" } }]);
        const reads = f.seen.length;
        await pause(1150);
        expect(f.seen).toHaveLength(reads);
        expect(f.state.outcome).toBe(outcome);
        oneExecution(f);
      }
    } finally { vi.unstubAllEnvs(); }
  }, 30_000);

  it("stream backpressure and upstream errors stay bounded and masked", async () => {
    for (const mode of ["upstreamError", "redirect"] as const) {
      const f = await serve();
      const stream = await sse(await sendStream(f));
      await stream.next();
      f.state[mode] = true;
      expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: 0,
        error: { code: -32603, message: "Upstream operation failed" } }]);
      expect(f.seen.some((request) => request.path === "/redirect-target")).toBe(false);
      oneExecution(f);
    }
    // Force write(false), independently of OS socket buffering, and never emit drain.
    for (const disconnect of [false, true]) {
      const f = await serve();
      const deadline = new AbortController();
      const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 0,
        method: "SendStreamingMessage", params: v1Send }))]), { headers: streamHeaders });
      const res = Object.assign(new EventEmitter(), {
        destroyed: false, writableFinished: false, writableEnded: false, headersSent: false,
        writeHead: vi.fn(() => { res.headersSent = true; }), flushHeaders: vi.fn(),
        write: vi.fn((_data: string) => false), end: vi.fn(() => {
          res.writableFinished = true; res.writableEnded = true; res.emit("close");
        })
      });
      const sendJson = vi.fn();
      const context = { req, res, method: "POST", pathname: "/a2a/greet", cors: {}, upstream: f.upstream,
        authorize: async () => undefined, draining: () => false, sendJson } as unknown as ServeMountContext;
      let settled = false;
      const pending = Promise.resolve(a2aMount.handle(context)).then(() => { settled = true; });
      cleanups.push(async () => { deadline.abort(); await pending; });
      await vi.waitFor(() => expect(res.write).toHaveBeenCalledTimes(1));
      expect(res.write.mock.calls[0]?.[0]).toContain('"task"');
      f.state.outcome = "succeeded";
      await pause(1150);
      expect(settled).toBe(false);
      expect(res.write).toHaveBeenCalledTimes(1);
      expect(f.seen.filter((request) => request.path === "/studio/v1/runs/r1")).toHaveLength(1);
      if (disconnect) { res.destroyed = true; res.emit("close"); }
      else deadline.abort();
      await pending;
      expect(sendJson).not.toHaveBeenCalled();
      expect(res.listenerCount("drain")).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
      expect(res.listenerCount("error")).toBe(0);
      expect(res.write).toHaveBeenCalledTimes(1);
      oneExecution(f);
      spy.mockRestore();
    }
  }, 30_000);

  it.each([
    { action: "runs:stream", cutoff: "deadline" },
    { action: "runs:stream", cutoff: "disconnect" },
    { action: "runs:read", cutoff: "deadline" },
    { action: "runs:read", cutoff: "disconnect" }
  ] as const)("pending $action authorization settles on $cutoff without further execution", async ({ action, cutoff }) => {
    // Each case also proves a late allow cannot restart work and a late rejection is observed.
    for (const late of ["allow", "reject"] as const) {
      let release!: (value: { allow: true }) => void;
      let reject!: (reason: Error) => void;
      const gate = new Promise<{ allow: true }>((resolve, fail) => { release = resolve; reject = fail; });
      let blocked = false;
      let reads = 0;
      const asked: string[] = [];
      const f = await serve({ "runs:read": (request) => {
        asked.push(request.operationId);
        if (++reads === 2 && action === "runs:read") { blocked = true; return gate; }
        return { allow: true };
      }, "runs:stream": (request) => {
        asked.push(request.operationId);
        if (action === "runs:stream") { blocked = true; return gate; }
        return { allow: true };
      } });
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const disconnect = new AbortController();
      let settled = false;
      let response: ServeMountContext["res"] | undefined;
      let retainsCloseListener = () => false;
      let pending: Promise<void> | undefined;
      const original = a2aMount.handle;
      const mount = vi.spyOn(a2aMount, "handle").mockImplementation((context) => {
        response = context.res;
        const before = context.res.listeners("close");
        pending = Promise.resolve(original(context)).then(() => { settled = true; });
        const added = context.res.listeners("close").filter((listener) => !before.includes(listener));
        retainsCloseListener = () => added.some((listener) => context.res.listeners("close").includes(listener));
        return pending;
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      // Observe fetch rejection immediately: disconnect before SSE headers must not leak a rejection.
      const request = sendStream(f, "SendStreamingMessage", v1Send, 0, disconnect.signal)
        .then((value) => ({ response: value }), (error: unknown) => ({ error }));
      let stream: Awaited<ReturnType<typeof sse>> | undefined;
      try {
        if (action === "runs:read") {
          const opened = await request;
          if ("error" in opened) throw opened.error;
          stream = await sse(opened.response);
          expect((await stream.next()).result.task.status.state).toBe("TASK_STATE_WORKING");
        }
        await vi.waitFor(() => expect(blocked).toBe(true), { timeout: 3000 });
        expect(timeout).toHaveBeenCalledWith(60_000);
        expect(settled).toBe(false);
        expect(retainsCloseListener()).toBe(true);
        expect(response!.headersSent).toBe(action === "runs:read");
        expect(asked).toEqual(action === "runs:stream" ? ["getRun", "streamRun"] : ["getRun", "streamRun", "getRun"]);
        expect(f.seen.map((call) => call.path).filter((path) => path !== changeFeedPath)).toEqual([
          "/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs", "/studio/v1/runs/r1"
        ]);
        if (cutoff === "deadline") deadline.abort();
        else disconnect.abort();
        // The hook remains pending here. Only the transport signal can settle the mount.
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
        expect(retainsCloseListener()).toBe(false);
        if (cutoff === "deadline") {
          // An open stream's pending check has its own 60 s bound: it ends with the masked upstream error, not a status.
          if (stream) expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: 0, error: { code: -32603, message: "Upstream operation failed" } }]);
          else {
            const answered = await request;
            if ("error" in answered) throw answered.error;
            expect(answered.response.headers.get("content-type")).not.toContain("text/event-stream");
            const body = await answered.response.clone().text();
            await fault(answered.response, 200, -32603);
            expect(body).not.toContain("r1");
            expect(body).not.toContain("contextId");
          }
          expect(response!.writableFinished).toBe(true);
        } else {
          await vi.waitFor(() => expect(response!.destroyed).toBe(true));
          if (stream) await stream.cancel().catch(() => {});
          else expect(await request).toHaveProperty("error");
        }
        const calls = f.seen.length;
        const authorizations = asked.length;
        if (late === "allow") release({ allow: true });
        else reject(new Error(PRIVATE));
        await pause(1150);
        expect(unhandled).toEqual([]);
        expect(f.seen).toHaveLength(calls);
        expect(asked).toHaveLength(authorizations);
        expect(f.state.outcome).toBe("running");
        oneExecution(f);
      } finally {
        // Release only after the settlement assertion, so RED also cleans up without a stuck hook.
        deadline.abort(); disconnect.abort(); release({ allow: true });
        await pending;
        await request;
        await stream?.cancel().catch(() => {});
        process.off("unhandledRejection", onUnhandled);
        mount.mockRestore(); timeout.mockRestore();
      }
    }
  }, 15_000);

  it("real keyless send stream matches GetTask and stored run output", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-stream-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite")
    });
    cleanups.push(() => handle.close());
    const f = { url: `${handle.url}/a2a/greet` };
    const stream = await sse(await sendStream(f, "SendStreamingMessage", {
      message: { ...v1Message, parts: [{ data: { name: "Ada" } }] }
    }, "real-stream"), false);
    const first = await stream.next();
    expect(first.id).toBe("real-stream");
    expect(Object.keys(first.result)).toEqual(["task"]);
    const task = first.result.task;
    const tail = await stream.rest();
    const response = await fetch(`${handle.url}/studio/v1/runs/${task.id}`, { headers });
    expect(response.status).toBe(200);
    const stored = await response.json();
    expect(stored).toMatchObject({ id: task.id, entryId: "greet", status: "succeeded" });
    expect(JSON.stringify(stored.output)).toContain("Ada");
    expect(stored.output).not.toEqual({ name: "Ada" });
    const artifact = task.artifacts?.[0] ?? tail.find((frame) => frame.result?.artifactUpdate)?.result.artifactUpdate.artifact;
    expect(artifact.artifactId).toBe(`${task.id}:output`);
    expect(artifact.parts[0].text ?? artifact.parts[0].data.output).toEqual(stored.output);
    expect(task.contextId).toBe(stored.threadId ?? stored.id);
    for (const frame of [first, ...tail]) {
      expect(frame.id).toBe("real-stream");
      expect(Object.keys(frame.result)).toHaveLength(1);
    }
    expect(task.status.state === "TASK_STATE_COMPLETED" || tail.at(-1)?.result.statusUpdate.status.state === "TASK_STATE_COMPLETED").toBe(true);
    expect(artifact.parts[0]).not.toHaveProperty("kind");
    const read = await result(await fetch(f.url, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "GetTask", params: { id: task.id } }) }));
    expect(read).toMatchObject({ id: task.id, contextId: task.contextId, status: { state: "TASK_STATE_COMPLETED" } });
    expect(read.artifacts[0].parts[0].text ?? read.artifacts[0].parts[0].data.output).toEqual(stored.output);
  }, 30_000);
});

describe.each(["SubscribeToTask", "tasks/resubscribe"] as const)("deployment A2A %s", (method) => {
  const v1 = method === "SubscribeToTask";
  const readPath = "/studio/v1/runs/r1";
  const readsOnly = (f: Awaited<ReturnType<typeof serve>>, count: number) => {
    expect(f.seen.filter(({ path }) => path !== changeFeedPath).map(({ method, path }) => ({ method, path }))).toEqual(
      Array.from({ length: count }, () => ({ method: "GET", path: readPath })));
  };

  it.each(["succeeded", "failed", "interrupted", "cancelled"] as const)(
    "emits current Task first then %s updates and closes without creating a run", async (outcome) => {
      const asked: string[] = [];
      const createRun = vi.fn(() => ({ allow: true as const }));
      const f = await serve({ "runs:create": createRun,
        "runs:read": (request) => { asked.push(request.operationId); return { allow: true }; },
        "runs:stream": (request) => { asked.push(request.operationId); return { allow: true }; } });
      f.state.threadId = "thread-1";
      const stream = await sse(await sendStream(f, method, { id: "r1" }, "subscription"));
      const task = { id: "r1", contextId: "thread-1", status: { state: v1 ? "TASK_STATE_WORKING" : "working" } };
      expect(await stream.next()).toEqual({ jsonrpc: "2.0", id: "subscription",
        result: v1 ? { task } : { kind: "task", ...task } });
      expect(asked).toEqual(["getRun", "streamRun"]);
      f.state.outcome = outcome;
      const state = outcome === "succeeded" ? (v1 ? "TASK_STATE_COMPLETED" : "completed")
        : outcome === "cancelled" ? (v1 ? "TASK_STATE_CANCELED" : "canceled") : (v1 ? "TASK_STATE_FAILED" : "failed");
      const common = { taskId: "r1", contextId: "thread-1" };
      const artifact = { ...common, artifact: { artifactId: "r1:output",
        parts: [v1 ? { data: { output: f.state.output } } : { kind: "data", data: { output: f.state.output } }] },
        append: false, lastChunk: true };
      const status = { ...common, status: { state } };
      expect(await stream.rest()).toEqual([
        ...(outcome === "succeeded" ? [{ jsonrpc: "2.0", id: "subscription",
          result: v1 ? { artifactUpdate: artifact } : { kind: "artifact-update", ...artifact } }] : []),
        { jsonrpc: "2.0", id: "subscription",
          result: v1 ? { statusUpdate: status } : { kind: "status-update", ...status, final: true } }
      ]);
      // Policy hooks, not Studio calls (readsOnly counts HTTP reads): the final batch is reauthorized for
      // runs:read at delivery, so a revoked reader never receives it (A2A shared task streams).
      expect(asked).toEqual(["getRun", "streamRun", "getRun", "getRun"]);
      expect(createRun).not.toHaveBeenCalled();
      readsOnly(f, 2);
    }, 10_000);

  it.each(["succeeded", "failed", "interrupted", "cancelled"] as const)(
    "refuses already-terminal %s with UnsupportedOperation before SSE headers", async (outcome) => {
      const streamAuth = vi.fn(() => ({ allow: true as const }));
      const f = await serve({ "runs:stream": streamAuth });
      f.state.outcome = outcome; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
      const response = await sendStream(f, method, { id: "r1" });
      expect(response.headers.get("content-type")).not.toContain("text/event-stream");
      expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 0,
        error: { code: -32004, message: "Task is in a terminal state", ...(v1 ? { data: errorInfo("UNSUPPORTED_OPERATION") } : {}) } });
      await fault(response, 200, -32004);
      expect(streamAuth).not.toHaveBeenCalled();
      readsOnly(f, 1);
    });

  it.each(["unknown", "id", "entry"] as const)("refuses %s task without disclosure", async (mismatch) => {
    const streamAuth = vi.fn(() => ({ allow: true as const }));
    const f = await serve({ "runs:stream": streamAuth });
    if (mismatch === "id") f.state.readId = "other";
    if (mismatch === "entry") f.state.entryId = "other";
    f.state.outcome = "succeeded"; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
    const id = mismatch === "unknown" ? "missing" : "r1";
    const response = await sendStream(f, method, { id });
    expect(response.headers.get("content-type")).not.toContain("text/event-stream");
    expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 0,
      error: { code: -32001, message: "Entry or task not found", ...(v1 ? { data: errorInfo("TASK_NOT_FOUND") } : {}) } });
    await fault(response, 200, -32001);
    expect(streamAuth).not.toHaveBeenCalled();
    expect(f.seen.map(({ method, path }) => ({ method, path }))).toEqual([
      { method: "GET", path: `/studio/v1/runs/${id}` }
    ]);
  });

  it.each([
    { action: "runs:read", status: 403 }, { action: "runs:read", status: 404 },
    { action: "runs:stream", status: 403 }, { action: "runs:stream", status: 404 }
  ] as const)("refuses $action denial $status before SSE headers", async ({ action, status }) => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push(request.operationId);
      return action === "runs:read" ? { allow: false, status, reason: PRIVATE } : { allow: true };
    }, "runs:stream": (request) => {
      asked.push(request.operationId);
      expect(request).toMatchObject({ operationId: "streamRun", method: "GET", pathname: `${readPath}/stream` });
      return { allow: false, status, reason: PRIVATE };
    } });
    f.state.output = PRIVATE; f.state.threadId = PRIVATE;
    const response = await sendStream(f, method, { id: "r1" });
    expect(response.headers.get("content-type")).not.toContain("text/event-stream");
    expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 0,
      error: { code: -32000, message: "Operation not permitted" } });
    await fault(response, status, -32000);
    expect(asked).toEqual(action === "runs:read" ? ["getRun"] : ["getRun", "streamRun"]);
    readsOnly(f, action === "runs:read" ? 0 : 1);
  });

  it("reattaches while draining without entry lookup, create, join or cancel", async () => {
    for (const duringRead of [false, true]) {
      const createRun = vi.fn(() => ({ allow: true as const }));
      const entryRead = vi.fn(() => ({ allow: false as const, status: 403 as const }));
      let drain = () => {};
      const f = await serve({ "runs:create": createRun, "entries:read": entryRead,
        "runs:read": () => { if (duringRead) drain(); return { allow: true }; } });
      drain = () => { f.state.draining = true; };
      if (!duringRead) drain();
      const stream = await sse(await sendStream(f, method, { id: "r1" }));
      const first = await stream.next();
      expect(first.result.task?.id ?? first.result.id).toBe("r1");
      expect(f.state.draining).toBe(true);
      expect(createRun).not.toHaveBeenCalled();
      expect(entryRead).not.toHaveBeenCalled();
      readsOnly(f, 1);
      await stream.cancel();
    }
  });

  it("rejects incompatible Accept before task access", async () => {
    const f = await serve();
    for (const accept of ["application/json", "text/event-stream;q=0", "text/event-stream;q=0, */*;q=1"]) {
      const response = await sendStream(f, method, { id: "r1" }, 0, undefined, accept);
      expect(response.headers.get("content-type")).not.toContain("text/event-stream");
      await fault(response, 406, -32600);
    }
    readsOnly(f, 0);
  });

  it("validates id params before task access", async () => {
    const f = await serve();
    // A2A 1.0 §5.7: SubscribeToTask ignores fields it does not define; tasks/resubscribe keeps its id-only params.
    const extra = [{ id: "r1", taskId: "r1" }, { id: "r1", historyLength: 0 },
      { id: "r1", metadata: {} }, { id: "r1", configuration: {} }, { id: "r1", message }];
    for (const params of [undefined, null, [], {}, { id: "" }, { id: 1 }, { id: null }, { id: false },
      { id: {} }, { id: [] }, { id: "../r1" }, { id: " r1" }, { id: "r/1" }, { id: "x".repeat(257) },
      { taskId: "r1" }, ...(v1 ? [] : extra)]) {
      await fault(await sendStream(f, method, params), 200, -32602);
    }
    readsOnly(f, 0);
    if (!v1) return;
    for (const params of extra) {
      const stream = await sse(await sendStream(f, method, params));
      expect((await stream.next()).result.task.id).toBe("r1");
      await stream.cancel();
    }
  });

  it("rechecks read authorization and association on every snapshot", async () => {
    for (const mode of ["id", "entry", "deny403", "deny404"]) {
      let reads = 0;
      let deny = false;
      const f = await serve({ "runs:read": () => {
        reads++;
        return deny ? { allow: false, status: mode === "deny404" ? 404 : 403, reason: PRIVATE } : { allow: true };
      } });
      const stream = await sse(await sendStream(f, method, { id: "r1" }));
      await stream.next();
      if (mode === "id") f.state.readId = "other";
      else if (mode === "entry") f.state.entryId = "other";
      else deny = true;
      f.state.outcome = "succeeded"; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
      expect(await stream.rest()).toEqual([{ jsonrpc: "2.0", id: 0, error: {
        code: deny ? -32000 : -32001, message: deny ? "Operation not permitted" : "Entry or task not found",
        ...(deny || !v1 ? {} : { data: errorInfo("TASK_NOT_FOUND") })
      } }]);
      expect(reads).toBe(2);
      readsOnly(f, deny ? 1 : 2);
    }
  }, 15_000);

  it.each([
    { action: "runs:read", cutoff: "deadline" }, { action: "runs:read", cutoff: "disconnect" },
    { action: "runs:stream", cutoff: "deadline" }, { action: "runs:stream", cutoff: "disconnect" }
  ] as const)("pending initial $action settles on $cutoff without disclosure or unhandled rejection", async ({ action, cutoff }) => {
    for (const late of ["allow", "reject"] as const) {
      const f = await serve();
      let release!: (value: undefined) => void;
      let reject!: (reason: Error) => void;
      const gate = new Promise<undefined>((resolve, fail) => { release = resolve; reject = fail; });
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 0,
        method, params: { id: "r1" } }))]), { headers: streamHeaders });
      const res = Object.assign(new EventEmitter(), {
        destroyed: false, writableFinished: false, headersSent: false,
        writeHead: vi.fn(() => { res.headersSent = true; }), write: vi.fn(() => true), end: vi.fn()
      });
      let blocked = false;
      const authorize = vi.fn(async (_verb: string, pathname: string) => {
        if (pathname === (action === "runs:read" ? readPath : `${readPath}/stream`)) {
          blocked = true; return gate;
        }
        return undefined;
      });
      const sendJson = vi.fn();
      const context = { req, res, method: "POST", pathname: "/a2a/greet", cors: {}, upstream: f.upstream,
        authorize, draining: () => false, sendJson } as unknown as ServeMountContext;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      let settled = false;
      const pending = Promise.resolve(a2aMount.handle(context)).then(() => { settled = true; });
      try {
        await vi.waitFor(() => expect(blocked).toBe(true), { timeout: 1000 });
        expect(timeout).toHaveBeenCalledWith(60_000);
        expect(settled).toBe(false);
        expect(res.headersSent).toBe(false);
        expect(sendJson).not.toHaveBeenCalled();
        expect(authorize.mock.calls).toEqual(action === "runs:read"
          ? [["GET", readPath]] : [["GET", readPath], ["GET", `${readPath}/stream`]]);
        if (cutoff === "deadline") deadline.abort();
        else { res.destroyed = true; res.emit("close"); }
        // The hook is still pending: only the abort-aware authorization wrapper can settle it.
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 });
        expect(res.listenerCount("close")).toBe(0);
        if (cutoff === "deadline") {
          expect(sendJson).toHaveBeenCalledTimes(1);
          expect(sendJson).toHaveBeenCalledWith(200,
            { jsonrpc: "2.0", id: 0, error: { code: -32603, message: "Upstream operation failed" } }, false, {});
        } else expect(sendJson).not.toHaveBeenCalled();
        const calls = authorize.mock.calls.length;
        if (late === "allow") release(undefined);
        else reject(new Error(PRIVATE));
        await pause(25);
        expect(unhandled).toEqual([]);
        expect(authorize).toHaveBeenCalledTimes(calls);
        expect(res.writeHead).not.toHaveBeenCalled();
        expect(res.write).not.toHaveBeenCalled();
        readsOnly(f, action === "runs:read" ? 0 : 1);
      } finally {
        deadline.abort(); release(undefined);
        await pending;
        process.off("unhandledRejection", onUnhandled);
        timeout.mockRestore();
      }
    }
  }, 10_000);
});

describe("deployment A2A capability and content errors", () => {
  it("A2A v1.0.1 §3.3.4 explicitly declines extended cards and history without disabling streaming", async () => {
    const f = await serve();
    expect(await (await f.card()).json()).toMatchObject({
      capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: true, stateTransitionHistory: false }, // P2 activates independent delivery.
      supportsAuthenticatedExtendedCard: true /* Card hook now advertises authenticated extended cards. */
    });
  });

  // P1 push-config CRUD now validates and authorizes rows; its expectations live in a2a-module-hooks.test.ts.
  it.each([
    // Extended-card methods now reject malformed parameters, not the capability itself.
    { method: "GetExtendedAgentCard", code: -32602 },
    { method: "agent/getAuthenticatedExtendedCard", code: -32602 }
  ])("A2A v1.0.1 §3.3.4/§3.3.2 $method returns $code after envelope validation before task access", async ({ method, code }) => {
    const authorize = vi.fn(() => ({ allow: false as const, status: 403 as const }));
    const f = await serve({ "entries:read": authorize, "runs:read": authorize, "runs:create": authorize,
      "runs:cancel": authorize, "runs:stream": authorize });
    f.state.draining = true;
    for (const envelope of [{ jsonrpc: "1.0", id: 0, method }, { jsonrpc: "2.0", method },
      { jsonrpc: "2.0", id: null, method }, { jsonrpc: "2.0", id: 0, method, extra: true }]) {
      await fault(await f.post(envelope), 200, -32600);
    }
    for (const unknown of ["unknown", `${method}/unknown`]) await fault(await f.rpc(unknown, {}), 200, -32601);
    // Omitted/empty params now succeed when authorized; those cases are covered by the card hook tests.
    // A2A 1.0 §5.7: GetExtendedAgentCard ignores fields it does not define, so only a malformed params value or tenant is refused.
    for (const params of method === "GetExtendedAgentCard" ? [null, [], 1, { tenant: 1 }] : [null, { id: "missing" }, { id: "r1" }]) {
      const response = await f.rpc(method, params, 0);
      expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: 0, error: { code } });
      await fault(response, 200, code);
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  describe.each(["SendMessage", "message/send", "SendStreamingMessage", "message/stream"])("%s content", (method) => {
    const v1 = method.startsWith("Send");
    const streaming = method === "SendStreamingMessage" || method === "message/stream";
    const part = (kind: string, fields: Record<string, unknown>) => ({ ...(v1 ? {} : { kind }), ...fields });
    const params = (parts: unknown[]) => ({ message: { ...(v1 ? v1Message : message), parts } });

    it("A2A v1.0.1 §3.1.1/§3.1.2/§3.3.2 distinguishes malformed parts from unsupported content before execution", async () => {
      const authorize = vi.fn(() => ({ allow: true as const }));
      const f = await serve({ "entries:read": authorize, "runs:create": authorize, "runs:read": authorize });
      // §4.1.6: null is valid data; a data part without its payload is malformed.
      const malformed = [null, {}, part("text", { text: 1 }), part("data", {}),
        part("text", { text: "Ada", data: {} }), part("text", { text: 1, mediaType: "image/png" }),
        part("text", { text: "Ada", mediaType: 7 }), part("text", { text: "Ada", mediaType: "" }),
        part("file", { file: {} }), part("file", { file: { uri: 1 } }),
        part("file", { file: { uri: "https://example.invalid/file", bytes: "YQ==" } }),
        part("file", { file: { uri: "https://example.invalid/file", mimeType: 7 } }),
        part("file", { file: { uri: "https://example.invalid/file" }, text: "Ada" }),
        ...(v1 ? [{ raw: 7 }, { url: "" }, { raw: "YQ==", url: "https://example.invalid/file" },
          { raw: "YQ==", text: "Ada" }, { raw: "YQ==", filename: 7 }] : [])];
      // Several parts are accepted (a2a-multipart.test.ts); a malformed part is refused wherever it sits.
      for (const parts of [[], ...malformed.map((value) => [value]),
        ...malformed.map((value) => [part("text", { text: "Ada" }), value])]) await fault(await f.rpc(method, params(parts)), 200, -32602);
      // Text and data parts still carry only text/plain or application/json; file content is no longer refused.
      const unsupported = [part("text", { text: "Ada", mediaType: "text/html" }),
        part("data", { data: { name: "Ada" }, mediaType: "application/xml" })];
      for (const value of unsupported) {
        const response = await f.rpc(method, params([value]), "unsupported-content");
        expect(response.headers.get("content-type")).not.toContain("text/event-stream");
        expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: "unsupported-content", error: { code: -32005 } });
        await fault(response, 200, -32005);
      }
      expect(authorize).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    });

    it("§4.1.6 accepts text part metadata without changing run input", async () => {
      const f = await serve(); f.state.outcome = "succeeded";
      const response = await f.rpc(method, params([part("text", { text: "Ada", metadata: { nested: [null, true, 1] } })]));
      if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
      else await result(response);
      expect(f.seen.find((request) => request.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: "Ada" });
    });

    it.each([
      { label: "array", data: [{ name: "Ada" }, [1, null, false]] }, { label: "empty array", data: [] },
      { label: "string", data: "Ada\n\"quoted\"" }, { label: "empty string", data: "" },
      { label: "number", data: 12.5 }, { label: "zero", data: 0 },
      { label: "true", data: true }, { label: "false", data: false }, { label: "null", data: null }
    ])("§4.1.6 passes $label data through using the existing JSON encoding", async ({ data }) => {
      const f = await serve(); f.state.outcome = "succeeded";
      const response = await f.rpc(method, params([part("data", { data })]));
      if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
      else await result(response);
      expect(f.seen.find((request) => request.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: data });
    });

    it("a data array shaped like Omega content parts is read as content parts and must be valid ones", async () => {
      const f = await serve();
      // Studio reads an array of {type} items as multimodal content; a malformed one is invalid params, not passed through.
      await fault(await f.rpc(method, params([part("data", { data: [{ type: "text" }] })])), 200, -32602);
      expect(f.seen.filter((request) => request.method === "POST")).toEqual([]);
    });

    it("§4.1.6 accepts data part metadata without forwarding it to the run", async () => {
      const f = await serve(); f.state.outcome = "succeeded";
      const data = { name: "Ada", nested: [null, 3] };
      const response = await f.rpc(method, params([part("data", { data, metadata: { source: "fixture" } })]));
      if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
      else await result(response);
      expect(f.seen.find((request) => request.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: data });
    });

    it("§4.1.6 inline file bytes and raw parts become inline file content, with annotations or unknown fields", async () => {
      const files = [part("file", { file: { bytes: "YQ==" } }), ...(v1 ? [{ raw: "YQ==" }] : [])];
      // Part-level mediaType and filename are A2A 1.0 fields; a 0.3 file part names them inside `file`.
      const extras = v1 ? [{}, { filename: "a.txt" }, { mediaType: "text/plain" }, { metadata: {} },
        { filename: "a.txt", mediaType: "text/plain", metadata: { source: "fixture" } }, { futureField: true }]
        : [{}, { metadata: {} }, { futureField: true }];
      for (const file of files) {
        for (const extra of extras) {
          const f = await serve(); f.state.outcome = "succeeded";
          const response = await f.rpc(method, params([{ ...file, ...extra }]));
          if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
          else await result(response);
          expect(f.seen.find((request) => request.path.endsWith("/runs"))?.body).toEqual({ entry: "greet", input: [{
            type: "file", data: "YQ==",
            ...("mediaType" in extra ? { mimeType: extra.mediaType } : {}),
            ...("filename" in extra ? { filename: extra.filename } : {}) }] });
        }
      }
    });

    it("§4.1.6 refuses a file part by URL with -32005 before execution, with annotations or unknown fields", async () => {
      const authorize = vi.fn(() => ({ allow: true as const }));
      const f = await serve({ "entries:read": authorize, "runs:create": authorize, "runs:read": authorize });
      const files = [part("file", { file: { uri: "https://example.invalid/file" } }),
        part("file", { file: { uri: "s3://bucket/key", mimeType: "application/pdf", name: "a.pdf" } }),
        ...(v1 ? [{ url: "https://example.invalid/file" }, { url: "gs://bucket/key", mediaType: "application/pdf" }] : [])];
      for (const file of files) for (const extra of [{}, { metadata: {} }, { futureField: true }]) {
        const response = await f.rpc(method, params([{ ...file, ...extra }]), "unsupported-content");
        expect(response.headers.get("content-type")).not.toContain("text/event-stream");
        expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: "unsupported-content",
          error: { code: -32005, message: expect.stringContaining("message.parts[0]") } });
        await fault(response, 200, -32005);
      }
      expect(authorize).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    });

    it.skipIf(v1)("§4.1.6 refuses a 0.3 file part carrying the 1.0 part-level mediaType or filename", async () => {
      const f = await serve();
      for (const extra of [{ mediaType: "text/plain" }, { filename: "a.txt" }]) {
        await fault(await f.rpc(method, params([part("file", { file: { bytes: "YQ==" }, ...extra })])), 200, -32602);
      }
      expect(f.seen).toEqual([]);
    });

    it("§4.1.6 rejects non-object metadata on every part before execution", async () => {
      const f = await serve();
      const parts = [part("text", { text: "Ada" }), part("data", { data: null }),
        part("file", { file: { uri: "https://example.invalid/file" } }),
        ...(v1 ? [{ url: "https://example.invalid/file" }, { raw: "YQ==" }] : [])];
      for (const value of parts) for (const metadata of [null, [], "metadata", 1, true]) {
        await fault(await f.rpc(method, params([{ ...value, metadata }])), 200, -32602);
      }
      expect(f.seen).toEqual([]);
    });

    it("§4.1.6 rejects malformed filename and mediaType annotations before execution", async () => {
      const f = await serve();
      const files = [part("file", { file: { bytes: "YQ==" } }),
        ...(v1 ? [{ url: "https://example.invalid/file" }, { raw: "YQ==" }] : [])];
      for (const file of files) for (const extra of [{ filename: 1 }, { filename: null }, { filename: [] },
        { mediaType: 1 }, { mediaType: null }, { mediaType: "" }]) {
        await fault(await f.rpc(method, params([{ ...file, ...extra }])), 200, -32602);
      }
      expect(f.seen).toEqual([]);
    });

    it("§5.7 ignores unknown part fields without changing text or data input", async () => {
      const f = await serve(); f.state.outcome = "succeeded";
      for (const [kind, fields, input] of [["text", { text: "Ada" }, "Ada"],
        ["data", { data: { name: "Ada" } }, { name: "Ada" }]] as const) {
        const response = await f.rpc(method, params([part(kind, { ...fields, futureField: { nested: true } })]));
        if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
        else await result(response);
        expect(f.seen.filter((request) => request.path.endsWith("/runs")).at(-1)?.body).toEqual({ entry: "greet", input });
      }
    });

    it("§4.1.6 still rejects every pair of content fields including null data", async () => {
      const f = await serve();
      const fields = [{ text: "Ada" }, { data: null }, { file: { bytes: "YQ==" } },
        { raw: "YQ==" }, { url: "https://example.invalid/file" }];
      for (let first = 0; first < fields.length; first++) for (let second = first + 1; second < fields.length; second++) {
        await fault(await f.rpc(method, params([{ ...(v1 ? {} : { kind: "text" }),
          ...fields[first], ...fields[second] }])), 200, -32602);
      }
      expect(f.seen).toEqual([]);
    });

    it("A2A v1.0.1 §3.1.1/§3.1.2 accepts supported declared media types without changing input", async () => {
      const f = await serve(); f.state.outcome = "succeeded";
      for (const [kind, fields, input] of [
        ["text", { text: "Ada", mediaType: "text/plain" }, "Ada"],
        ["data", { data: { name: "Ada" }, mediaType: "application/json" }, { name: "Ada" }]
      ] as const) {
        const response = await f.rpc(method, params([part(kind, fields)]));
        if (streaming) expect(await (await sse(response)).rest()).toHaveLength(1);
        else await result(response);
        expect(f.seen.filter((request) => request.method === "POST").at(-1)?.body).toEqual({ entry: "greet", input });
      }
      expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(2);
    });
  });
});

describe.each(["GetTask", "tasks/get"])("%s history limit", (method) => {
  it("A2A v1.0.1 §3.1.3 validates historyLength and caps valid requests at zero without bypassing task access", async () => {
    const read = vi.fn(() => ({ allow: true as const }));
    const f = await serve({ "runs:read": read });
    // §3.1.3/§3.2.4: an explicit null historyLength is unset (as in SendMessage), so only these are invalid.
    for (const historyLength of [-1, 0.5, "1", false, {}, []]) {
      await fault(await f.rpc(method, { id: "r1", historyLength }), 200, -32602);
    }
    expect(read).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
    for (const historyLength of [0, 1, 100]) {
      const task = await result(await f.rpc(method, { id: "r1", historyLength }));
      expect(task).toMatchObject({ id: "r1", status: { state: method === "GetTask" ? "TASK_STATE_WORKING" : "working" } });
      expect(task).not.toHaveProperty("history");
    }
    expect(read).toHaveBeenCalledTimes(3);
    expect(f.seen.map(({ method, path }) => ({ method, path }))).toEqual(
      Array.from({ length: 3 }, () => ({ method: "GET", path: "/studio/v1/runs/r1" })));
    const g = await serve({ "runs:read": () => ({ allow: false, status: 403 }) });
    await fault(await g.rpc(method, { id: "r1", historyLength: 1 }), 403, -32000);
    expect(g.seen).toEqual([]);
    await fault(await f.rpc(method, { id: "missing", historyLength: 0 }), 200, -32001);
    f.state.entryId = "other";
    await fault(await f.rpc(method, { id: "r1", historyLength: 1 }), 200, -32001);
  });
});

describe("deployment A2A version negotiation", () => {
  const versioned = (f: Awaited<ReturnType<typeof serve>>, version: string | undefined, method: string, params: unknown, id: string | number = 7) =>
    f.post({ jsonrpc: "2.0", id, method, params }, version === undefined ? {} : { "a2a-version": version });
  const v1Async = { ...v1Send, configuration: { returnImmediately: true } };
  const legacyAsync = { ...send, configuration: { blocking: false } };

  it.each([
    { version: "1.0", method: "SendMessage", params: v1Async },
    { version: "1.0.1", method: "SendMessage", params: v1Async },
    { version: "0.3", method: "message/send", params: legacyAsync },
    { version: "0.3.0", method: "message/send", params: legacyAsync },
    { version: "", method: "message/send", params: legacyAsync },
    { version: undefined, method: "SendMessage", params: v1Async },
    { version: undefined, method: "message/send", params: legacyAsync }
  ])("A2A v1.0.1 version header $version accepts $method from its own method table", async ({ version, method, params }) => {
    const f = await serve();
    const response = await versioned(f, version, method, params);
    expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: 7 });
    await result(response);
    expect(f.seen.map((request) => request.path)).toContain("/studio/v1/threads/thread-1/runs");
  });

  it.each([
    { version: "1.0", method: "message/send" }, { version: "1.0", method: "tasks/get" },
    { version: "1.0", method: "message/stream" }, { version: "1.0", method: "tasks/resubscribe" },
    { version: "1.0", method: "tasks/pushNotificationConfig/set" }, { version: "1.0", method: "agent/getAuthenticatedExtendedCard" },
    { version: "0.3", method: "SendMessage" }, { version: "0.3", method: "GetTask" },
    { version: "0.3", method: "SendStreamingMessage" }, { version: "0.3", method: "SubscribeToTask" },
    { version: "0.3", method: "CreateTaskPushNotificationConfig" }, { version: "0.3", method: "GetExtendedAgentCard" },
    { version: "", method: "SendMessage" }, { version: "1.0.1", method: "tasks/cancel" }
  ])("A2A v1.0.1 version $version refuses $method from the other table as MethodNotFound before work", async ({ version, method }) => {
    const authorize = vi.fn(() => ({ allow: true as const }));
    const f = await serve({ "entries:read": authorize, "runs:read": authorize, "runs:create": authorize,
      "runs:cancel": authorize, "runs:stream": authorize });
    const response = await versioned(f, version, method, method.includes("/") || method.startsWith("Send") ? send : { id: "r1" });
    expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: 7, error: { code: -32601 } });
    await fault(response, 200, -32601);
    expect(authorize).not.toHaveBeenCalled();
    expect(f.seen).toEqual([]);
  });

  it.each(["2.0", "0.2", "1.1", "1", "v1.0", "1.0.x", "1.0, 0.3", "latest", "01.0"])(
    "A2A v1.0.1 §3.3.2 unsupported or malformed version %s returns -32009 before any work", async (version) => {
      const authorize = vi.fn(() => ({ allow: true as const }));
      const f = await serve({ "entries:read": authorize, "runs:read": authorize, "runs:create": authorize,
        "runs:cancel": authorize, "runs:stream": authorize });
      f.state.draining = true;
      for (const [method, params] of [["SendMessage", v1Send], ["message/send", send], ["GetTask", { id: "r1" }],
        ["GetExtendedAgentCard", {}], ["tasks/pushNotificationConfig/set", {}], ["unknown", {}]] as const) {
        const response = await versioned(f, version, method, params, 0);
        expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: 0, error: { code: -32009 } });
        await fault(response, 200, -32009);
      }
      await fault(await f.post({ jsonrpc: "2.0", method: "SendMessage", params: v1Send }, { "a2a-version": version }), 200, -32600);
      expect(authorize).not.toHaveBeenCalled();
      expect(f.seen).toEqual([]);
    });

  it("A2A v1.0.1 card lists JSONRPC interfaces at 1.0 (preferred) and 0.3 and keeps the legacy fields", async () => {
    const f = await serve();
    const card = await (await f.card({ "a2a-version": "2.0" })).json();
    // v1 stream frames now match StreamResponse, so §8.3.1 permits preferring 1.0 without removing 0.3.
    // The HTTP+JSON hook appends its interface after both existing JSONRPC bindings.
    expect(card.supportedInterfaces).toEqual([{ url: f.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: f.url, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
      { url: `${f.url}/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }]);
    expect(card).toMatchObject({ protocolVersion: "0.3.0", url: f.url, preferredTransport: "JSONRPC" });
  });
});

describe("deployment A2A SendMessage configuration", () => {
  const sendOf = (method: string) => method === "SendMessage" || method === "SendStreamingMessage" ? v1Send : send;
  const early = (method: string) => method === "SendMessage" ? { returnImmediately: true } : { blocking: false };

  it.each(["SendMessage", "message/send"])(
    "A2A v1.0.1 §3.2.2/§3.2.4 %s accepts historyLength, covered acceptedOutputModes and ignores unknown fields", async (method) => {
      for (const extra of [{ historyLength: 0 }, { historyLength: 5 }, { historyLength: null }, { acceptedOutputModes: [] },
        { acceptedOutputModes: ["text/plain"] }, { acceptedOutputModes: ["image/png", "application/json"] },
        { acceptedOutputModes: ["*/*"] }, { acceptedOutputModes: ["TEXT/*"] }, { acceptedOutputModes: ["application/json; charset=utf-8"] },
        { acceptedOutputModes: null }, { futureField: { nested: true } }, { historyLength: 2, acceptedOutputModes: ["text/plain"], other: 1 }]) {
        const f = await serve();
        const value = await result(await f.rpc(method, { ...sendOf(method), configuration: { ...early(method), ...extra } }));
        const task = method === "SendMessage" ? value.task : value;
        expect(task).toMatchObject({ id: "r1" });
        expect(task.history).toBeUndefined();
        expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
      }
    });

  it.each(["SendMessage", "message/send", "SendStreamingMessage", "message/stream"])(
    "A2A v1.0.1 §3.2.2/§3.3.2 %s refuses acceptedOutputModes the agent cannot produce with -32005 before work", async (method) => {
      const f = await serve();
      for (const modes of [["image/png"], ["audio/*", "video/mp4"], ["text/html"], ["application/pdf"]]) {
        const response = await f.post({ jsonrpc: "2.0", id: 4, method, params: { ...sendOf(method), configuration: { acceptedOutputModes: modes } } },
          method.includes("tream") ? { accept: "text/event-stream" } : {});
        expect(await response.clone().json()).toMatchObject({ jsonrpc: "2.0", id: 4, error: { code: -32005 } });
        await fault(response, 200, -32005);
      }
      expect(f.seen).toEqual([]);
    });

  it.each(["SendMessage", "message/send"])(
    "A2A v1.0.1 §3.2.2/§3.3.4 %s accepts a push notification config", async (method) => {
      const f = await serve();
      for (const configuration of [{ taskPushNotificationConfig: { url: "https://client.example/hook" } },
        { pushNotificationConfig: { url: "https://client.example/hook" } }]) {
        // P2 delivery makes the old -32003 capability expectation obsolete for both configuration spellings.
        expect(await result(await f.rpc(method, { ...sendOf(method), configuration }))).toMatchObject(
          method === "SendMessage" ? { task: { id: "r1" } } : { id: "r1" });
      }
      expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(2);
    });

  it.each(["SendMessage", "message/send"])("A2A v1.0.1 §3.3.2 %s keeps malformed known fields as -32602", async (method) => {
    const f = await serve();
    for (const configuration of [{ historyLength: -1 }, { historyLength: 1.5 }, { historyLength: "3" }, { historyLength: true },
      { acceptedOutputModes: "text/plain" }, { acceptedOutputModes: [1] }, { acceptedOutputModes: [""] },
      { acceptedOutputModes: ["text/plain", " "] }, { returnImmediately: "yes" }]) {
      await fault(await f.rpc(method, { ...sendOf(method), configuration }), 200, -32602);
    }
    expect(f.seen).toEqual([]);
  });
});

describe("deployment A2A over real HTTP", () => {
  it("admits bearer and origin before card or RPC upstream access", async () => {
    const f = await serve();
    for (const authorization of ["", "Bearer wrong"]) {
      expect((await f.card({ authorization })).status).toBe(401);
      expect((await f.post({ jsonrpc: "2.0", id: 1, method: "message/send", params: send }, { authorization })).status).toBe(401);
    }
    expect((await f.card({ origin: "https://blocked.example" })).status).toBe(403);
    expect((await f.post({}, { origin: "https://blocked.example" })).status).toBe(403);
    expect(f.seen).toEqual([]);
    expect((await f.card()).status).toBe(200);
    expect(f.seen.every((request) => request.authorization === `Bearer ${PRIVATE}`)).toBe(true);
  });

  it("discovers only the authenticated entry with truthful capabilities and no forwarded origin trust", async () => {
    const f = await serve();
    const response = await f.card({ host: "untrusted.example", "x-forwarded-host": "untrusted.example", "x-forwarded-proto": "https" });
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://allowed.example");
    expect(await response.json()).toMatchObject({ name: "Greet", protocolVersion: "0.3.0", url: f.url, // the bound loopback origin, never the Host header
      preferredTransport: "JSONRPC", defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      capabilities: { streaming: true, pushNotifications: true, stateTransitionHistory: false }, // P2 activates independent delivery.
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }],
      supportsAuthenticatedExtendedCard: true /* Card hook now advertises authenticated extended cards. */, skills: [{ id: "greet" }] });
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet"]);
    expect((await fetch(f.url.replace("greet", "missing") + "/.well-known/agent-card.json", { headers })).status).toBe(404);
  });

  it("sends nonblocking with id zero, reads real output, and cancels the associated run", async () => {
    const f = await serve();
    const response = await f.rpc("message/send", { ...send, configuration: { blocking: false } }, 0);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 0, result: { kind: "task", id: "r1", contextId: "thread-1", status: { state: "working" } } });
    expect(body.result.artifacts).toBeUndefined();
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs", "/studio/v1/runs/r1"]);
    expect(f.seen[2]).toMatchObject({ method: "POST", body: { entry: "greet", input: "Ada" }, prefer: "respond-async" });
    f.state.outcome = "succeeded";
    expect(await result(await f.rpc("tasks/get", { id: "r1" }))).toMatchObject({ id: "r1", status: { state: "completed" },
      artifacts: [{ artifactId: "r1:output", parts: [{ kind: "data", data: { output: f.state.output } }] }] });
    f.state.outcome = "running";
    expect(await result(await f.rpc("tasks/cancel", { id: "r1" }))).toMatchObject({ id: "r1", status: { state: "canceled" } });
    expect(f.seen.slice(-2).map((request) => request.path)).toEqual(["/studio/v1/runs/r1", "/studio/v1/runs/r1/cancel"]);
  });

  it("maps one data object to input unchanged and returns actual string output as text", async () => {
    const f = await serve();
    const data = { name: "Ada", nested: { preserved: true } };
    await result(await f.rpc("message/send", { message: { ...message, parts: [{ kind: "data", data }] } }));
    expect(f.seen[2]?.body).toEqual({ entry: "greet", input: data });
    f.state.outcome = "succeeded"; f.state.output = "Hello, Ada";
    expect(await result(await f.rpc("tasks/get", { id: "r1" }))).toMatchObject({
      artifacts: [{ parts: [{ kind: "text", text: "Hello, Ada" }] }]
    });
  });

  it.each([
    ["queued", "submitted"], ["running", "working"], ["waiting", "input-required"], ["paused", "input-required"],
    ["failed", "failed"], ["interrupted", "failed"], ["cancelled", "canceled"]
  ])("maps Studio %s to A2A %s without success artifacts or internal errors", async (outcome, expected) => {
    const f = await serve(); f.state.outcome = outcome;
    const task = await result(await f.rpc("tasks/get", { id: "r1" }));
    expect(task.status.state).toBe(expected);
    expect(task.artifacts).toBeUndefined();
    expect(JSON.stringify(task)).not.toContain(PRIVATE);
  });

  it.each(["entries:read", "threads:create", "threads:create_run", "runs:read", "runs:cancel"] as const)("authorizes each mapped %s operation", async (key) => {
    const asked: string[] = [];
    const f = await serve({ [key]: (request: ServeAuthRequest) => {
      asked.push(request.operationId); return { allow: false, status: 403, reason: PRIVATE } as const;
    } });
    const response = key === "entries:read" ? await f.card() : key === "runs:cancel"
      ? await f.rpc("tasks/cancel", { id: "r1" }) : await f.rpc("message/send", send);
    await fault(response, 403);
    expect(asked).toHaveLength(1);
    const denied = { "entries:read": "/studio/v1/entries/greet", "threads:create": "/studio/v1/threads",
      "threads:create_run": "/studio/v1/threads/thread-1/runs",
      "runs:read": "/studio/v1/runs/r1", "runs:cancel": "/studio/v1/runs/r1/cancel" };
    expect(f.seen.some((request) => request.path === denied[key])).toBe(false);
  });

  it("refuses cancellation before its read when run access is denied", async () => {
    const f = await serve({ "runs:read": () => ({ allow: false, status: 404, reason: PRIVATE }) });
    await fault(await f.rpc("tasks/cancel", { id: "r1" }), 404);
    expect(f.seen).toEqual([]);
    expect((await f.card()).status).toBe(200);
  });

  it("drains new sends but allows card, get and cancel, including a drain begun in authorization", async () => {
    const f = await serve(); f.state.draining = true;
    await fault(await f.rpc("message/send", send), 503);
    expect(f.seen).toEqual([]);
    expect((await f.card()).status).toBe(200);
    await result(await f.rpc("tasks/get", { id: "r1" }));
    await result(await f.rpc("tasks/cancel", { id: "r1" }));
    let drain = () => {};
    const g = await serve({ "threads:create": () => { drain(); return { allow: true }; } });
    drain = () => { g.state.draining = true; };
    await fault(await g.rpc("message/send", send), 503);
    expect(g.seen.some((request) => request.method === "POST")).toBe(false);
  });

  it("refuses malformed envelopes, parameters, oversized bodies and invalid identifiers", async () => {
    const f = await serve();
    for (const value of [[], {}, { jsonrpc: "2.0", method: "message/send", params: send },
      { jsonrpc: "2.0", id: null, method: "message/send", params: send }]) await fault(await f.post(value), 200, -32600);
    await fault(await f.post("{"), 200, -32700);
    await fault(await f.post("x".repeat(1024 * 1024 + 1)), 413);
    await fault(await f.post({}, { "content-type": "text/plain" }), 415);
    // A2A v1.0.1 §3.1.3 permits non-negative historyLength, even with a server limit of zero.
    for (const params of [[], {}, { id: "../r1" }, { id: "" }, { id: 5 }, { id: "r1", historyLength: -1 }]) {
      await fault(await f.rpc("tasks/get", params), 200, -32602);
    }
    expect(f.seen).toEqual([]);
    await fault(await f.rpc("tasks/get", { id: "missing" }), 200, -32001);
    expect((await fetch(f.url + "/unexpected", { headers })).status).toBe(404);
    expect((await fetch(f.url, { headers })).status).toBe(405);
  });

  it("refuses unknown methods and unsupported message features without starting work", async () => {
    const f = await serve();
    // A2A v1.0.1 §3.3.4 capability refusals have dedicated coverage above, not MethodNotFound.
    for (const method of ["tasks/send", "ListTasks", "unknown"]) {
      await fault(await f.rpc(method, send), 200, -32601);
    }
    for (const params of [
      { ...send, contextId: "c1" },
      { message: { ...message, role: "agent" } }, { message: { ...message, messageId: "" } },
      { message: { ...message, parts: [] } },
      { message: { ...message, parts: Array.from({ length: 33 }, () => message.parts[0]) } },
      // A2A v1.0.1 §3.3.2: a malformed file remains InvalidParams.
      { message: { ...message, parts: [{ kind: "file", file: { uri: 1 } }] } },
      { message: { ...message, parts: [{ kind: "text", text: "Ada", data: {} }] } },
      // §4.1.6: null is valid data; keep the missing-payload refusal instead.
      { message: { ...message, parts: [{ kind: "data" }] } }
    ]) await fault(await f.rpc("message/send", params), 200, -32602);
    expect(f.seen).toEqual([]);
  });

  it("checks entry association before disclosing or cancelling runs and refuses terminal cancellation", async () => {
    const f = await serve(); f.state.entryId = "other";
    for (const method of ["tasks/get", "tasks/cancel"]) await fault(await f.rpc(method, { id: "r1" }), 200, -32001);
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
    await fault(await f.rpc("message/send", send), 200, -32001);
    f.state.entryId = "greet"; f.state.outcome = "succeeded";
    await fault(await f.rpc("tasks/cancel", { id: "r1" }), 200, -32002);
  });

  it("maps a cancel-completion race to task-not-cancelable without exposing upstream details", async () => {
    const f = await serve(); f.state.cancelRefused = true;
    await fault(await f.rpc("tasks/cancel", { id: "r1" }), 200, -32002);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/r1", "/studio/v1/runs/r1/cancel"]);
  });

  it("keeps an upstream body-size refusal as -32602 rather than an upstream failure", async () => {
    const f = await serve(); f.state.upstreamTooLarge = true;
    await fault(await f.rpc("message/send", send), 200, -32602);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs"]);
  });

  it("masks upstream failures and refuses upstream redirects", async () => {
    const f = await serve(); f.state.upstreamError = true;
    await fault(await f.rpc("tasks/get", { id: "r1" }), 200, -32603);
    f.state.upstreamError = false; f.state.redirect = true;
    await fault(await f.rpc("tasks/get", { id: "r1" }), 200, -32603);
    expect(f.seen.some((request) => request.path === "/redirect-target")).toBe(false);
  });

  it("bounds upstream waiting and stops waiting on disconnect without issuing cancellation", async () => {
    const f = await serve();
    expect((await f.card()).status).toBe(200);
    f.state.hang = true;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
    await fault(await f.rpc("tasks/get", { id: "r1" }), 200, -32603);
    spy.mockRestore();
    await vi.waitFor(() => expect(f.state.upstreamClosed).toBe(true));
    f.state.upstreamClosed = false;
    const count = f.seen.length;
    const abort = new AbortController();
    const pending = fetch(f.url, { method: "POST", headers, signal: abort.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "r1" } }) }).catch(() => undefined);
    await vi.waitFor(() => expect(f.seen.length).toBe(count + 1));
    abort.abort(); await pending;
    await vi.waitFor(() => expect(f.state.upstreamClosed).toBe(true));
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
  });
});

describe("deployment A2A SendMessage/GetTask", () => {
  it("keeps default SendMessage pending until join completes and GetTask reads the same durable output", async () => {
    const f = await serve(); f.state.holdJoin = true; f.state.threadId = "thread-1";
    f.state.output = { greeting: "Computed response", count: 7 };
    let settled = false;
    const pending = f.rpc("SendMessage", v1Send, 0).then((response) => { settled = true; return response; });
    void pending.catch(() => {});
    await vi.waitFor(() => expect(f.seen.some((request) => request.path === joinPath)).toBe(true));
    expect(settled).toBe(false);
    expect(f.seen.map((request) => request.path)).toEqual([
      "/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs", "/studio/v1/runs/r1", joinPath
    ]);
    expect(f.seen[2]).toMatchObject({ method: "POST", prefer: "respond-async", body: { entry: "greet", input: "Ada" } });
    expect(f.seen[4]).toMatchObject({ method: "GET", authorization: `Bearer ${PRIVATE}` });
    f.completeJoin();
    const response = await pending;
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ jsonrpc: "2.0", id: 0, result: { task: {
      id: "r1", contextId: "thread-1", status: { state: "TASK_STATE_COMPLETED" },
      artifacts: [{ artifactId: "r1:output", parts: [{ data: { output: f.state.output } }] }]
    } } });
    expect(await result(await f.rpc("GetTask", { id: "r1" }))).toEqual(body.result.task);
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
  });

  describe.each(["SendMessage", "message/send"] as const)("%s controls", (method) => {
    it.each([
      { label: "omitted", config: undefined, immediate: undefined },
      { label: "empty", config: {}, immediate: undefined },
      { label: "returnImmediately true", config: { returnImmediately: true }, immediate: true },
      { label: "returnImmediately false", config: { returnImmediately: false }, immediate: false },
      { label: "blocking true", config: { blocking: true }, immediate: false },
      { label: "blocking false", config: { blocking: false }, immediate: true },
      { label: "returnImmediately null", config: { returnImmediately: null }, immediate: undefined },
      { label: "blocking null", config: { blocking: null }, immediate: undefined },
      { label: "both null", config: { returnImmediately: null, blocking: null }, immediate: undefined },
      { label: "immediate true wins", config: { returnImmediately: true, blocking: true }, immediate: true },
      { label: "immediate false wins", config: { returnImmediately: false, blocking: false }, immediate: false },
      { label: "null falls back to blocking true", config: { returnImmediately: null, blocking: true }, immediate: false },
      { label: "null falls back to blocking false", config: { returnImmediately: null, blocking: false }, immediate: true },
      { label: "immediate true with null blocking", config: { returnImmediately: true, blocking: null }, immediate: true },
      { label: "immediate false with null blocking", config: { returnImmediately: false, blocking: null }, immediate: false }
    ])("$label", async ({ config, immediate }) => {
      const f = await serve();
      const v1 = method === "SendMessage";
      const early = immediate ?? !v1;
      const value = await result(await f.rpc(method, { ...(v1 ? v1Send : send),
        ...(config === undefined ? {} : { configuration: config }) }));
      const task = v1 ? value.task : value;
      expect(task).toMatchObject({ id: "r1", status: {
        state: v1 ? (early ? "TASK_STATE_WORKING" : "TASK_STATE_COMPLETED") : (early ? "working" : "completed")
      } });
      expect(f.seen.filter((request) => request.path === joinPath)).toHaveLength(early ? 0 : 1);
      expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
      if (early) expect(task.artifacts).toBeUndefined();
      else expect(task.artifacts[0].parts[0]).toEqual(v1 ? { data: { output: f.state.output } } : { kind: "data", data: { output: f.state.output } });
    });

    it.each([
      { label: "string immediate", config: { returnImmediately: "true" } },
      { label: "number immediate", config: { returnImmediately: 1 } },
      { label: "object immediate", config: { returnImmediately: {} } },
      { label: "array immediate", config: { returnImmediately: [] } },
      { label: "string blocking", config: { blocking: "false" } },
      { label: "number blocking", config: { blocking: 0 } },
      { label: "object blocking", config: { blocking: {} } },
      { label: "array blocking", config: { blocking: [] } },
      { label: "ignored invalid blocking with immediate true", config: { returnImmediately: true, blocking: "true" } },
      { label: "ignored invalid blocking with immediate false", config: { returnImmediately: false, blocking: 0 } },
      { label: "null configuration", config: null },
      { label: "boolean configuration", config: false },
      { label: "negative historyLength", config: { blocking: false, historyLength: -1 } }
    ])("rejects $label before any upstream work", async ({ config }) => {
      const f = await serve();
      await fault(await f.rpc(method, { ...(method === "SendMessage" ? v1Send : send), configuration: config }), 200, -32602);
      expect(f.seen).toEqual([]);
    });
  });

  it.each([
    { label: "text without kind", part: { text: "Ada" }, input: "Ada", kind: undefined },
    { label: "data without kind", part: { data: { name: "Ada", nested: { kept: true } } },
      input: { name: "Ada", nested: { kept: true } }, kind: undefined },
    { label: "text with kind", part: { kind: "text", text: "Ada" }, input: "Ada", kind: "message" },
    { label: "data with kind", part: { kind: "data", data: { name: "Ada" } }, input: { name: "Ada" }, kind: "message" }
  ])("accepts v1 $label and encodes actual string output", async ({ part, input, kind }) => {
    const f = await serve(); f.state.output = "Computed greeting";
    const value = await result(await f.rpc("SendMessage", { message: { ...v1Message, parts: [part],
      ...(kind === undefined ? {} : { kind }) } }));
    expect(f.seen[2]?.body).toEqual({ entry: "greet", input });
    expect(value.task.artifacts).toEqual([{ artifactId: "r1:output", parts: [{ text: "Computed greeting" }] }]);
  });

  it.each([
    ["queued", "TASK_STATE_SUBMITTED"], ["running", "TASK_STATE_WORKING"],
    ["waiting", "TASK_STATE_INPUT_REQUIRED"], ["paused", "TASK_STATE_INPUT_REQUIRED"],
    ["succeeded", "TASK_STATE_COMPLETED"], ["failed", "TASK_STATE_FAILED"],
    ["interrupted", "TASK_STATE_FAILED"], ["cancelled", "TASK_STATE_CANCELED"]
  ])("maps stored and joined %s truthfully to %s", async (outcome, expected) => {
    const f = await serve(); f.state.outcome = outcome; f.state.joinOutcome = outcome;
    const sent = (await result(await f.rpc("SendMessage", v1Send))).task;
    const read = await result(await f.rpc("GetTask", { id: "r1" }));
    expect(sent).toEqual(read);
    expect(sent).toMatchObject({ id: "r1", contextId: "thread-1", status: { state: expected } });
    if (outcome === "succeeded") expect(sent.artifacts[0].parts[0]).toEqual({ data: { output: f.state.output } });
    else expect(sent.artifacts).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(PRIVATE);
  });

  it.each([403, 404] as const)("does not join or disclose a task when post-create runs:read denies blocking SendMessage with %s", async (status) => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push(request.operationId); return { allow: false, status, reason: PRIVATE };
    } });
    await fault(await f.rpc("SendMessage", v1Send), status, -32000);
    expect(asked).toEqual(["getRun"]);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs"]);
    expect(f.seen.some((request) => request.path === joinPath)).toBe(false);
  });

  it("authorizes join separately after an allowed task read", async () => {
    const asked: Array<{ operationId: string; method: string; pathname: string }> = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push({ operationId: request.operationId, method: request.method, pathname: request.pathname });
      return request.operationId === "joinRun" ? { allow: false, status: 403, reason: PRIVATE } : { allow: true };
    } });
    await fault(await f.rpc("SendMessage", v1Send), 403, -32000);
    expect(asked).toEqual([
      { operationId: "getRun", method: "GET", pathname: "/studio/v1/runs/r1" },
      { operationId: "joinRun", method: "GET", pathname: joinPath }
    ]);
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs", "/studio/v1/runs/r1"]);
  });

  it.each(["id", "entry"] as const)("checks task %s association before joining", async (mismatch) => {
    const f = await serve();
    if (mismatch === "id") f.state.readId = "other";
    else f.state.entryId = "other";
    await fault(await f.rpc("SendMessage", v1Send), 200, -32001);
    expect(f.seen.some((request) => request.path === joinPath)).toBe(false);
    await fault(await f.rpc("GetTask", { id: "r1" }), 200, -32001);
  });

  it.each(["id", "entry"] as const)("checks final joined task %s association before disclosure", async (mismatch) => {
    const f = await serve(); f.state.output = PRIVATE;
    if (mismatch === "id") f.state.joinId = "other";
    else f.state.joinEntryId = "other";
    await fault(await f.rpc("SendMessage", v1Send), 200, -32001);
    expect(f.seen.filter((request) => request.path === joinPath)).toHaveLength(1);
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
  });

  it("authorizes GetTask before its durable read", async () => {
    const f = await serve({ "runs:read": () => ({ allow: false, status: 404, reason: PRIVATE }) });
    await fault(await f.rpc("GetTask", { id: "r1" }), 404, -32000);
    expect(f.seen).toEqual([]);
  });

  it.each([
    { label: "taskId alias", params: { taskId: "r1" } }, { label: "missing id", params: {} },
    { label: "array", params: [] }, { label: "empty id", params: { id: "" } },
    { label: "number id", params: { id: 1 } }, { label: "invalid id", params: { id: "../r1" } },
    // A2A v1.0.1 §3.1.3 allows historyLength >= 0; only invalid values belong in this table.
    { label: "negative history", params: { id: "r1", historyLength: -1 } }
  ])("rejects GetTask $label before upstream work", async ({ params }) => {
    const f = await serve();
    await fault(await f.rpc("GetTask", params), 200, -32602);
    expect(f.seen).toEqual([]);
  });

  it("GetTask ignores a metadata field it does not define (A2A 1.0 §5.7)", async () => {
    const f = await serve();
    expect(await result(await f.rpc("GetTask", { id: "r1", metadata: {} }))).toEqual(await result(await f.rpc("GetTask", { id: "r1" })));
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/r1", "/studio/v1/runs/r1"]);
  });

  it.each([
    { label: "context", params: { ...v1Send, contextId: "c1" } },
    { label: "agent role", params: { message: { ...v1Message, role: "ROLE_AGENT" } } },
    { label: "missing messageId", params: { message: { role: "ROLE_USER", parts: v1Message.parts } } },
    { label: "blank messageId", params: { message: { ...v1Message, messageId: "  " } } },
    { label: "message kind mismatch", params: { message: { ...v1Message, kind: "task" } } },
    { label: "part kind mismatch", params: { message: { ...v1Message, parts: [{ kind: "data", text: "Ada" }] } } },
    // A2A v1.0.1 §3.3.2 distinguishes malformed file params from unsupported well-formed content.
    { label: "malformed file", params: { message: { ...v1Message, parts: [{ file: { uri: 1 } }] } } },
    { label: "more than 32 parts", params: { message: { ...v1Message, parts: Array.from({ length: 33 }, () => v1Message.parts[0]) } } },
    { label: "no parts", params: { message: { ...v1Message, parts: [] } } },
    // §4.1.6: null data and object metadata are valid; retain only malformed counterparts.
    { label: "missing data", params: { message: { ...v1Message, parts: [{ kind: "data" }] } } },
    { label: "mixed text and data", params: { message: { ...v1Message, parts: [{ text: "Ada", data: {} }] } } },
    { label: "non-object part metadata", params: { message: { ...v1Message, parts: [{ text: "Ada", metadata: [] }] } } }
  ])("rejects unsupported v1 $label without upstream work", async ({ params }) => {
    const f = await serve();
    await fault(await f.rpc("SendMessage", params), 200, -32602);
    expect(f.seen).toEqual([]);
  });

  it("drains SendMessage creation including the auth race while GetTask remains readable", async () => {
    const f = await serve(); f.state.draining = true;
    await fault(await f.rpc("SendMessage", v1Send), 503, -32000);
    expect(f.seen).toEqual([]);
    expect(await result(await f.rpc("GetTask", { id: "r1" }))).toMatchObject({ status: { state: "TASK_STATE_WORKING" } });
    let drain = () => {};
    const g = await serve({ "threads:create": () => { drain(); return { allow: true }; } });
    drain = () => { g.state.draining = true; };
    await fault(await g.rpc("SendMessage", v1Send), 503, -32000);
    expect(g.seen.map((request) => request.path)).toEqual(["/studio/v1/entries/greet"]);
  });

  // A2A v1.0 §3.2.2: a blocking send waits for a terminal or interrupted state; the 60-second request signal does not end the join.
  const outlastsDeadline = async (method: "SendMessage" | "message/send") => {
    const f = await serve(); f.state.holdJoin = true;
    const v1 = method === "SendMessage";
    const deadline = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const pending = f.rpc(method, v1 ? v1Send : { ...send, configuration: { blocking: true } });
    void pending.catch(() => {});
    await vi.waitFor(() => expect(f.seen.some((request) => request.path === joinPath)).toBe(true));
    expect(spy).toHaveBeenCalledWith(60_000);
    deadline.abort();
    await pause(100);
    expect(f.state.joinClosed).toBe(false);
    f.completeJoin();
    const value = await result(await pending);
    const task = v1 ? value.task : value;
    expect(task).toMatchObject({ id: "r1", status: { state: v1 ? "TASK_STATE_COMPLETED" : "completed" } });
    expect(task.artifacts[0].parts[0]).toEqual(v1 ? { data: { output: f.state.output } } : { kind: "data", data: { output: f.state.output } });
    expect(f.seen.filter((request) => request.path === joinPath)).toHaveLength(1);
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
  };

  it("a blocking SendMessage whose run outlasts the request deadline returns the final Task", async () => {
    await outlastsDeadline("SendMessage");
  });

  it("a message/send with blocking true whose run outlasts the request deadline returns the final Task", async () => {
    await outlastsDeadline("message/send");
  });

  it("an authorization hook that never settles still stops at the 60-second deadline during a blocking send", async () => {
    let held = false;
    const f = await serve({ "runs:read": (request) => {
      if (request.operationId !== "joinRun") return { allow: true };
      held = true;
      return new Promise<never>(() => {});
    } });
    const deadline = new AbortController();
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const pending = f.rpc("SendMessage", v1Send);
    void pending.catch(() => {});
    await vi.waitFor(() => expect(held).toBe(true));
    expect(spy).toHaveBeenCalledWith(60_000);
    deadline.abort();
    await fault(await pending, 200, -32603);
    expect(f.seen.some((request) => request.path === joinPath)).toBe(false);
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
  });

  it("a caller disconnect still aborts a held blocking join after the request deadline", async () => {
    const f = await serve(); f.state.holdJoin = true;
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const abort = new AbortController();
    const pending = fetch(f.url, { method: "POST", headers, signal: abort.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: v1Send }) }).catch(() => undefined);
    await vi.waitFor(() => expect(f.seen.some((request) => request.path === joinPath)).toBe(true));
    deadline.abort();
    await pause(100);
    expect(f.state.joinClosed).toBe(false);
    abort.abort();
    expect(await pending).toBeUndefined();
    await vi.waitFor(() => expect(f.state.joinClosed).toBe(true));
    expect(f.state.outcome).toBe("running");
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
  });

  it("a blocking join lifts the transport's 300-second header and body limits while other upstream calls keep them", async () => {
    const f = await serve();
    const spy = vi.spyOn(globalThis, "fetch");
    await result(await f.rpc("SendMessage", v1Send));
    const origin = `http://${f.upstream.host}:${f.upstream.port}/`;
    const upstream = spy.mock.calls.filter(([url]) => String(url).startsWith(origin));
    const joins = upstream.filter(([url]) => new URL(String(url)).pathname === joinPath);
    const others = upstream.filter(([url]) => new URL(String(url)).pathname !== joinPath);
    expect(joins).toHaveLength(1);
    expect(joins[0]![1]).toHaveProperty("dispatcher");
    expect(others.length).toBeGreaterThan(0);
    for (const [, init] of others) expect(init).not.toHaveProperty("dispatcher");
  });

  it("stops blocking join on disconnect without cancellation or another execution", async () => {
    const f = await serve(); f.state.holdJoin = true;
    const abort = new AbortController();
    const pending = fetch(f.url, { method: "POST", headers, signal: abort.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: v1Send }) }).catch(() => undefined);
    await vi.waitFor(() => expect(f.seen.some((request) => request.path === joinPath)).toBe(true));
    abort.abort();
    expect(await pending).toBeUndefined();
    await vi.waitFor(() => expect(f.state.joinClosed).toBe(true));
    expect(f.state.outcome).toBe("running");
    expect(f.seen.filter((request) => request.method === "POST" && request.path.endsWith("/runs"))).toHaveLength(1);
    expect(f.seen.some((request) => request.path.endsWith("/cancel"))).toBe(false);
  });

  it.each(["joinError", "joinRedirect"] as const)("masks blocking %s without retrying or leaking upstream details", async (mode) => {
    const f = await serve(); f.state[mode] = true;
    await fault(await f.rpc("SendMessage", v1Send), 200, -32603);
    expect(f.seen.map((request) => request.path)).toEqual([
      "/studio/v1/entries/greet", "/studio/v1/threads", "/studio/v1/threads/thread-1/runs", "/studio/v1/runs/r1", joinPath
    ]);
  });
});

describe("deployment A2A with real keyless AgentServer", () => {
  it("completes SendMessage and GetTask against the actual stored keyless fixture run", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-v1-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite")
    });
    cleanups.push(() => handle.close());
    const rpc = async (method: string, params: unknown) => result(await fetch(`${handle.url}/a2a/greet`, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: "v1-fixture", method, params })
    }));
    const { task } = await rpc("SendMessage", { message: { ...v1Message, parts: [{ data: { name: "Ada" } }] } });
    expect(task).toMatchObject({ id: expect.any(String), status: { state: "TASK_STATE_COMPLETED" } });
    const response = await fetch(`${handle.url}/studio/v1/runs/${task.id}`, { headers });
    expect(response.status).toBe(200);
    const stored = await response.json();
    expect(stored).toMatchObject({ id: task.id, entryId: "greet", status: "succeeded" });
    expect(JSON.stringify(stored.output)).toContain("Ada");
    expect(stored.output).not.toEqual({ name: "Ada" });
    expect(task.contextId).toBe(stored.threadId ?? stored.id);
    const part = task.artifacts[0].parts[0];
    expect(part.kind === "text" ? part.text : part.data.output).toEqual(stored.output);
    expect(await rpc("GetTask", { id: task.id })).toEqual(task);
  });
  it("refuses a 250k envelope as 413 under the real Studio body limit", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-body-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite")
    });
    cleanups.push(() => handle.close());
    const body = JSON.stringify({ jsonrpc: "2.0", id: 17, method: "message/send", params: {
      message: { ...message, parts: [{ kind: "data", data: { name: "x".repeat(250_000) } }] }
    } });
    expect(Buffer.byteLength(body)).toBeGreaterThan(200_000);
    expect(Buffer.byteLength(body)).toBeLessThan(1024 * 1024);
    const response = await fetch(`${handle.url}/a2a/greet`, { method: "POST", headers, body });
    expect(response.status).toBe(413);
    expect(await response.json()).toHaveProperty("error");
    expect((await fetch(`${handle.url}/a2a/greet/.well-known/agent-card.json`, { headers })).status).toBe(200);
  });

  it("discovers, sends, reads durable run output and cancels a running fixture task", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite")
    });
    cleanups.push(() => handle.close());
    const rpc = async (entry: string, method: string, params: unknown) => result(await fetch(`${handle.url}/a2a/${entry}`, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params })
    }));
    const card = await fetch(`${handle.url}/a2a/greet/.well-known/agent-card.json`, { headers });
    expect(card.status).toBe(200);
    expect(await card.json()).toMatchObject({ skills: [{ id: "greet" }] });
    const task = await rpc("greet", "message/send", { message: { ...message, parts: [{ kind: "data", data: { name: "Ada" } }] } });
    expect(task.id).toEqual(expect.any(String));
    const joined = await fetch(`${handle.url}/studio/v1/runs/${task.id}/join`, { headers });
    expect(joined.status).toBe(200);
    const stored = await joined.json();
    expect(stored).toMatchObject({ id: task.id, entryId: "greet", status: "succeeded" });
    expect(JSON.stringify(stored.output)).toContain("Ada");
    const completed = await rpc("greet", "tasks/get", { id: task.id });
    expect(completed.status.state).toBe("completed");
    const part = completed.artifacts[0].parts[0];
    expect(part.kind === "text" ? part.text : part.data.output).toEqual(stored.output);
    const waiting = await rpc("wait", "message/send", { message: { ...message, parts: [{ kind: "data", data: {} }] } });
    expect(waiting.status.state).toBe("working");
    const canceled = await rpc("wait", "tasks/cancel", { id: waiting.id });
    expect(canceled).toMatchObject({ id: waiting.id, status: { state: "canceled" } });
    expect(await rpc("wait", "tasks/get", { id: waiting.id })).toMatchObject({ status: { state: "canceled" } });
  });
});


describe("deployment A2A CancelTask", () => {
  const readPath = "/studio/v1/runs/r1";
  const cancelPath = `${readPath}/cancel`;
  const operations = (f: Awaited<ReturnType<typeof serve>>) => f.seen.map(({ method, path }) => ({ method, path }));
  const readThenCancel = [{ method: "GET", path: readPath }, { method: "POST", path: cancelPath }];

  it("CancelTask cancels each active state with direct v1 result and id zero", async () => {
    for (const outcome of ["queued", "running", "waiting", "paused"]) {
      for (const id of [0, "cancel-request"]) {
        const asked: string[] = [];
        const f = await serve({ "runs:read": (request) => {
          asked.push(request.operationId); return { allow: true };
        }, "runs:cancel": (request) => {
          asked.push(request.operationId);
          expect(request).toMatchObject({ operationId: "cancelRun", method: "POST", pathname: cancelPath });
          return { allow: true };
        } });
        f.state.outcome = outcome;
        f.state.threadId = outcome === "queued" ? null : "thread-1";
        f.state.output = PRIVATE;
        const response = await f.rpc("CancelTask", { id: "r1" }, id);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ jsonrpc: "2.0", id, result: {
          id: "r1", contextId: f.state.threadId ?? "r1", status: { state: "TASK_STATE_CANCELED" }
        } });
        expect(asked).toEqual(["getRun", "cancelRun"]);
        expect(operations(f)).toEqual(readThenCancel);
        expect(f.seen[1]?.body).toEqual({});
        expect(f.state.outcome).toBe("cancelled");
      }
    }
  }, 30_000);

  it("CancelTask validates id-only params before upstream work", async () => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push(request.operationId); return { allow: true };
    }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
    for (const params of [undefined, null, [], {}, { id: "" }, { id: 1 }, { id: null }, { id: false },
      { id: {} }, { id: [] }, { id: "../r1" }, { id: " r1" }, { id: "r/1" }, { id: "x".repeat(257) },
      { taskId: "r1" }, { id: "r1", tenant: 1 }, { id: "r1", metadata: [] }]) {
      await fault(await f.rpc("CancelTask", params), 200, -32602);
    }
    // A2A v1.0.1 §3.3.4: extended-card refusal is covered separately as UnsupportedOperation.
    await fault(await f.rpc("ListTasks", {}), 200, -32601);
    expect(asked).toEqual([]);
    expect(f.seen).toEqual([]);
  });

  it("CancelTask ignores params fields it does not define and cancels the task named by id (A2A 1.0 §5.7)", async () => {
    for (const params of [{ id: "r1", taskId: "r1" }, { id: "r1", historyLength: 0 }, { id: "r1", historyLength: 1 }]) {
      const f = await serve();
      expect(await result(await f.rpc("CancelTask", params))).toMatchObject({ id: "r1", status: { state: "TASK_STATE_CANCELED" } });
      expect(operations(f)).toEqual(readThenCancel);
    }
  });

  it("CancelTask requires runs read before disclosure or mutation", async () => {
    for (const status of [403, 404] as const) {
      for (const outcome of ["running", "succeeded", "cancelled"]) {
        const asked: string[] = [];
        const f = await serve({ "runs:read": (request) => {
          asked.push(request.operationId);
          expect(request).toMatchObject({ operationId: "getRun", method: "GET", pathname: readPath });
          return { allow: false, status, reason: PRIVATE };
        }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
        f.state.outcome = outcome; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
        const response = await f.rpc("CancelTask", { id: "r1" });
        expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 1,
          error: { code: -32000, message: "Operation not permitted" } });
        await fault(response, status, -32000);
        expect(asked).toEqual(["getRun"]);
        expect(f.seen).toEqual([]);
        expect(f.state.outcome).toBe(outcome);
      }
    }
  });

  it("CancelTask authorizes cancellation separately after allowed read", async () => {
    const asked: Array<{ operationId: string; method: string; pathname: string }> = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push({ operationId: request.operationId, method: request.method, pathname: request.pathname });
      return { allow: true };
    }, "runs:cancel": (request) => {
      asked.push({ operationId: request.operationId, method: request.method, pathname: request.pathname });
      return { allow: false, status: 403, reason: PRIVATE };
    } });
    f.state.threadId = PRIVATE; f.state.output = PRIVATE;
    const response = await f.rpc("CancelTask", { id: "r1" });
    expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32000, message: "Operation not permitted" } });
    await fault(response, 403, -32000);
    expect(asked).toEqual([
      { operationId: "getRun", method: "GET", pathname: readPath },
      { operationId: "cancelRun", method: "POST", pathname: cancelPath }
    ]);
    expect(operations(f)).toEqual([{ method: "GET", path: readPath }]);
    expect(f.state.outcome).toBe("running");
  });

  it("CancelTask rejects read association mismatches", async () => {
    for (const mismatch of ["id", "entry"]) {
      const asked: string[] = [];
      const f = await serve({ "runs:read": (request) => {
        asked.push(request.operationId); return { allow: true };
      }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
      if (mismatch === "id") f.state.readId = "other";
      else f.state.entryId = "other";
      f.state.threadId = PRIVATE; f.state.output = PRIVATE;
      await fault(await f.rpc("CancelTask", { id: "r1" }), 200, -32001);
      expect(asked).toEqual(["getRun"]);
      expect(operations(f)).toEqual([{ method: "GET", path: readPath }]);
      expect(f.state.outcome).toBe("running");
    }
  });

  it("CancelTask rejects final cancellation association mismatches", async () => {
    for (const mismatch of ["id", "entry"]) {
      const f = await serve(); f.state.threadId = PRIVATE; f.state.output = PRIVATE;
      if (mismatch === "id") f.state.cancelId = "other";
      else f.state.cancelEntryId = "other";
      const response = await f.rpc("CancelTask", { id: "r1" });
      expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 1,
        error: { code: -32001, message: "Entry or task not found", data: errorInfo("TASK_NOT_FOUND") } });
      await fault(response, 200, -32001);
      expect(operations(f)).toEqual(readThenCancel);
    }
  });

  it("CancelTask refuses terminal states without another mutation", async () => {
    for (const outcome of ["succeeded", "failed", "interrupted", "cancelled"]) {
      const asked: string[] = [];
      const f = await serve({ "runs:read": (request) => {
        asked.push(request.operationId); return { allow: true };
      }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
      f.state.outcome = outcome; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
      await fault(await f.rpc("CancelTask", { id: "r1" }), 200, -32002);
      expect(asked).toEqual(["getRun"]);
      expect(operations(f)).toEqual([{ method: "GET", path: readPath }]);
      expect(f.state.outcome).toBe(outcome);
    }
  });

  it("CancelTask maps a completion race without upstream details", async () => {
    const f = await serve(); f.state.cancelRefused = true;
    await fault(await f.rpc("CancelTask", { id: "r1" }), 200, -32002);
    expect(operations(f)).toEqual(readThenCancel);
  });

  it("CancelTask reports an absent task without cancellation", async () => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push(request.operationId);
      expect(request).toMatchObject({ operationId: "getRun", method: "GET", pathname: "/studio/v1/runs/missing" });
      return { allow: true };
    }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
    await fault(await f.rpc("CancelTask", { id: "missing" }), 200, -32001);
    expect(asked).toEqual(["getRun"]);
    expect(operations(f)).toEqual([{ method: "GET", path: "/studio/v1/runs/missing" }]);
  });

  it("CancelTask stays available while draining", async () => {
    for (const duringRead of [false, true]) {
      let drain = () => {};
      const f = await serve({ "runs:read": () => { if (duringRead) drain(); return { allow: true }; } });
      drain = () => { f.state.draining = true; };
      if (!duringRead) drain();
      expect(await result(await f.rpc("CancelTask", { id: "r1" }))).toEqual({
        id: "r1", contextId: "r1", status: { state: "TASK_STATE_CANCELED" }
      });
      expect(f.state.draining).toBe(true);
      expect(operations(f)).toEqual(readThenCancel);
    }
  });

  it("CancelTask repeated calls have no second cancellation effect", async () => {
    const asked: string[] = [];
    const f = await serve({ "runs:read": (request) => {
      asked.push(request.operationId); return { allow: true };
    }, "runs:cancel": (request) => { asked.push(request.operationId); return { allow: true }; } });
    expect(await result(await f.rpc("CancelTask", { id: "r1" }))).toEqual({
      id: "r1", contextId: "r1", status: { state: "TASK_STATE_CANCELED" }
    });
    await fault(await f.rpc("CancelTask", { id: "r1" }), 200, -32002);
    expect(asked).toEqual(["getRun", "cancelRun", "getRun"]);
    expect(operations(f)).toEqual([...readThenCancel, { method: "GET", path: readPath }]);
    expect(f.state.outcome).toBe("cancelled");
  });

  it("CancelTask masks upstream failures and refuses redirects", async () => {
    for (const mode of ["upstreamError", "redirect", "cancelError", "cancelRedirect"] as const) {
      const f = await serve(); f.state[mode] = true; f.state.output = PRIVATE; f.state.threadId = PRIVATE;
      const response = await f.rpc("CancelTask", { id: "r1" });
      expect(await response.clone().json()).toEqual({ jsonrpc: "2.0", id: 1,
        error: { code: -32603, message: "Upstream operation failed" } });
      await fault(response, 200, -32603);
      expect(operations(f)).toEqual(mode === "upstreamError" || mode === "redirect"
        ? [{ method: "GET", path: readPath }] : readThenCancel);
      expect(f.state.outcome).toBe("running");
    }
  });

  it("CancelTask cancels the real keyless wait run and GetTask agrees", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-a2a-cancel-v1-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const handle = await startAgentServer({
      projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)),
      token: TOKEN, port: 0, storePath: path.join(dir, "runs.sqlite")
    });
    cleanups.push(() => handle.close());
    const rpc = (method: string, params: unknown) => fetch(`${handle.url}/a2a/wait`, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method, params })
    });
    const started = await result(await rpc("message/send", {
      message: { ...message, parts: [{ kind: "data", data: {} }] }
    }));
    expect(started.id).toEqual(expect.any(String));
    const readStored = async () => {
      const response = await fetch(`${handle.url}/studio/v1/runs/${started.id}`, { headers });
      expect(response.status).toBe(200);
      return response.json();
    };
    // Observe durable readiness rather than sleeping and racing the fixture's bounded wait.
    await vi.waitFor(async () => {
      expect(await readStored()).toMatchObject({ id: started.id, entryId: "wait", status: "running" });
    }, { timeout: 1000, interval: 10 });
    const response = await rpc("CancelTask", { id: started.id });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ jsonrpc: "2.0", id: 0, result: {
      id: started.id, contextId: started.contextId, status: { state: "TASK_STATE_CANCELED", timestamp: expect.any(String) }
    } });
    expect(await result(await rpc("GetTask", { id: started.id }))).toEqual({ ...body.result,
      status: { ...body.result.status, timestamp: expect.any(String) } });
    const stored = await readStored();
    expect(stored).toMatchObject({ id: started.id, entryId: "wait", status: "cancelled" });
    expect(body.result.contextId).toBe(stored.threadId ?? stored.id);
  }, 30_000);
});

describe("A2A v1.0.1 v1 Task shape and spec-valid request fields", () => {
  it.each([
    ["2026-11-16T09:30:00.123Z", "2026-11-16T09:30:00.123Z"], ["2026-11-16T10:30:00+01:00", "2026-11-16T09:30:00.000Z"],
    ["not a time", undefined], ["not-a-timeZ", undefined], ["2026-13-45T99:99:99Z", undefined], ["2026-02-30T09:30:00Z", undefined],
    ["2026-02-30T10:30:00+01:00", undefined], ["2026-11-16T09:30:00.123456Z", "2026-11-16T09:30:00.123456Z"],
    ["2026-11-16T09:30:00Z\n", undefined], ["2028-02-29T00:00:00Z", "2028-02-29T00:00:00Z"], ["2026-02-29T00:00:00Z", undefined], [undefined, undefined]
  ] as const)("Appendix A.2.1/§4.1.2/§5.6.1 v1 results carry no kind and a UTC status timestamp (%s)", async (updatedAt, expected) => {
    const f = await serve(); f.state.outcome = "succeeded"; f.state.updatedAt = updatedAt;
    const status = { state: "TASK_STATE_COMPLETED", ...(expected === undefined ? {} : { timestamp: expected }) };
    const v1Task = { id: "r1", contextId: "r1", status, artifacts: [{ artifactId: "r1:output", parts: [{ data: { output: f.state.output } }] }] };
    expect(await result(await f.rpc("GetTask", { id: "r1" }))).toEqual(v1Task);
    const sent = (await result(await f.rpc("SendMessage", { ...v1Send, configuration: { returnImmediately: true } }))).task;
    expect(sent).toEqual({ ...v1Task, contextId: "thread-1" });
    const legacy = await result(await f.rpc("tasks/get", { id: "r1" }));
    expect(legacy).toMatchObject({ kind: "task", status: { state: "completed" } });
    expect(legacy.status).not.toHaveProperty("timestamp");
    expect(legacy.artifacts[0].parts[0]).toHaveProperty("kind", "data");
  });

  it("v1 CancelTask returns the v1 shape and tasks/cancel keeps the 0.3 shape", async () => {
    const f = await serve(); f.state.updatedAt = "2026-11-16T09:30:00.000Z";
    expect(await result(await f.rpc("CancelTask", { id: "r1" }))).toEqual({
      id: "r1", contextId: "r1", status: { state: "TASK_STATE_CANCELED", timestamp: "2026-11-16T09:30:00.000Z" } });
    f.state.outcome = "running";
    expect(await result(await f.rpc("tasks/cancel", { id: "r1" }))).toEqual({ kind: "task", id: "r1", contextId: "r1", status: { state: "canceled" } });
  });

  it("§3.2.1/§4.1.4 accepts tenant, metadata, extensions and referenceTaskIds only request metadata reaches the run", async () => {
    for (const [method, base, sendMessage] of [["SendMessage", v1Send, v1Message], ["message/send", send, message]] as const) {
      const f = await serve();
      const value = await result(await f.rpc(method, { tenant: "acme", metadata: { trace: "x" }, message: { ...sendMessage,
        metadata: { origin: "client" }, extensions: ["https://example.com/ext/v1"], referenceTaskIds: ["r0"] },
      configuration: method === "SendMessage" ? { returnImmediately: true } : { blocking: false } }));
      expect((method === "SendMessage" ? value.task : value).id).toBe("r1");
      // Request-level metadata becomes Task.metadata through the run's a2aTask namespace; message metadata,
      // extensions, referenceTaskIds and tenant still leave the run unchanged.
      expect(f.seen.find((request) => request.path.endsWith("/runs"))?.body)
        .toEqual({ entry: "greet", input: "Ada", metadata: { a2aTask: { trace: "x" } } });
      void base;
    }
    const g = await serve();
    expect(await result(await g.rpc("GetTask", { id: "r1", tenant: "acme", historyLength: null }))).toMatchObject({ id: "r1" });
    expect(await result(await g.rpc("CancelTask", { id: "r1", tenant: "acme", metadata: {} }))).toMatchObject({ id: "r1" });
  });

  it.each([
    { label: "tenant number", params: { ...v1Send, tenant: 1 } }, { label: "metadata array", params: { ...v1Send, metadata: [] } },
    { label: "message metadata null", params: { message: { ...v1Message, metadata: null } } },
    { label: "extensions string", params: { message: { ...v1Message, extensions: "x" } } },
    { label: "extensions number", params: { message: { ...v1Message, extensions: [1] } } },
    { label: "extension not a URI", params: { message: { ...v1Message, extensions: ["not a uri"] } } },
    { label: "extension relative", params: { message: { ...v1Message, extensions: ["/ext/v1"] } } },
    { label: "extension padded", params: { message: { ...v1Message, extensions: [" https://example.org/ext "] } } },
    { label: "extension inner space", params: { message: { ...v1Message, extensions: ["https://example.org/a b"] } } },
    { label: "extension control char", params: { message: { ...v1Message, extensions: ["\u0000https://example.org/ext"] } } },
    { label: "extension bad escape", params: { message: { ...v1Message, extensions: ["https://example.org/%zz"] } } },
    { label: "reference id", params: { message: { ...v1Message, referenceTaskIds: ["../r1"] } } },
    { label: "task id", params: { message: { ...v1Message, taskId: "" } } }
  ])("keeps malformed spec field $label as -32602 before upstream work", async ({ params }) => {
    const f = await serve();
    await fault(await f.rpc("SendMessage", params), 200, -32602);
    expect(f.seen).toEqual([]);
  });

  it("§3.4.2/§3.3.2 a message taskId is TaskNotFound when unknown and UnsupportedOperation when it names this entry's task", async () => {
    const f = await serve();
    await fault(await f.rpc("SendMessage", { message: { ...v1Message, taskId: "r1" } }), 200, -32004);
    f.state.readId = "other";
    await fault(await f.rpc("SendMessage", { message: { ...v1Message, taskId: "r1" } }), 200, -32001);
    f.state.readId = "r1"; f.state.entryId = "other";
    await fault(await f.rpc("message/send", { message: { ...message, taskId: "r1" } }), 200, -32001);
    // Nothing is started or answered: Studio is asked once, at no checkpoint, whether this message has answered the task before.
    expect(f.seen.filter((request) => request.method === "POST")).toMatchObject([{ path: "/studio/v1/runs/r1/resume", body: { checkpointId: "a2a:message" } }]);
  });

  it("§3.1.3/§3.2.4 GetTask historyLength follows the SendMessage rule", async () => {
    const f = await serve();
    for (const historyLength of [0, 3, null]) expect(await result(await f.rpc("GetTask", { id: "r1", historyLength }))).not.toHaveProperty("history");
    for (const historyLength of [2 ** 53, -1, 1.5, "2"]) await fault(await f.rpc("GetTask", { id: "r1", historyLength }), 200, -32602);
  });
});

// A2A 1.0 §5.7: implementations SHOULD ignore unrecognized fields, so v1 params keep only the fields the spec defines.
describe("A2A 1.0 §5.7 forward-compatible v1 params", () => {
  it("v1 SendMessage ignores an unknown top-level params field and starts exactly one run", async () => {
    const f = await serve();
    const value = await result(await f.rpc("SendMessage", { ...v1Send, configuration: { returnImmediately: true },
      futureField: { nested: true }, futureList: [1, 2] }));
    expect(value.task).toMatchObject({ id: "r1", status: { state: "TASK_STATE_WORKING" } });
    oneExecution(f);
    // Only known fields reach Studio: no unknown key is forwarded into the run input or its metadata.
    expect(JSON.stringify(f.seen.map((request) => request.body))).not.toContain("future");
    const g = await serve(); g.state.holdJoin = true;
    const stream = await sse(await sendStream(g, "SendStreamingMessage", { ...v1Send, futureField: 1 }));
    expect((await stream.next()).result.task).toMatchObject({ id: "r1", status: { state: "TASK_STATE_WORKING" } });
    oneExecution(g);
    expect(JSON.stringify(g.seen.map((request) => request.body))).not.toContain("future");
    await stream.cancel();
    // Known fields keep their checks when an unknown field rides along.
    const h = await serve();
    for (const params of [{ ...v1Send, tenant: 1, futureField: 1 }, { ...v1Send, metadata: [], futureField: 1 },
      { message: { ...v1Message, role: "ROLE_AGENT" }, futureField: 1 }, { ...v1Send, configuration: null, futureField: 1 }]) {
      await fault(await h.rpc("SendMessage", params), 200, -32602);
    }
    expect(h.seen).toEqual([]);
  });

  it("v1 GetTask and CancelTask ignore unknown params fields but still refuse a malformed id, tenant, historyLength or metadata", async () => {
    const f = await serve();
    expect(await result(await f.rpc("GetTask", { id: "r1", tenant: "acme", historyLength: 0, futureField: { nested: true } })))
      .toMatchObject({ id: "r1" });
    expect(await result(await f.rpc("CancelTask", { id: "r1", tenant: "acme", metadata: {}, futureField: [1] })))
      .toMatchObject({ id: "r1", status: { state: "TASK_STATE_CANCELED" } });
    expect(f.seen.map((request) => request.path)).toEqual(["/studio/v1/runs/r1", "/studio/v1/runs/r1", "/studio/v1/runs/r1/cancel"]);
    expect(JSON.stringify(f.seen.map((request) => request.body))).not.toContain("future");
    const g = await serve();
    for (const method of ["GetTask", "CancelTask"]) {
      for (const params of [{ futureField: 1 }, { id: "", futureField: 1 }, { id: "../r1", futureField: 1 }, { id: 1, futureField: 1 },
        { id: "r1", tenant: 1, futureField: 1 }]) await fault(await g.rpc(method, params), 200, -32602);
    }
    for (const historyLength of [-1, 1.5, "2"]) {
      await fault(await g.rpc("GetTask", { id: "r1", historyLength, futureField: 1 }), 200, -32602);
    }
    for (const metadata of [[], "x", null]) await fault(await g.rpc("CancelTask", { id: "r1", metadata, futureField: 1 }), 200, -32602);
    expect(g.seen).toEqual([]);
  });

  it("0.3 methods still refuse unknown params fields", async () => {
    const f = await serve();
    for (const [method, params] of [["message/send", { ...send, futureField: 1 }], ["tasks/get", { id: "r1", futureField: 1 }],
      ["tasks/cancel", { id: "r1", futureField: 1 }], ["agent/getAuthenticatedExtendedCard", { futureField: 1 }]] as const) {
      await fault(await f.post({ jsonrpc: "2.0", id: 1, method, params }, { "a2a-version": "0.3" }), 200, -32602);
    }
    for (const [method, params] of [["message/stream", { ...send, futureField: 1 }], ["tasks/resubscribe", { id: "r1", futureField: 1 }]]) {
      await fault(await sendStream(f, method as string, params), 200, -32602);
    }
    expect(f.seen).toEqual([]);
  });

  it("v1 SubscribeToTask ignores unknown params fields but still refuses a malformed id or tenant", async () => {
    const f = await serve();
    const stream = await sse(await sendStream(f, "SubscribeToTask", { id: "r1", futureField: { nested: true } }));
    expect((await stream.next()).result.task).toMatchObject({ id: "r1" });
    await stream.cancel();
    const g = await serve();
    for (const params of [{ futureField: 1 }, { id: "", futureField: 1 }, { id: "../r1", futureField: 1 },
      { id: "r1", tenant: 1, futureField: 1 }]) await fault(await sendStream(g, "SubscribeToTask", params), 200, -32602);
    expect(g.seen).toEqual([]);
  });

  it("v1 sends refuse a top-level contextId or taskId, naming the field that belongs inside message", async () => {
    const f = await serve();
    const calls = [(params: unknown) => f.rpc("SendMessage", params),
      (params: unknown) => sendStream(f, "SendStreamingMessage", params)];
    for (const field of ["contextId", "taskId"]) {
      for (const call of calls) {
        const response = await call({ ...v1Send, [field]: "r1", futureField: 1 });
        expect(await response.clone().json()).toMatchObject({ error: { code: -32602,
          message: `Invalid or unsupported parameters: params.${field} belongs inside message` } });
        await fault(response, 200, -32602);
      }
    }
    expect(f.seen).toEqual([]);
  });
});

// A2A 1.0 §9.5: JSON-RPC error details are error.data, an array of objects that each carry "@type"; an A2A-specific error
// (-32001..-32009) carries google.rpc.ErrorInfo with its reason and the a2a-protocol.org domain. The 0.3 methods keep no data.
describe("A2A 1.0 §9.5 JSON-RPC error details", () => {
  it("v1 TaskNotFound and TaskNotCancelable carry ErrorInfo in error.data, and legacy tasks/get not-found keeps no data", async () => {
    const f = await serve();
    const missingTask = await f.rpc("GetTask", { id: "missing" });
    expect(missingTask.status).toBe(200);
    expect(await missingTask.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32001, message: "Entry or task not found", data: errorInfo("TASK_NOT_FOUND") } });
    const legacyMissing = await f.rpc("tasks/get", { id: "missing" });
    expect(legacyMissing.status).toBe(200);
    expect(await legacyMissing.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32001, message: "Entry or task not found" } });
    f.state.outcome = "succeeded"; f.state.output = PRIVATE;
    const notCancelable = await f.rpc("CancelTask", { id: "r1" });
    expect(notCancelable.status).toBe(200);
    const body = await notCancelable.json();
    expect(body).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32002, message: "Task is not cancelable", data: errorInfo("TASK_NOT_CANCELABLE") } });
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
  });

  it("a v1 method refused for its A2A-Version carries VersionNotSupported ErrorInfo; a 0.3 method keeps no data", async () => {
    const f = await serve();
    const v1 = await f.post({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "r1" } }, { "a2a-version": "99.0" });
    expect(v1.status).toBe(200);
    expect(await v1.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32009, message: "A2A version is not supported", data: errorInfo("VERSION_NOT_SUPPORTED") } });
    const legacy = await f.post({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "r1" } }, { "a2a-version": "99.0" });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32009, message: "A2A version is not supported" } });
    expect(f.seen).toEqual([]);
  });
});

// The JSON-RPC binding answers an A2A or JSON-RPC protocol error with HTTP 200 and the error in the body, as the official
// a2a-python server does: its client raises on a non-2xx status before it reads the body, so a 404 would lose TaskNotFound.
// Host and transport refusals keep their HTTP status, and the HTTP+JSON binding keeps its own status per error (§11.6).
describe("JSON-RPC A2A errors are HTTP 200", () => {
  const badPart = { message: { ...v1Message, parts: [{ text: "Ada", metadata: [] }] } };

  it("v1 GetTask not-found over JSON-RPC is HTTP 200 with -32001 and ErrorInfo", async () => {
    const f = await serve();
    const response = await f.rpc("GetTask", { id: "missing" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1,
      error: { code: -32001, message: "Entry or task not found", data: errorInfo("TASK_NOT_FOUND") } });
  });

  it("legacy tasks/get not-found is HTTP 200", async () => {
    const f = await serve();
    const response = await f.rpc("tasks/get", { id: "missing" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Entry or task not found" } });
  });

  it("invalid params -32602 is HTTP 200 on JSON-RPC but 400 INVALID_ARGUMENT on HTTP+JSON", async () => {
    const f = await serve();
    await fault(await f.rpc("SendMessage", badPart), 200, -32602);
    const rest = await fetch(`${f.url}/v1/message:send`, { method: "POST", headers, body: JSON.stringify(badPart) });
    expect(rest.status).toBe(400);
    expect((await rest.json()).error).toMatchObject({ code: 400, status: "INVALID_ARGUMENT" });
  });

  it("upstream failure -32603 is HTTP 200 on JSON-RPC and 500 on HTTP+JSON", async () => {
    const f = await serve(); f.state.upstreamError = true;
    const rpc = await f.rpc("GetTask", { id: "r1" });
    expect(rpc.status).toBe(200);
    const body = await rpc.json();
    expect(body).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Upstream operation failed" } });
    expect(JSON.stringify(body)).not.toContain(PRIVATE);
    const rest = await fetch(`${f.url}/v1/tasks/r1`, { headers });
    expect(rest.status).toBe(500);
    expect((await rest.json()).error).toMatchObject({ code: 500, status: "INTERNAL" });
  });

  it("auth-refused -32000 keeps 403, host refusals keep their status, and a protocol error beside them is HTTP 200", async () => {
    const denied = await serve({ "runs:read": () => ({ allow: false, status: 403, reason: PRIVATE }) });
    await fault(await denied.rpc("GetTask", { id: "r1" }), 403, -32000);
    const f = await serve();
    expect((await f.post({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "r1" } }, { authorization: "Bearer wrong" })).status).toBe(401);
    await fault(await f.post({}, { "content-type": "text/plain" }), 415, -32600);
    await fault(await f.post("x".repeat(200_001)), 413, -32600);
    await fault(await sendStream(f, "SendStreamingMessage", v1Send, 0, undefined, "application/json"), 406, -32600);
    f.state.draining = true;
    await fault(await f.rpc("SendMessage", v1Send), 503, -32000);
    f.state.draining = false;
    await fault(await f.post("{"), 200, -32700);
    await fault(await f.post({ jsonrpc: "2.0", method: "GetTask", params: { id: "r1" } }), 200, -32600);
  });
});
