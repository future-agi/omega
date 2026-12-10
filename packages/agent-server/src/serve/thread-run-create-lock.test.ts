// Deterministic local front-server simulations of a thread run on a thread that is missing when it is authorized; no
// provider or external service. A gate in the stub mount or the policy holds one side, so no case depends on timing.
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "./front-server.js";
import { studioMount } from "./mounts/studio.js";
import { ServeOriginPolicy } from "./origin-policy.js";
import { serveTokenDigest } from "./token.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function gate() { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; }

async function front(options: Partial<FrontServerOptions>) {
  const server = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest("fixture-token"),
    upstream: { host: "127.0.0.1", port: 1, token: "unused" },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    ...options
  });
  cleanups.push(() => server.close(100));
  return `http://127.0.0.1:${server.port}`;
}

it("re-authorizes a run without ifNotExists whose missing thread another principal created while its body arrived", async () => {
  let owner: string | undefined;
  const bobAuthorized = gate();
  const forwarded: string[] = [];
  const url = await front({
    authenticate: ({ headers }) => ({ kind: "user", id: headers["x-user"] as string }),
    threadExists: id => id === "x" && owner !== undefined,
    auth: { "*": request => {
      const user = request.principal.kind === "user" ? request.principal.id : "token";
      if (request.operationId === "createThreadRun") {
        if (owner === undefined) bobAuthorized.open();
        // A missing thread is the resource-hiding 404 Studio gives; an existing one runs only for its owner.
        return owner === undefined || owner === user ? { allow: true } : { allow: false, status: 403, reason: "Ownership required" };
      }
      return { allow: true };
    } },
    mounts: [{ name: "studio", matches: () => true, access: () => "token", handle: async context => {
      forwarded.push(context.principal?.kind === "user" ? context.principal.id : "token");
      context.sendJson(owner === undefined ? 404 : 200, owner === undefined ? { error: { code: "thread_not_found" } } : { threadId: "x" });
    } }]
  });
  // Bob's run is authorized while x is missing; its body is still arriving when alice's thread x appears.
  const answer = new Promise<number>((resolve, reject) => {
    const req = httpRequest(`${url}/studio/v1/threads/x/runs`, { method: "POST", headers: { "x-user": "bob", "content-type": "application/json" } },
      res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    req.write('{"input":');
    void bobAuthorized.promise.then(async () => {
      owner = "alice";
      await sleep(20);
      req.end('{"message":"hi"}}');
    });
  });
  expect(await answer).toBe(403);
  expect(forwarded).toEqual([]);
});

it("a run on a missing thread without ifNotExists and a body over 1 MiB is 404, as Studio answers it", async () => {
  const url = await front({
    threadExists: () => false,
    mounts: [{ name: "studio", matches: () => true, access: () => "token", handle: async context => { context.sendJson(500, {}); } }]
  });
  const answer = await fetch(`${url}/studio/v1/threads/nowhere/runs`, {
    method: "POST", headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    body: JSON.stringify({ input: "x".repeat(1024 * 1024 + 16) })
  });
  expect(answer.status).toBe(404);
  expect(await answer.json()).toMatchObject({ error: { code: "thread_not_found", details: { threadId: expect.any(String) } } });
});

it("with token access and no auth policy, a caller-id createThread and a creating run of one id take the same lock", async () => {
  let exists = false;
  const createEntered = gate(), commit = gate();
  cleanups.push(async () => { commit.open(); });
  const runs: Array<{ existsAtEntry: boolean; threadCreate: boolean }> = [];
  const url = await front({
    threadExists: id => id === "both" && exists,
    mounts: [{ name: "studio", matches: () => true, access: () => "token", handle: async context => {
      if (context.pathname === "/studio/v1/threads") {
        createEntered.open(); await commit.promise;
        exists = true; context.sendJson(201, { id: "both" });
        return;
      }
      runs.push({ existsAtEntry: exists, threadCreate: context.threadCreate === true });
      // Studio refuses a run decided for a missing thread that has appeared (thread_exists).
      context.sendJson(exists && context.threadCreate === true ? 409 : 200, {});
    } }]
  });
  const headers = { authorization: "Bearer fixture-token", "content-type": "application/json" };
  const create = fetch(`${url}/studio/v1/threads`, { method: "POST", headers, body: JSON.stringify({ threadId: "both", ifExists: "do_nothing" }) });
  await createEntered.promise;
  const run = fetch(`${url}/studio/v1/threads/both/runs`, { method: "POST", headers, body: JSON.stringify({ input: {}, ifNotExists: "create" }) });
  // The create holds the id: the creating run must not reach Studio while the create is undecided.
  await sleep(150);
  expect(runs).toEqual([]);
  commit.open();
  expect((await create).status).toBe(201);
  expect((await run).status).toBe(200);
  expect(runs).toEqual([{ existsAtEntry: true, threadCreate: false }]);
});

function ownedFront(decide: (user: string, operationId: string, owner: string | undefined) => Promise<void> | void) {
  const state = { owner: undefined as string | undefined, order: [] as string[], createEntered: gate(), commit: gate() };
  cleanups.push(async () => { state.commit.open(); });
  const url = front({
    authenticate: ({ headers }) => ({ kind: "user", id: headers["x-user"] as string }),
    threadExists: id => id === "x" && state.owner !== undefined,
    auth: { "*": async request => {
      const user = request.principal.kind === "user" ? request.principal.id : "token";
      await decide(user, request.operationId, state.owner);
      if (request.operationId === "createThread") return { allow: true, metadata: { owner: user } };
      return state.owner === undefined || state.owner === user ? { allow: true } : { allow: false, status: 403, reason: "Ownership required" };
    } },
    mounts: [{ name: "studio", matches: () => true, access: () => "token", handle: async context => {
      const user = context.principal?.kind === "user" ? context.principal.id : "token";
      if (context.pathname === "/studio/v1/threads") {
        state.order.push(`create:${user}`);
        state.createEntered.open(); await state.commit.promise;
        const created = state.owner === undefined;
        state.owner ??= context.threadStamp?.owner;
        context.sendJson(created ? 201 : 200, {});
        return;
      }
      state.order.push(`run:${user}:${context.threadCreate === true ? "creates" : "existing"}`);
      if (context.threadCreate === true) state.owner = context.threadStamp?.owner;
      context.sendJson(200, {});
    } }]
  });
  const call = async (user: string, pathname: string, body: unknown) => fetch(`${await url}${pathname}`, {
    method: "POST", headers: { "x-user": user, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { state, call };
}

it("a creating run holds its id while its threads:create decision is pending: a caller-id create of the id waits", async () => {
  const runDeciding = gate(), runDecide = gate();
  let creates = 0;
  const { state, call } = ownedFront(async (_user, operationId) => {
    // The first threads:create decision is the creating run's own, held until the test lets it go.
    if (operationId === "createThread" && ++creates === 1) { runDeciding.open(); await runDecide.promise; }
  });
  state.commit.open();
  const run = call("alice", "/studio/v1/threads/x/runs", { input: {}, ifNotExists: "create" });
  await runDeciding.promise;
  const create = call("alice", "/studio/v1/threads", { threadId: "x", ifExists: "do_nothing" });
  await sleep(100);
  expect(state.order).toEqual([]);
  runDecide.open();
  expect((await run).status).toBe(200);
  expect((await create).status).toBe(200);
  expect(state.order).toEqual(["run:alice:creates", "create:alice"]);
});

it("a creating run whose thread another principal created while it waited is re-authorized and refused", async () => {
  const { state, call } = ownedFront(() => undefined);
  const create = call("alice", "/studio/v1/threads", { threadId: "x" });
  await state.createEntered.promise;
  const run = call("bob", "/studio/v1/threads/x/runs", { input: {}, ifNotExists: "create" });
  await sleep(100);
  state.commit.open();
  expect((await create).status).toBe(201);
  expect((await run).status).toBe(403);
  expect(state.order).toEqual(["create:alice"]);
  expect(state.owner).toBe("alice");
});

it("a creating run whose client leaves before its thread exists ends its upstream request only once the thread exists", async () => {
  let exists = false;
  const received = gate(), create = gate(), upstreamClosed = gate();
  const closedWhen: boolean[] = [];
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* the buffered run body */ }
    res.once("close", () => { closedWhen.push(exists); upstreamClosed.open(); });
    received.open(); await create.promise;
    // Studio stores the thread at the run's first event and streams on.
    exists = true; res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": started\n\n");
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { create.open(); await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }); });
  const url = await front({
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "fixture" },
    threadExists: id => id === "leaving" && exists, mounts: [studioMount]
  });
  const controller = new AbortController();
  const waiting = fetch(`${url}/studio/v1/threads/leaving/runs/stream`, {
    method: "POST", signal: controller.signal, headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
    body: JSON.stringify({ input: {}, ifNotExists: "create", onDisconnect: "cancel" })
  }).catch(() => undefined);
  await received.promise;
  controller.abort(); await waiting;
  await sleep(100);
  // Undecided storage keeps the create lock and the upstream request: nothing was cancelled yet.
  expect(closedWhen).toEqual([]);
  create.open();
  await upstreamClosed.promise;
  // Once the thread exists the run's request ends, as a waiting client's would (`onDisconnect: cancel` cancels it).
  expect(closedWhen).toEqual([true]);
});
