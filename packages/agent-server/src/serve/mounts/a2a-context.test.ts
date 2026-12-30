// Row 28: A2A multi-turn context (A2A v1.0.1 §3.4.1, §3.4.3). Tests first; a2a.ts is unchanged until EE3's S2 lands.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";

const TOKEN = Buffer.alloc(32, 5).toString("base64url");
const PRIVATE = Buffer.alloc(32, 6).toString("base64url");
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const legacy = (contextId?: unknown) => ({ message: { kind: "message", role: "user", messageId: "m1",
  parts: [{ kind: "text", text: "Ada" }], ...(contextId === undefined ? {} : { contextId }) }, configuration: { blocking: false } });
const v1 = (contextId?: unknown) => ({ message: { role: "ROLE_USER", messageId: "v1", parts: [{ text: "Ada" }],
  ...(contextId === undefined ? {} : { contextId }) }, configuration: { returnImmediately: true } });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function serve(auth: ServeAuthHandlers = {}) {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  // t1 is this entry's existing conversation; t2 belongs to another entry; t3 is not bound to any entry.
  const threads: Record<string, string | null> = { t1: "greet", t2: "other", t3: null };
  let runThread: string | null = null;
  const thread = (id: string) => ({ id, entryId: threads[id], name: "", metadata: {}, status: "idle", runs: [], runCount: 0,
    lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z" });
  const state = { status: "running" };
  const run = () => ({ id: "r1", entryId: "greet", threadId: runThread, status: state.status, output: null, error: null });
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/";
      const method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null });
      const reply = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      const threadRun = /^\/studio\/v1\/threads\/([^/]+)\/runs$/.exec(path);
      const threadRead = /^\/studio\/v1\/threads\/([^/]+)$/.exec(path);
      if (path === "/studio/v1/entries/greet") {
        return reply(200, { id: "greet", label: "Greet", kind: "workflow", status: "ready", runnable: true,
          source: { module: "fixture.ts", export: "workflow" }, loadError: null, default: true, fingerprint: null });
      }
      if (path === "/studio/v1/threads" && method === "POST") {
        threads.t9 = (JSON.parse(text || "{}") as { entryId?: string }).entryId ?? null;
        return reply(201, thread("t9"));
      }
      if (threadRead && method === "GET" && threadRead[1]! in threads) return reply(200, thread(threadRead[1]!));
      if (threadRun && method === "POST" && threadRun[1]! in threads) { runThread = threadRun[1]!; return reply(202, run()); }
      if (path === "/studio/v1/runs" && method === "POST") { runThread = null; return reply(202, run()); }
      if (path === "/studio/v1/runs/r1/join") return; // The run does not end.
      if (path === "/studio/v1/runs/r1") return reply(200, run());
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const origins = {
    decide: () => ({ kind: "cross", origin: "https://allowed.example" }),
    corsHeaders: (origin: string) => ({ "access-control-allow-origin": origin }),
    preflight: (_req: unknown, res: { writeHead(status: number): void; end(): void }) => { res.writeHead(204); res.end(); }
  } as unknown as FrontServerOptions["origins"];
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, origins, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/a2a/greet`;
  const rpc = (method: string, params: unknown, extra: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", id: 3, method, params })
  });
  const posts = () => seen.filter((request) => request.method === "POST").map((request) => request.path);
  return { seen, rpc, posts, state };
}

async function refusal(response: Response, status: number, code: number) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ jsonrpc: "2.0", id: 3, error: { code } });
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
}

const taskOf = (method: string, value: Record<string, unknown>) => (method === "SendMessage" ? value.task : value) as
  { id: string; contextId: string };

describe("deployment A2A multi-turn context (row 28)", () => {
  it("answers a blocking send with the task as it is when a tool call in its run waits for a decision", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(async () => { vi.useRealTimers(); });
    const f = await serve();
    f.state.status = "waiting";
    const answer = f.rpc("message/send", { ...legacy(), configuration: { blocking: true } });
    while (!f.seen.some(({ path }) => path.endsWith("/join"))) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(50_000);
    expect((await (await answer).json()).result).toMatchObject({ id: "r1", status: { state: "input-required" } });
  });

  it.each([["SendMessage", v1], ["message/send", legacy]] as const)(
    "A2A v1.0.1 §3.4.1 %s without contextId runs on a new entry-bound thread and returns its id", async (method, params) => {
      const f = await serve();
      const response = await f.rpc(method, params());
      expect(response.status).toBe(200);
      const task = taskOf(method, (await response.json()).result);
      expect(task).toMatchObject({ id: "r1", contextId: "t9" });
      expect(f.posts()).toEqual(["/studio/v1/threads", "/studio/v1/threads/t9/runs"]);
      expect(f.seen.find((request) => request.path === "/studio/v1/threads")?.body).toEqual({ entryId: "greet" });
    });

  it.each([["SendMessage", v1], ["message/send", legacy]] as const)(
    "A2A v1.0.1 §3.4.3 %s with this entry's contextId runs turn 2 on that thread", async (method, params) => {
      const f = await serve();
      const response = await f.rpc(method, params("t1"));
      expect(response.status).toBe(200);
      expect(taskOf(method, (await response.json()).result)).toMatchObject({ id: "r1", contextId: "t1" });
      expect(f.posts()).toEqual(["/studio/v1/threads/t1/runs"]);
      expect(f.seen.map((request) => `${request.method} ${request.path}`)).toContain("GET /studio/v1/threads/t1");
    });

  it.each([["SendMessage", v1], ["message/send", legacy]] as const)(
    "A2A v1.0.1 §3.4.1 %s refuses an unknown, foreign-entry or unbound contextId without generating one", async (method, params) => {
      const f = await serve();
      for (const contextId of ["missing", "t2", "t3"]) await refusal(await f.rpc(method, params(contextId)), 200, -32001);
      expect(f.posts()).toEqual([]);
    });

  it.each([["SendMessage", v1], ["message/send", legacy]] as const)(
    "%s keeps a malformed contextId as -32602 before any upstream work", async (method, params) => {
      const f = await serve();
      for (const contextId of ["", 7, null, {}, "../t1"]) await refusal(await f.rpc(method, params(contextId)), 200, -32602);
      expect(f.seen).toEqual([]);
    });

  it.each([
    { key: "threads:create_run", contextId: "t1" },
    { key: "threads:create", contextId: undefined }
  ] as const)("authorizes $key separately and never falls back to a stateless run when it is denied", async ({ key, contextId }) => {
    const deny = vi.fn(() => ({ allow: false as const, status: 403 as const }));
    const f = await serve({ [key]: deny } as ServeAuthHandlers);
    await refusal(await f.rpc("SendMessage", v1(contextId)), 403, -32000);
    expect(deny).toHaveBeenCalled();
    expect(f.posts().filter((path) => path.endsWith("/runs"))).toEqual([]);
  });

  it("A2A v1.0.1 §3.4.3 a streaming send with contextId reports that context on its first frame", async () => {
    const f = await serve();
    const response = await f.rpc("SendStreamingMessage", { message: v1("t1").message }, { accept: "text/event-stream" });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    let text = "";
    while (!text.includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    await reader.cancel();
    const first = JSON.parse(text.split("\n\n")[0]!.replace(/^data: /, ""));
    expect(first.result.task ?? first.result).toMatchObject({ id: "r1", contextId: "t1" });
    expect(f.posts()).toEqual(["/studio/v1/threads/t1/runs"]);
  });

  it.each(["SendMessage", "message/send", "SendStreamingMessage", "message/stream"] as const)(
    "A2A v1.0.1 §3.4.1 %s answers a supplied context the caller may not read exactly like an unknown one", async (method) => {
      for (const status of [403, 404] as const) {
        const deny = vi.fn(() => ({ allow: false as const, status }));
        const f = await serve({ "threads:read": deny } as ServeAuthHandlers);
        const params = method === "SendMessage" || method === "SendStreamingMessage" ? v1("t1") : legacy("t1");
        const streaming = method.includes("tream");
        const body = streaming ? { message: params.message } : params;
        await refusal(await f.rpc(method, body, streaming ? { accept: "text/event-stream" } : {}), 200, -32001);
        expect(deny).toHaveBeenCalled();
        expect(f.posts()).toEqual([]);
      }
    });
});
