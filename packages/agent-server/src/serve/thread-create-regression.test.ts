// Deterministic local front-server simulations; no provider or external service.
import { PassThrough } from "node:stream";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as checkpoint } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { readBounded, startFrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function gate() { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; }
function stream(headers: Record<string, string> = {}) {
  return Object.assign(new PassThrough(), { headers }) as unknown as IncomingMessage;
}

it.each(["length", "chunks"])("rejects excessive %s before end and never yields a partial body", async kind => {
  const req = stream(kind === "length" ? { "content-length": "5" } : {});
  const settled = vi.fn();
  const result = readBounded(req, 4).then(settled);
  if (kind === "chunks") { req.emit("data", Buffer.from("abc")); req.emit("data", Buffer.from("de")); }
  await Promise.resolve();
  expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
  req.emit("data", Buffer.from("f")); req.emit("end");
  await result;
  expect(settled).toHaveBeenCalledTimes(1);
});
it("buffers an exactly bounded body without forwarding a prefix", async () => {
  const req = stream(); const settled = vi.fn();
  const result = readBounded(req, 4).then(settled);
  req.emit("data", Buffer.from("ab")); await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  req.emit("data", Buffer.from("cd")); req.emit("end"); await result;
  expect(settled).toHaveBeenCalledExactlyOnceWith(Buffer.from("abcd"));
});
it.each(["error", "aborted"])("settles a buffered body on %s", async event => {
  const req = stream(); const settled = vi.fn();
  const result = readBounded(req, 4).then(settled);
  req.emit("data", Buffer.from("a")); req.emit(event, new Error("fixture"));
  await Promise.resolve(); expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
  req.emit("end"); await result;
});

it.each(["alice", "bob", "denied", "outside"])("coordinates concurrent caller ids with %s reuse", async secondUser => {
  const entered = gate(), secondAdmitted = gate(), commit = gate();
  cleanups.push(async () => { commit.open(); });
  let owner: string | undefined, creates = 0;
  const reads: string[] = [];
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest("fixture-token"),
    upstream: { host: "127.0.0.1", port: 1, token: "unused" },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    authenticate: ({ headers }) => ({ kind: "user", id: headers["x-user"] as string }),
    threadExists: () => owner !== undefined,
    auth: { "*": async request => {
      const user = request.principal.kind === "user" ? request.principal.id : "token";
      if (request.operationId === "createThread") {
        if (++creates === 2) secondAdmitted.open();
        return { allow: true, metadata: { owner: user } };
      }
      reads.push(owner!);
      expect(request).toMatchObject({ operationId: "getThread", method: "GET", resource: "threads", action: "read", pathname: "/studio/v1/threads/shared" });
      return user === owner || user === "outside" ? { allow: true, filter: { owner: user } } : { allow: false, status: 404 };
    } },
    mounts: [{ name: "studio", matches: () => true, access: () => "token", handle: async context => {
      entered.open(); await commit.promise;
      expect(JSON.parse(context.body!.toString())).toEqual({ threadId: "shared", ifExists: "do_nothing" });
      if (owner === undefined) { owner = context.threadStamp!.owner; context.sendJson(201, { owner }); }
      else if (context.threadScope?.owner === owner) context.sendJson(200, { owner });
      else context.sendJson(409, { error: { code: "thread_exists" } });
    } }]
  });
  cleanups.push(() => server.close(100));
  const call = (user: string) => fetch(`http://127.0.0.1:${server.port}/studio/v1/threads`, {
    method: "POST", headers: { "x-user": user }, body: JSON.stringify({ threadId: "shared", ifExists: "do_nothing" })
  });
  const first = call("alice"); await entered.promise;
  const second = call(secondUser); await secondAdmitted.promise;
  // Drain the admitted request's finite promise chain, not a wall-clock sleep. The commit barrier
  // keeps storage absent until both requests have had their chance to reach the mount.
  await checkpoint(); commit.open();
  const answers = await Promise.all([first, second]);
  expect(answers.map(answer => answer.status)).toEqual([201, secondUser === "alice" ? 200 : 409]);
  expect(reads).toEqual(["alice"]);
  if (secondUser !== "alice") expect(await answers[1]!.json()).toEqual({ error: { code: "thread_exists" } });
  expect((await call("alice")).status).toBe(200); // released key, fresh bound read
});

it("holds the key through a disconnected caller's upstream completion and removes canceled waiters", async () => {
  const entered = gate(), commit = gate(), secondAdmitted = gate();
  let owner: string | undefined, admissions = 0, upstreamCalls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the small fixture body */ }
    upstreamCalls++; entered.open(); await commit.promise;
    const status = owner === undefined ? 201 : req.headers["x-omega-thread-scope"] === '{"owner":"alice"}' ? 200 : 409;
    owner = "alice"; res.writeHead(status); res.end("{}");
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { commit.open(); await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }); });
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest("fixture-token"),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "fixture" },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    authenticate: () => ({ kind: "user", id: "alice" }), threadExists: () => owner !== undefined,
    auth: { "*": request => {
      if (request.operationId === "createThread") {
        if (++admissions === 2) secondAdmitted.open();
        return { allow: true, metadata: { owner: "alice" } };
      }
      expect(owner).toBe("alice"); return { allow: true, filter: { owner: "alice" } };
    } }
  });
  cleanups.push(async () => { commit.open(); await server.close(100); });
  const call = (signal?: AbortSignal) => fetch(`http://127.0.0.1:${server.port}/studio/v1/threads`, {
    method: "POST", body: '{"threadId":"shared","ifExists":"do_nothing"}', ...(signal ? { signal } : {})
  });
  const firstAbort = new AbortController();
  const first = call(firstAbort.signal).catch(() => undefined);
  await entered.promise; firstAbort.abort(); await first;
  const canceled = gate();
  server.server.once("request", (_req, res) => res.once("close", canceled.open));
  const waiterAbort = new AbortController();
  const waiter = call(waiterAbort.signal).catch(() => undefined);
  await secondAdmitted.promise; await checkpoint(); waiterAbort.abort(); await waiter; await canceled.promise;
  const next = call(); await checkpoint();
  expect(upstreamCalls).toBe(1);
  commit.open(); expect((await next).status).toBe(200);
  expect((await call()).status).toBe(200);
  expect(upstreamCalls).toBe(3);
});
