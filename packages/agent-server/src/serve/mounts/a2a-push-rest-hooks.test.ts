import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { a2aMount } from "./a2a.js";
import * as a2aModule from "./a2a.js";
import * as restBinding from "./a2a-rest.js";
import { PUSH_SIGNATURE_HEADER, pushJwks, verifyPushRequest } from "./a2a-push-signing.js";
import type { ServeMountContext } from "./types.js";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import type { ServeAuthHandlers } from "../auth/actions.js";

const delivery = vi.hoisted(() => ({
  posts: [] as Array<{ url: string; body: unknown; wireBody: string; headers: Headers }>,
  addresses: [{ address: "8.8.8.8", family: 4 }],
  pending: undefined as Promise<void> | undefined,
  status: 204,
  jobs: [] as Promise<unknown>[]
}));
vi.mock("./a2a-push-delivery.js", async (original) => {
  const actual = await original<typeof import("./a2a-push-delivery.js")>();
  const post: import("./a2a-push-delivery.js").PushPost = (url, init) => new Promise((resolve, reject) => {
    // Even the injected transport enforces the dispatcher's connection-time address guard.
    init.lookup(url.hostname, {}, (error) => {
      if (error) { reject(error); return; }
      delivery.posts.push({ url: url.href, body: JSON.parse(init.body), wireBody: init.body, headers: new Headers(init.headers) });
      const status = delivery.status;
      void (delivery.pending ?? Promise.resolve()).then(() => resolve({ status }), reject);
    });
  });
  return { ...actual, createPushDispatcher: (deps: Parameters<typeof actual.createPushDispatcher>[0]) => {
    const dispatcher = actual.createPushDispatcher({ ...deps, post,
      lookup: (_host, _options, callback) => callback(null, delivery.addresses) });
    return { ...dispatcher, notify: (...args: Parameters<typeof dispatcher.notify>) => {
      const job = dispatcher.notify(...args); delivery.jobs.push(job); return job;
    } };
  } };
});

const TOKEN = Buffer.alloc(32, 51).toString("base64url");
const PRIVATE = Buffer.alloc(32, 52).toString("base64url");
const PUSH_SECRET = "fixture-push-credential";
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  delivery.posts.length = 0;
  delivery.addresses = [{ address: "8.8.8.8", family: 4 }];
  delivery.pending = undefined;
  delivery.status = 204;
  delivery.jobs.length = 0;
  vi.restoreAllMocks();
});
const send = (configuration: Record<string, unknown> = {}) => ({
  message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "Ada" }] }, configuration
});
const config = { id: "hook-1", url: "https://receiver.example.test/push", token: PUSH_SECRET,
  authentication: { scheme: "Bearer", credentials: PUSH_SECRET } };

async function fixture(auth: ServeAuthHandlers = {}, authenticate?: FrontServerOptions["authenticate"]) {
  const state = { draining: false, runStatus: 200, snapshotRuns: undefined as unknown[] | undefined,
    run: { id: "r1", entryId: "greet", threadId: "t1",
    status: "running", output: "Hello, Ada" as unknown, updatedAt: "2026-11-16T10:00:00Z" } };
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const notices = new Set<ServerResponse>();
  let connections = 0, seq = 0;
  const notice = (event = "studio.changes", runs: unknown[] = [{ ...state.run }], removedRunIds: string[] = []) => {
    const body = { kind: event, epoch: "fixture", seq: ++seq, runs, threads: [], interrupts: [],
      removedRunIds, removedThreadIds: [], removedInterruptIds: [] };
    for (const res of notices) res.write(`event: ${event}\ndata: ${JSON.stringify(body)}\n\n`);
  };
  const upstream = createServer((req, res) => {
    void (async () => {
      let text = "";
      for await (const chunk of req) text += String(chunk);
      const path = req.url ?? "/", method = req.method ?? "GET";
      seen.push({ method, path, body: text ? JSON.parse(text) : null });
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body));
      };
      if (path === "/studio/v1/changes/stream") {
        connections++; notices.add(res);
        res.on("close", () => notices.delete(res));
        res.writeHead(200, { "content-type": "text/event-stream" });
        notice("studio.snapshot", state.snapshotRuns ?? [{ ...state.run }]);
        return;
      }
      if (path === "/studio/v1/entries/greet") return reply(200, { id: "greet", label: "Greet", status: "ready", runnable: true });
      if (path === "/studio/v1/threads" && method === "POST") return reply(201, { id: "t1", entryId: "greet" });
      if (path === "/studio/v1/threads/t1/runs" && method === "POST") return reply(202, state.run);
      if (path === "/studio/v1/runs/r1") return reply(state.runStatus, state.runStatus === 200 ? state.run
        : { error: { code: "not_found", message: PRIVATE } });
      if (path === "/studio/v1/runs/r1/join") return reply(200, state.run);
      reply(404, { error: { code: "not_found", message: PRIVATE } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    studioPage: false, auth, ...(authenticate ? { authenticate } : {}), draining: () => state.draining,
    origins: { decide: (req: { headers: { origin?: string } }) => req.headers.origin === "https://blocked.example"
      ? { kind: "refused", origin: req.headers.origin } : { kind: "same" } } as FrontServerOptions["origins"],
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } })
  });
  cleanups.push(() => front.close(100));
  const url = `http://127.0.0.1:${front.port}/a2a/greet`;
  const rpc = (method: string, params: unknown, extra: Record<string, string> = {}, entry = "greet") =>
    fetch(url.replace(/greet$/, entry), { method: "POST", headers: { ...headers, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
  const change = (status: string, second: number) => {
    state.run.status = status; state.run.updatedAt = `2026-11-16T10:00:0${second}Z`; notice();
  };
  return { state, seen, front, url, rpc, change, notice, notices, connections: () => connections,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE } };
}
async function result(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).not.toHaveProperty("error");
  expect(JSON.stringify(body)).not.toContain(PUSH_SECRET);
  return body.result;
}
async function waitFor(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 4000, interval: 10 });
}
const statusFrame = (state: string, second: number) => ({ statusUpdate: {
  taskId: "r1", contextId: "t1", status: { state, timestamp: `2026-11-16T10:00:0${second}Z` }
} });
const artifactFrame = { artifactUpdate: { taskId: "r1", contextId: "t1", artifact: {
  artifactId: "r1:output", parts: [{ text: "Hello, Ada" }] }, append: false, lastChunk: true } };

async function configured(f: Awaited<ReturnType<typeof fixture>>) {
  await result(await f.rpc("CreateTaskPushNotificationConfig", { taskId: "r1", ...config }));
  await waitFor(() => f.notices.size === 1);
}

describe("A2A signed push mount hook", () => {
  it.each(["GET", "HEAD"])("publishes only the public push JWKS with unauthenticated %s and no project access", async (method) => {
    const f = await fixture({ "*": () => ({ allow: false, status: 403 }) });
    const origin = new URL(f.url).origin, pathname = "/.well-known/jwks.json";
    const request = { method, pathname, studioPage: false };
    expect(a2aMount.matches(request)).toBe(true);
    expect(a2aMount.access(request)).toBe("public");
    const response = await fetch(`${origin}${pathname}`, { method });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (method === "HEAD") expect(await response.text()).toBe("");
    else {
      const jwks = await response.json();
      expect(jwks).toEqual(pushJwks()); expect(jwks.keys).toHaveLength(1);
      expect(jwks.keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig" });
      expect(jwks.keys[0]).not.toHaveProperty("d");
      expect(JSON.stringify(jwks)).not.toContain(PRIVATE); expect(JSON.stringify(jwks)).not.toContain(PUSH_SECRET);
    }
    expect(f.seen).toEqual([]);
    // The new public exception does not open the A2A card or accept another JWKS verb/path.
    expect((await fetch(`${f.url}/.well-known/agent-card.json`)).status).toBe(401);
    expect(a2aMount.matches({ ...request, method: "POST" })).toBe(false);
    expect(a2aMount.access({ ...request, method: "POST" })).toBe("token");
    expect(a2aMount.matches({ ...request, pathname: `${pathname}/extra` })).toBe(false);
  });

  it("signs each mounted push's exact wire body with the published JWKS while preserving receiver credentials", async () => {
    const f = await fixture(); await configured(f);
    const response = await fetch(`${new URL(f.url).origin}/.well-known/jwks.json`);
    expect(response.status).toBe(200);
    const jwks = await response.json();
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length === 2);
    for (const post of delivery.posts) {
      const signature = post.headers.get(PUSH_SIGNATURE_HEADER);
      expect(signature).toBeTypeOf("string");
      expect(verifyPushRequest(signature!, post.wireBody, jwks, Date.now())).toEqual({ ok: true });
      expect(verifyPushRequest(signature!, `${post.wireBody} `, jwks, Date.now()).ok).toBe(false);
      expect(post.headers.get("authorization")).toBe(`Bearer ${PUSH_SECRET}`);
      expect(post.headers.get("x-a2a-notification-token")).toBe(PUSH_SECRET);
    }
    expect(delivery.posts.map((post) => post.body)).toEqual([artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)]);
  });
});

describe("A2A independent push delivery hook", () => {
  it("delivers background status/artifact/final frames in v1 order without any SSE subscriber", async () => {
    const f = await fixture();
    await configured(f);
    f.change("waiting", 1);
    await waitFor(() => delivery.posts.length === 1);
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length === 3);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)
    ]);
    for (const post of delivery.posts) {
      expect(post.url).toBe(config.url);
      expect(post.headers.get("content-type")).toBe("application/a2a+json");
      expect(post.headers.get("authorization")).toBe(`Bearer ${PUSH_SECRET}`);
      expect(post.headers.get("x-a2a-notification-token")).toBe(PUSH_SECRET);
      expect(JSON.stringify(post.body)).not.toContain(PUSH_SECRET);
      expect(JSON.stringify(post.body)).not.toContain(PRIVATE);
    }
    await waitFor(() => f.notices.size === 0);
    const card = await (await fetch(`${f.url}/.well-known/agent-card.json`, { headers })).json();
    expect(card.capabilities.pushNotifications).toBe(true);
  });

  it("captures send-time configs before reconciling an immediately completed run", async () => {
    const f = await fixture(); f.state.run.status = "succeeded";
    const sent = await result(await f.rpc("SendMessage", send({ pushNotificationConfig: config })));
    expect(sent.task.id).toBe("r1");
    await waitFor(() => delivery.posts.length === 2);
    expect(delivery.posts.map((post) => post.body)).toEqual([artifactFrame, statusFrame("TASK_STATE_COMPLETED", 0)]);
    expect(f.seen.filter((item) => item.method === "POST").every((item) => !JSON.stringify(item.body).includes(PUSH_SECRET))).toBe(true);
    const listed = await result(await f.rpc("ListTaskPushNotificationConfigs", { taskId: "r1" }));
    expect(listed.configs).toEqual([{ taskId: "r1", id: config.id, url: config.url }]);
  });

  it("observes send-stream configuration without depending on that subscriber staying connected", async () => {
    const f = await fixture();
    const response = await f.rpc("SendStreamingMessage", send({ pushNotificationConfig: config }), { accept: "text/event-stream" });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader(); await reader.read(); await reader.cancel();
    await waitFor(() => f.notices.size === 1);
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length === 2);
    expect(delivery.posts.map((post) => post.body)).toEqual([artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)]);
  });

  it("deduplicates independent observers across config calls and A2A subscribers", async () => {
    const f = await fixture(); await configured(f);
    await result(await f.rpc("CreateTaskPushNotificationConfig", { taskId: "r1", ...config }));
    const readers = await Promise.all([1, 2].map(async () => {
      const response = await f.rpc("SubscribeToTask", { id: "r1" }, { accept: "text/event-stream" });
      const reader = response.body!.getReader(); await reader.read(); return reader;
    }));
    f.change("succeeded", 2);
    await Promise.all(readers.map((reader) => reader.cancel()));
    await waitFor(() => delivery.posts.length === 2);
    expect(f.connections()).toBe(1);
    expect(delivery.posts.map((post) => post.body)).toEqual([artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)]);
  });

  it.each(["unconfigured", "foreign", "denied", "refused-dns", "changed-context"])(
    "never delivers a %s task notice", async (mode) => {
      let allowed = true;
      const f = await fixture({ "runs:read": () => allowed ? { allow: true } : { allow: false, status: 403 } });
      if (mode !== "unconfigured") await configured(f);
      if (mode === "foreign") f.state.run.entryId = "other";
      if (mode === "denied") allowed = false;
      if (mode === "refused-dns") delivery.addresses = [{ address: "127.0.0.1", family: 4 }];
      if (mode === "changed-context") f.state.run.threadId = "other";
      f.change("succeeded", 2);
      if (mode !== "unconfigured") await waitFor(() => f.notices.size === 0);
      expect(delivery.posts).toEqual([]);
    });

  it("isolates configs by full authenticated principal and entry", async () => {
    const f = await fixture({}, ({ headers: requestHeaders }) => ({ kind: "user", id: "same-user",
      attributes: { tenant: requestHeaders["x-tenant"] ?? "one" } }));
    await configured(f);
    expect(await result(await f.rpc("ListTaskPushNotificationConfigs", { taskId: "r1" }, { "x-tenant": "two" })))
      .toEqual({ configs: [], nextPageToken: "" });
    f.state.run.entryId = "other";
    expect(await result(await f.rpc("ListTaskPushNotificationConfigs", { taskId: "r1" }, {}, "other")))
      .toEqual({ configs: [], nextPageToken: "" });
    f.change("succeeded", 2);
    await waitFor(() => f.notices.size === 0);
    expect(delivery.posts).toEqual([]);
  });

  it("retains configs through ordered final delivery and stops observers on explicit deletion/shutdown", async () => {
    const f = await fixture(); await configured(f);
    let release!: () => void;
    delivery.pending = new Promise<void>((resolve) => { release = resolve; });
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length === 1);
    expect(await result(await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id })))
      .toEqual({ taskId: "r1", id: config.id, url: config.url });
    release(); delivery.pending = undefined;
    await waitFor(() => delivery.posts.length === 2);
    await waitFor(() => f.notices.size === 0);
    const g = await fixture(); await configured(g);
    await result(await g.rpc("DeleteTaskPushNotificationConfig", { taskId: "r1", id: config.id }));
    await waitFor(() => g.notices.size === 0);
    await configured(g);
    await g.front.close(100);
    await waitFor(() => g.notices.size === 0);
  });

  it.each([204, 503])("discards queued artifacts and retries after runs:read revocation (HTTP %s)", async (status) => {
    let allowed = true;
    const f = await fixture({ "runs:read": () => allowed ? { allow: true } : { allow: false, status: 403 } });
    await configured(f);
    let release!: () => void;
    delivery.pending = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(async () => { release(); await Promise.allSettled(delivery.jobs); });
    delivery.status = status;
    f.change("waiting", 1);
    await waitFor(() => delivery.posts.length === 1);
    f.change("succeeded", 2);
    await waitFor(() => delivery.jobs.length === 3);
    allowed = false;
    release(); delivery.pending = undefined;
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([statusFrame("TASK_STATE_INPUT_REQUIRED", 1)]);
  }, 15_000);

  it.each(["entry", "context", "shutdown"])("discards queued delivery after %s changes", async (mode) => {
    const f = await fixture(); await configured(f);
    let release!: () => void;
    delivery.pending = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(async () => { release(); await Promise.allSettled(delivery.jobs); });
    f.change("waiting", 1);
    await waitFor(() => delivery.posts.length === 1);
    f.change("succeeded", 2);
    await waitFor(() => delivery.jobs.length === 3);
    if (mode === "entry") f.state.run.entryId = "other";
    if (mode === "context") f.state.run.threadId = "other";
    if (mode === "shutdown") await f.front.close(100);
    release(); delivery.pending = undefined;
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([statusFrame("TASK_STATE_INPUT_REQUIRED", 1)]);
  });

  it.each(["SendMessage", "SendStreamingMessage"])("refuses send-time tenant registration before %s starts work", async (method) => {
    const f = await fixture();
    const response = await f.rpc(method, { ...send({ pushNotificationConfig: config }), tenant: "acme" },
      { accept: "text/event-stream" });
    expect(response.status).toBe(200);
    expect((await response.json()).error.code).toBe(-32602);
    expect(f.seen).toEqual([]);
    expect(delivery.posts).toEqual([]);
  });

  it.each(["completed", "removed"])("releases %s watcher snapshots before pending delivery settles and removes empty scopes", async (mode) => {
    const stats = (a2aModule as unknown as {
      a2aPushScopeStats?: (lifetime: object) => { scopes: number; watchers: number }
    }).a2aPushScopeStats;
    expect(stats).toBeTypeOf("function");
    const f = await fixture(); await configured(f);
    expect(stats!(f.front.server)).toEqual({ scopes: 1, watchers: 1 });
    let release!: () => void;
    delivery.pending = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(async () => { release(); await Promise.allSettled(delivery.jobs); });
    f.change(mode === "completed" ? "succeeded" : "waiting", 2);
    await waitFor(() => delivery.posts.length === 1);
    if (mode === "removed") f.notice("studio.changes", [], ["r1"]);
    await waitFor(() => f.notices.size === 0);
    expect(stats!(f.front.server)).toEqual({ scopes: 1, watchers: 0 });
    await result(await f.rpc("DeleteTaskPushNotificationConfig", { taskId: "r1", id: config.id }));
    expect(stats!(f.front.server)).toEqual({ scopes: 0, watchers: 0 });
    release(); delivery.pending = undefined;
    await Promise.all(delivery.jobs);
    expect(delivery.posts).toHaveLength(1);
  });

  it("removes watchers absent from a complete reconnect snapshot and closes the idle source", async () => {
    const f = await fixture(); await configured(f);
    expect(a2aModule.a2aPushScopeStats(f.front.server)).toEqual({ scopes: 1, watchers: 1 });
    // A delta is partial: an unrelated/empty update must not remove this watcher.
    f.notice("studio.changes", []);
    f.change("waiting", 1);
    await waitFor(() => delivery.posts.length === 1);
    // Absence from a snapshot is confirmed by a fresh authorized read: here the task is really gone.
    f.state.snapshotRuns = []; f.state.runStatus = 404;
    for (const response of f.notices) response.end();
    await waitFor(() => f.connections() === 2);
    await waitFor(() => f.notices.size === 0);
    expect(a2aModule.a2aPushScopeStats(f.front.server)).toEqual({ scopes: 1, watchers: 0 });
    const before = f.seen.filter((request) => request.path === "/studio/v1/runs/r1").length;
    f.change("succeeded", 2);
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs/r1")).toHaveLength(before);
    expect(delivery.posts).toHaveLength(1);
    // While the task reads as missing, config access is masked like any other task access.
    expect((await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id })).status).toBe(200);
    // Once readable again, the retained config is still there and reading it does not restart a watcher.
    f.state.runStatus = 200;
    expect(await result(await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id })))
      .toEqual({ taskId: "r1", id: config.id, url: config.url });
    expect(a2aModule.a2aPushScopeStats(f.front.server)).toEqual({ scopes: 1, watchers: 0 });
  });

  it("ignores change notices older than a reconciled fresh read (no backward or duplicate frames)", async () => {
    const f = await fixture(); await configured(f);
    // The reconnect snapshot predates the task; the fresh read is already ahead (waiting at :01).
    f.state.snapshotRuns = [];
    f.state.run.status = "waiting"; f.state.run.updatedAt = "2026-11-16T10:00:01Z";
    for (const response of f.notices) response.end();
    await waitFor(() => f.connections() === 2);
    await waitFor(() => delivery.posts.length === 1);
    // A delta queued before that read arrives afterwards with an older stamp.
    f.notice("studio.changes", [{ ...f.state.run, status: "running", updatedAt: "2026-11-16T10:00:00Z" }]);
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)
    ]);
  });

  it("orders stale notices by full RFC 3339 precision, not milliseconds", async () => {
    const f = await fixture(); await configured(f);
    f.state.snapshotRuns = [];
    f.state.run.status = "waiting"; f.state.run.updatedAt = "2026-11-16T10:00:01.123456789Z";
    for (const response of f.notices) response.end();
    await waitFor(() => f.connections() === 2);
    await waitFor(() => delivery.posts.length === 1);
    // Older by one nanosecond: Date.parse would see the same millisecond.
    f.notice("studio.changes", [{ ...f.state.run, status: "running", updatedAt: "2026-11-16T10:00:01.123456788Z" }]);
    f.change("succeeded", 2);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    const states = delivery.posts.map((post) => {
      const body = post.body as { statusUpdate?: { status: { state: string } }; artifactUpdate?: unknown };
      return body.statusUpdate?.status.state ?? (body.artifactUpdate ? "artifact" : "other");
    });
    expect(states).toEqual(["TASK_STATE_INPUT_REQUIRED", "artifact", "TASK_STATE_COMPLETED"]);
  });

  // A run store authenticates a run's checkpoint list (an encrypted store seals it with the run) but keeps `updatedAt` in
  // clear. These runs carry checkpoints shaped like core's, and the notices are shaped like the change stream's runs.
  const checkpoint = (id: string, superstep: number, phase: "after_superstep" | "waiting" | "finished") => ({
    id, phase, superstep, createdAt: `2026-11-16T09:59:5${superstep}Z`, completedNodeIds: ["greet"], scheduledNodeIds: [],
    matchedEdgeIds: [], nextNodeIds: phase === "finished" ? [] : ["greet"], state: {}
  });
  const cp1 = checkpoint("cp-1", 0, "waiting"), cp2 = checkpoint("cp-2", 1, "waiting"), cp3 = checkpoint("cp-3", 2, "finished");
  const changeRun = (status: string, lastCheckpointId: string | null, updatedAt: string) => ({
    id: "r1", threadId: "t1", entryId: "greet", status, toolCallWaiting: false, attempt: 1, lastCheckpointId, updatedAt
  });
  const states = () => delivery.posts.map((post) => {
    const body = post.body as { statusUpdate?: { status: { state: string } }; artifactUpdate?: unknown };
    return body.statusUpdate?.status.state ?? (body.artifactUpdate ? "artifact" : "other");
  });
  // Moves the fixture run (what an authorized read answers) and sends the change notice for it.
  const advance = (f: Awaited<ReturnType<typeof fixture>>, status: string, second: number, checkpoints: object[]) => {
    const lastCheckpointId = (checkpoints.at(-1) as { id: string } | undefined)?.id ?? null;
    Object.assign(f.state.run, { status, updatedAt: `2026-11-16T10:00:0${second}Z`, checkpoints, lastCheckpointId });
    f.notice("studio.changes", [changeRun(status, lastCheckpointId, `2026-11-16T10:00:0${second}Z`)]);
  };

  it("delivers a notice at a later authenticated checkpoint even when its clear updatedAt is older", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 5, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    // The clear stamp says :03 (before :05); the sealed checkpoint list says the run moved on to cp-3.
    advance(f, "succeeded", 3, [cp1, cp2, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 5), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 3)
    ]);
  });

  it("drops a notice at an earlier authenticated checkpoint even when its clear updatedAt is newer", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1, cp2]);
    await waitFor(() => delivery.posts.length === 1);
    // A replayed notice from before cp-2 with a newer clear stamp: it must not rewind the delivered state.
    f.notice("studio.changes", [changeRun("running", "cp-1", "2026-11-16T10:00:04Z")]);
    advance(f, "succeeded", 5, [cp1, cp2, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 5)
    ]);
  });

  it("drops a notice naming a checkpoint the authorized read does not hold, whatever its clear updatedAt", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    f.notice("studio.changes", [changeRun("running", "cp-unknown", "2026-11-16T10:00:04Z")]);
    advance(f, "succeeded", 5, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 5)
    ]);
  });

  it("on the same checkpoint delivers only the status the authorized read shows, not a newer clear stamp", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    // Same checkpoint, newer clear stamp, but the read still says waiting: not delivered.
    f.notice("studio.changes", [changeRun("running", "cp-1", "2026-11-16T10:00:04Z")]);
    advance(f, "succeeded", 5, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 5)
    ]);
  });

  it("stops the watcher when the authorized read no longer holds the delivered checkpoint", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1, cp2]);
    await waitFor(() => delivery.posts.length === 1);
    // The record now holds another checkpoint history (an older or swapped record): nothing more is delivered.
    advance(f, "succeeded", 5, [cp1, cp3]);
    await waitFor(() => a2aModule.a2aPushScopeStats(f.front.server).watchers === 0);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([statusFrame("TASK_STATE_INPUT_REQUIRED", 1)]);
  });

  it("delivers a continue on the same checkpoint when the authorized read shows its status", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    advance(f, "running", 2, [cp1]);
    await waitFor(() => delivery.posts.length === 2);
    // The same change seen again: delivered once.
    f.notice("studio.changes", [changeRun("running", "cp-1", "2026-11-16T10:00:02Z")]);
    advance(f, "succeeded", 3, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 4);
    await Promise.all(delivery.jobs);
    expect(states()).toEqual(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_WORKING", "artifact", "TASK_STATE_COMPLETED"]);
  });

  it("drops a stale notice with the earlier status at the same checkpoint after a continue", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    advance(f, "running", 2, [cp1]);
    await waitFor(() => delivery.posts.length === 2);
    // The waiting notice again, same checkpoint, newer clear stamp: the read says running, so it is not delivered.
    f.notice("studio.changes", [changeRun("waiting", "cp-1", "2026-11-16T10:00:04Z")]);
    advance(f, "succeeded", 5, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 4);
    await Promise.all(delivery.jobs);
    expect(states()).toEqual(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_WORKING", "artifact", "TASK_STATE_COMPLETED"]);
  });

  it("delivers a repeat notice at the same checkpoint and status once", async () => {
    const f = await fixture(); await configured(f);
    advance(f, "waiting", 1, [cp1]);
    await waitFor(() => delivery.posts.length === 1);
    f.notice("studio.changes", [changeRun("waiting", "cp-1", "2026-11-16T10:00:02Z")]);
    f.notice("studio.changes", [changeRun("waiting", "cp-1", "2026-11-16T10:00:03Z")]);
    advance(f, "succeeded", 5, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 5)
    ]);
  });

  it("still delivers a send-time config's first notice for a run that finished at its last checkpoint", async () => {
    const f = await fixture();
    Object.assign(f.state.run, { status: "succeeded", checkpoints: [cp1, cp3], lastCheckpointId: "cp-3" });
    const sent = await result(await f.rpc("SendMessage", send({ pushNotificationConfig: config })));
    expect(sent.task.id).toBe("r1");
    await waitFor(() => delivery.posts.length === 2);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([artifactFrame, statusFrame("TASK_STATE_COMPLETED", 0)]);
  });

  it("ignores a notice from before a reconciled read's checkpoint", async () => {
    const f = await fixture(); await configured(f);
    // The reconnect snapshot predates the task; the fresh read is already waiting at cp-1.
    f.state.snapshotRuns = [];
    Object.assign(f.state.run, { status: "waiting", updatedAt: "2026-11-16T10:00:01Z", checkpoints: [cp1], lastCheckpointId: "cp-1" });
    for (const response of f.notices) response.end();
    await waitFor(() => f.connections() === 2);
    await waitFor(() => delivery.posts.length === 1);
    // A delta queued before that read arrives afterwards: before the first checkpoint.
    f.notice("studio.changes", [changeRun("running", null, "2026-11-16T10:00:00Z")]);
    advance(f, "succeeded", 2, [cp1, cp3]);
    await waitFor(() => delivery.posts.length >= 3);
    await Promise.all(delivery.jobs);
    expect(delivery.posts.map((post) => post.body)).toEqual([
      statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)
    ]);
  });

  it.each(["still running", "completed during the gap"])(
    "keeps a watcher that a stale reconnect snapshot omits while a fresh authorized read finds the task (%s)", async (mode) => {
      const f = await fixture(); await configured(f);
      f.change("waiting", 1);
      await waitFor(() => delivery.posts.length === 1);
      // A snapshot captured before this watcher registered omits the task, but the task still exists upstream.
      f.state.snapshotRuns = [];
      if (mode === "completed during the gap") { f.state.run.status = "succeeded"; f.state.run.updatedAt = "2026-11-16T10:00:02Z"; }
      const reads = f.seen.filter((request) => request.path === "/studio/v1/runs/r1").length;
      for (const response of f.notices) response.end();
      await waitFor(() => f.connections() === 2);
      await waitFor(() => f.seen.filter((request) => request.path === "/studio/v1/runs/r1").length > reads);
      if (mode === "still running") {
        await waitFor(() => a2aModule.a2aPushScopeStats(f.front.server).watchers === 1);
        f.change("succeeded", 2);
      }
      await waitFor(() => delivery.posts.length === 3);
      expect(delivery.posts.map((post) => post.body)).toEqual([
        statusFrame("TASK_STATE_INPUT_REQUIRED", 1), artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)
      ]);
      await waitFor(() => a2aModule.a2aPushScopeStats(f.front.server).watchers === 0);
    });

  it("refuses unsafe send-time addresses and preserves bearer/Origin/draining admission", async () => {
    const f = await fixture();
    for (const url of ["http://receiver.example.test/push", "https://127.0.0.1/push"]) {
      const response = await f.rpc("SendMessage", send({ pushNotificationConfig: { url } }));
      expect(response.status).toBe(200);
      expect((await response.json()).error.code).toBe(-32602);
    }
    expect((await f.rpc("SendMessage", send({ pushNotificationConfig: config }), { authorization: "" })).status).toBe(401);
    expect((await f.rpc("SendMessage", send({ pushNotificationConfig: config }), { origin: "https://blocked.example" })).status).toBe(403);
    f.state.draining = true;
    expect((await f.rpc("SendMessage", send({ pushNotificationConfig: config }))).status).toBe(503);
    expect(f.seen).toEqual([]);
    expect(delivery.posts).toEqual([]);
  });
});

async function frames(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  cleanups.push(async () => { await reader.cancel().catch(() => {}); });
  let buffer = "";
  const next = async (): Promise<ReturnType<typeof JSON.parse> | undefined> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const wire = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        expect(wire).toMatch(/^data: [^\n]+$/);
        expect(wire).not.toContain(PRIVATE);
        return JSON.parse(wire.slice(6));
      }
      const chunk = await reader.read();
      if (chunk.done) { expect(buffer).toBe(""); return undefined; }
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return { next, cancel: () => reader.cancel() };
}
const streamHeaders = { ...headers, accept: "text/event-stream" };
const restStream = (f: Awaited<ReturnType<typeof fixture>>, subscribe = false, body?: unknown, extra: Record<string, string> = {}) =>
  fetch(`${f.url}/v1/${subscribe ? "tasks/r1:subscribe" : "message:stream"}`, { method: "POST",
    headers: { ...streamHeaders, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
async function restError(response: Response, status: number, name: string, reason?: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toMatchObject({ error: { code: status, status: name } });
  expect(body).not.toHaveProperty("jsonrpc");
  expect(JSON.stringify(body)).not.toContain(PRIVATE);
  if (reason) expect(body.error.details[0].reason).toBe(reason);
}

describe("A2A REST push-config mount hook", () => {
  it("shares POST/GET/paginated-list/DELETE configs with JSON-RPC and deletes with an empty 204", async () => {
    const f = await fixture(), path = `${f.url}/v1/tasks/r1/pushNotificationConfigs`;
    const expected = { taskId: "r1", id: config.id, url: config.url };
    const created = await fetch(path, { method: "POST", headers, body: JSON.stringify(config) });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual(expected);
    expect(await result(await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id }))).toEqual(expected);
    await result(await f.rpc("CreateTaskPushNotificationConfig", { taskId: "r1", ...config, id: "hook-2" }));
    const got = await fetch(`${path}/hook-1`, { headers });
    expect(got.status).toBe(200); expect(await got.json()).toEqual(expected);
    const query = new URLSearchParams({ pageSize: "1", pageToken: "", tenant: "" });
    const listed = await fetch(`${path}?${query}`, { headers });
    expect(listed.status).toBe(200);
    const page = await listed.json();
    expect(page).toEqual(await result(await f.rpc("ListTaskPushNotificationConfigs", {
      taskId: "r1", pageSize: 1, pageToken: "", tenant: ""
    })));
    expect(page.configs).toHaveLength(1); expect(page.nextPageToken).not.toBe("");
    query.set("pageToken", page.nextPageToken);
    const next = await fetch(`${path}?${query}`, { headers });
    expect(next.status).toBe(200);
    expect(await next.json()).toEqual(await result(await f.rpc("ListTaskPushNotificationConfigs", {
      taskId: "r1", pageSize: 1, pageToken: page.nextPageToken, tenant: ""
    })));
    // No content type or JSON body is required for deletion.
    const deleted = await fetch(`${path}/hook-1`, { method: "DELETE", headers: { authorization: headers.authorization } });
    expect(deleted.status).toBe(204); expect(await deleted.text()).toBe("");
    expect(deleted.headers.get("content-type")).toBeNull();
    expect((await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id })).status).toBe(200);
    expect(await result(await f.rpc("ListTaskPushNotificationConfigs", { taskId: "r1" })))
      .toEqual({ configs: [{ ...expected, id: "hook-2" }], nextPageToken: "" });
  });

  it.each(["denied", "foreign", "missing"])("masks every REST config operation for a %s task like JSON-RPC", async (mode) => {
    const f = await fixture(mode === "denied" ? { "runs:read": () => ({ allow: false, status: 403 }) } : {});
    if (mode === "foreign") f.state.run.entryId = "other";
    if (mode === "missing") f.state.runStatus = 404;
    const path = `${f.url}/v1/tasks/r1/pushNotificationConfigs`;
    for (const [verb, suffix, method, params] of [
      ["POST", "", "CreateTaskPushNotificationConfig", { taskId: "r1", ...config }],
      ["GET", "/hook-1", "GetTaskPushNotificationConfig", { taskId: "r1", id: config.id }],
      ["GET", "", "ListTaskPushNotificationConfigs", { taskId: "r1" }],
      ["DELETE", "/hook-1", "DeleteTaskPushNotificationConfig", { taskId: "r1", id: config.id }]
    ] as const) {
      const rpc = await f.rpc(method, params);
      expect(rpc.status).toBe(200); expect((await rpc.json()).error.code).toBe(-32001);
      await restError(await fetch(`${path}${suffix}`, { method: verb, headers,
        ...(verb === "POST" ? { body: JSON.stringify(config) } : {}) }), 404, "NOT_FOUND", "TASK_NOT_FOUND");
    }
    expect(delivery.posts).toEqual([]);
    if (mode === "denied") expect(f.seen).toEqual([]);
  });

  it("keeps a missing-task DELETE fault as JSON rather than a successful 204", async () => {
    const f = await fixture(); f.state.runStatus = 404;
    const response = await fetch(`${f.url}/v1/tasks/r1/pushNotificationConfigs/missing`, {
      method: "DELETE", headers: { authorization: headers.authorization }
    });
    await restError(response, 404, "NOT_FOUND", "TASK_NOT_FOUND");
  });

  it("accepts encoded identifiers once, rejects supplied read/delete bodies and retains admission and tenant checks", async () => {
    const f = await fixture(); await configured(f);
    const path = `${f.url}/v1/tasks/%721/pushNotificationConfigs`, item = `${path}/hook%2D1`;
    const valid = await fetch(item, { headers });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ taskId: "r1", id: config.id, url: config.url });
    for (const [method, url] of [["GET", item], ["GET", path], ["DELETE", item]] as const) {
      // fetch disallows GET bodies; use the native loopback client to check that they are not ignored.
      const response = await new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = httpRequest(url, { method, headers: { ...headers, "content-length": "2" } }, (res) => {
          let text = ""; res.on("data", (chunk) => { text += String(chunk); });
          res.on("end", () => resolve({ status: res.statusCode!, text })); res.on("error", reject);
        });
        req.on("error", reject); req.end("{}");
      });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.text)).toMatchObject({ error: { status: "INVALID_ARGUMENT" } });
    }
    for (const url of [item, path]) {
      expect((await fetch(url, { headers: { ...headers, authorization: "" } })).status).toBe(401);
      expect((await fetch(url, { headers: { ...headers, origin: "https://blocked.example" } })).status).toBe(403);
      await restError(await fetch(`${url}?tenant=acme`, { headers }), 400, "INVALID_ARGUMENT");
    }
    await restError(await fetch(item, { method: "DELETE", headers, body: "{}" }), 400, "INVALID_ARGUMENT");
    await restError(await fetch(`${path}?pageSize=1&pageSize=2`, { headers }), 400, "INVALID_ARGUMENT");
    await restError(await fetch(`${f.url}/v1/tasks/%25721/pushNotificationConfigs`, { headers }), 400, "INVALID_ARGUMENT");
    expect(await result(await f.rpc("GetTaskPushNotificationConfig", { taskId: "r1", id: config.id })))
      .toEqual({ taskId: "r1", id: config.id, url: config.url });
  });
});

describe("A2A REST streaming mount hook", () => {
  it.each([false, true])("POST stream subscribe=%s matches the JSON-RPC v1 frames without its envelope", async (subscribe) => {
    const f = await fixture();
    const rpc = await frames(await f.rpc(subscribe ? "SubscribeToTask" : "SendStreamingMessage",
      subscribe ? { id: "r1" } : send(), { accept: "text/event-stream" }));
    const rest = await frames(await restStream(f, subscribe, subscribe ? {} : send()));
    const first = await rest.next();
    expect(first).toEqual((await rpc.next())!.result);
    expect(first).toEqual({ task: { id: "r1", contextId: "t1", status: {
      state: "TASK_STATE_WORKING", timestamp: "2026-11-16T10:00:00Z" } } });
    f.change("waiting", 1);
    expect(await rest.next()).toEqual(statusFrame("TASK_STATE_INPUT_REQUIRED", 1));
    expect((await rpc.next())!.result).toEqual(statusFrame("TASK_STATE_INPUT_REQUIRED", 1));
    // A2A 1.0 §11.7: the HTTP+JSON stream closes at an interrupted state; JSON-RPC keeps streaming to the end.
    expect(await rest.next()).toBeUndefined();
    f.change("succeeded", 2);
    for (const expected of [artifactFrame, statusFrame("TASK_STATE_COMPLETED", 2)]) {
      expect((await rpc.next())!.result).toEqual(expected);
    }
    expect(await rpc.next()).toBeUndefined();
    if (subscribe) expect(f.seen.every((item) => item.method === "GET")).toBe(true);
  }, 10_000);

  it("accepts a bodyless POST subscription but GET answers 405 before task access", async () => {
    const f = await fixture();
    const wrong = await fetch(`${f.url}/v1/tasks/r1:subscribe`, { headers });
    expect(wrong.headers.get("allow")).toBe("POST");
    await restError(wrong, 405, "METHOD_NOT_ALLOWED");
    expect(f.seen).toEqual([]);
    const stream = await frames(await fetch(`${f.url}/v1/tasks/r1:subscribe`, {
      method: "POST", headers: { authorization: headers.authorization, accept: "text/event-stream" }
    }));
    expect((await stream.next())!.task.id).toBe("r1");
    await stream.cancel();
  });

  it("rejects subscription body ids and incompatible Accept before reading a task", async () => {
    const f = await fixture();
    await restError(await restStream(f, true, { id: "r1" }), 400, "INVALID_ARGUMENT");
    for (const subscribe of [false, true]) {
      await restError(await restStream(f, subscribe, subscribe ? {} : send(), { accept: "application/json" }),
        406, "INVALID_ARGUMENT");
    }
    expect(f.seen).toEqual([]);
    // A2A 1.0 §5.7: an unknown query key is ignored, so the subscription opens as it does without one.
    const ignored = await frames(await fetch(`${f.url}/v1/tasks/r1:subscribe?tenant=one`, {
      method: "POST", headers: streamHeaders, body: "{}" }));
    expect((await ignored.next())!.task.id).toBe("r1");
    await ignored.cancel();
  });

  it("retains row/stream authorization, entry association and terminal refusal before headers", async () => {
    const denied = await fixture({ "runs:read": () => ({ allow: false, status: 403 }) });
    await restError(await restStream(denied, true, {}), 403, "PERMISSION_DENIED");
    expect(denied.seen).toEqual([]);
    const streamDenied = await fixture({ "runs:stream": () => ({ allow: false, status: 403 }) });
    await restError(await restStream(streamDenied, true, {}), 403, "PERMISSION_DENIED");
    const foreign = await fixture(); foreign.state.run.entryId = "other";
    await restError(await restStream(foreign, true, {}), 404, "NOT_FOUND", "TASK_NOT_FOUND");
    const terminal = await fixture(); terminal.state.run.status = "succeeded";
    await restError(await restStream(terminal, true, {}), 400, "FAILED_PRECONDITION", "UNSUPPORTED_OPERATION");
  });

  it("retains bearer/Origin admission and drains sends but permits existing-task subscription", async () => {
    const f = await fixture();
    for (const subscribe of [false, true]) {
      expect((await restStream(f, subscribe, subscribe ? {} : send(), { authorization: "" })).status).toBe(401);
      expect((await restStream(f, subscribe, subscribe ? {} : send(), { origin: "https://blocked.example" })).status).toBe(403);
    }
    expect(f.seen).toEqual([]);
    f.state.draining = true;
    await restError(await restStream(f, false, send()), 503, "UNAVAILABLE");
    expect(f.seen).toEqual([]);
    const stream = await frames(await restStream(f, true, {}));
    expect((await stream.next())!.task.id).toBe("r1");
    await stream.cancel();
    expect(f.seen.every((item) => item.method === "GET")).toBe(true);
  });

  it("serializes a masked mid-stream association error with REST ErrorInfo, then closes", async () => {
    const f = await fixture();
    const stream = await frames(await restStream(f, true, {}));
    expect((await stream.next())!.task.id).toBe("r1");
    f.state.run.entryId = "other";
    expect(await stream.next()).toEqual({ error: { code: 404, status: "NOT_FOUND", message: "Entry or task not found",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] } });
    expect(await stream.next()).toBeUndefined();
  }, 10_000);

  it.each([403, 404] as const)("preserves runs:read policy HTTP %s in the final REST SSE error frame", async (status) => {
    let allowed = true;
    const f = await fixture({ "runs:read": () => allowed ? { allow: true } : { allow: false, status } });
    const stream = await frames(await restStream(f, true, {}));
    expect((await stream.next())!.task.id).toBe("r1");
    const reads = f.seen.filter((request) => request.path === "/studio/v1/runs/r1").length;
    allowed = false;
    const reply = await fetch(`${f.url}/v1/tasks/r1`, { headers });
    expect(reply.status).toBe(status);
    const expected = { error: { code: status, status: status === 403 ? "PERMISSION_DENIED" : "NOT_FOUND",
      message: "Operation not permitted" } };
    expect(await reply.json()).toEqual(expected);
    expect(await stream.next()).toEqual(expected);
    expect(await stream.next()).toBeUndefined();
    expect(f.seen.filter((request) => request.path === "/studio/v1/runs/r1")).toHaveLength(reads);
  }, 10_000);

  it("handles an invalid internal REST frame explicitly without a raw-envelope fallback", async () => {
    const f = await fixture();
    vi.spyOn(restBinding, "restStreamFrame").mockReturnValueOnce(undefined);
    const stream = await frames(await restStream(f, true, {}));
    expect(await stream.next()).toEqual({ error: { code: 500, status: "INTERNAL", message: "Invalid agent response",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "INVALID_AGENT_RESPONSE", domain: "a2a-protocol.org" }] } });
    expect(await stream.next()).toBeUndefined();
  });

  it("preserves stream media-type and body-limit admission before execution", async () => {
    const f = await fixture();
    await restError(await restStream(f, false, send(), { "content-type": "text/plain" }), 415, "INVALID_ARGUMENT");
    await restError(await restStream(f, false, { padding: "x".repeat(200_001) }), 413, "RESOURCE_EXHAUSTED");
    expect(f.seen).toEqual([]);
  });

  it("disconnects without further reads, cancellation or another execution", async () => {
    const f = await fixture();
    const stream = await frames(await restStream(f, false, send()));
    await stream.next(); await stream.cancel();
    const reads = f.seen.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 1150));
    expect(f.seen).toHaveLength(reads);
    expect(f.seen.filter((item) => item.method === "POST").map((item) => item.path))
      .toEqual(["/studio/v1/threads", "/studio/v1/threads/t1/runs"]);
  });

  it("awaits REST frame backpressure and aborts the drain wait on its aggregate deadline", async () => {
    const f = await fixture(), deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const pathname = "/a2a/greet/v1/tasks/r1:subscribe";
    const req = Object.assign(Readable.from([Buffer.from("{}")]), { headers: streamHeaders, url: pathname });
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableFinished: false, writableNeedDrain: true, headersSent: false,
      writeHead: vi.fn(() => { res.headersSent = true; }), write: vi.fn((_data: string) => false),
      destroy: vi.fn(() => { res.destroyed = true; res.emit("close"); }), end: vi.fn()
    });
    const sendJson = vi.fn();
    let settled = false;
    const pending = Promise.resolve(a2aMount.handle({ req, res, method: "POST", pathname, cors: {}, upstream: f.upstream,
      authorize: async () => undefined, draining: () => false, sendJson } as unknown as ServeMountContext))
      .then(() => { settled = true; });
    cleanups.push(async () => { deadline.abort(); await pending; });
    await waitFor(() => res.write.mock.calls.length === 1);
    expect(res.write.mock.calls[0]![0]).toBe('data: {"task":{"id":"r1","contextId":"t1","status":{"state":"TASK_STATE_WORKING","timestamp":"2026-11-16T10:00:00Z"}}}\n\n');
    f.state.run.status = "succeeded";
    await new Promise<void>((resolve) => setTimeout(resolve, 1150));
    expect(settled).toBe(false);
    expect(res.write).toHaveBeenCalledTimes(1);
    expect(f.seen.filter((item) => item.path === "/studio/v1/runs/r1")).toHaveLength(1);
    deadline.abort(); await pending;
    expect(sendJson).not.toHaveBeenCalled();
    expect(res.listenerCount("drain")).toBe(0);
    expect(res.listenerCount("close")).toBe(0);
    expect(res.destroy).toHaveBeenCalledTimes(1);
  });
});
