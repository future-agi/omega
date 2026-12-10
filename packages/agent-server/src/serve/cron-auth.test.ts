// Real HTTP authorization through the front, cron mount and persisted thread store; no scheduler firings.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-auth-deployment-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const ITEM_OPS = ["getCron", "updateCron", "deleteCron", "runCron"];
const CRON = { schedule: "@daily", entry: "greet", input: { name: "fixture" } };

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-auth-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }]
  }));
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  try {
    for (const [id, metadata] of [
      ["planted", { owner: "alice", team: "fixture" }],
      ["partial", { owner: "alice", team: "fixture", "omega:stamped": ["owner"] }],
      ["malformed", { owner: "alice", team: "fixture", "omega:stamped": ["owner", "team", 5] }],
      ["other-team", { owner: "alice", team: "other", "omega:stamped": ["owner", "team"] }]
    ] as const) {
      seed.threads.create({ id, entryId: "greet", name: id, metadata: JSON.parse(JSON.stringify(metadata)), createdAt: at, updatedAt: at });
    }
  } finally { seed.close(); }
  const seen: ServeAuthRequest[] = [];
  const auth: ServeAuthHandlers = { "*": request => {
    const user = request.principal.kind === "user" ? request.principal.id : "token";
    if (request.operationId === "createThread") return { allow: true, metadata: { owner: user, team: "fixture" } };
    if (request.operationId === "listCrons") {
      if (user === "plain") return { allow: true };
      if (user === "bad") return { allow: true, filter: { owner: 5 } as unknown as Record<string, string> };
      if (user === "empty") return { allow: true, filter: {} };
      if (user === "huge") return { allow: true, filter: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"])) };
      return { allow: true, filter: { owner: user, team: "fixture" } };
    }
    if (ITEM_OPS.includes(request.operationId)) {
      seen.push(request);
      const context = request.resourceContext;
      if (context?.kind === "unsupported" && user === "unsupported") return { allow: true };
      if (context?.kind === "thread" && context.state === "found" && context.metadata.owner === user) return { allow: true };
      return { allow: false, status: 403, reason: "Cron access denied." };
    }
    return { allow: true };
  } };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    ...(withPolicy ? { auth, authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "alice"
    }) } : {})
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user = "alice", body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user,
        ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  };
  const createThread = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, { entryId: "greet", metadata: { owner: "caller-value" } });
    expect(response.status).toBe(201);
    return response.body.id as string;
  };
  const createCron = async (user: string, threadId?: string) => {
    const response = await call("POST", threadId === undefined ? "/studio/v1/crons" : `/studio/v1/threads/${encodeURIComponent(threadId)}/crons`, user, CRON);
    expect(response.status).toBe(201);
    return response.body as { id: string; threadId: string | null; paused: boolean };
  };
  return { call, createThread, createCron, seen };
}

it("authorizes cron reads and mutations against the persisted thread owner before exposing or changing the cron", async () => {
  const f = await fixture();
  const threadId = await f.createThread("alice");
  const cron = await f.createCron("alice", threadId);
  const route = `/studio/v1/crons/${cron.id}`;
  for (const [method, body] of [["GET", undefined], ["PATCH", { paused: true }], ["PATCH", "{"], ["DELETE", undefined]] as const) {
    const refused = await f.call(method, route, "bob", body);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toEqual({ code: "forbidden", message: "Cron access denied." });
    expect(refused.text).not.toContain(cron.id);
    expect(refused.text).not.toContain(threadId);
    expect(refused.text).not.toContain("alice");
    const unchanged = await f.call("GET", route, "alice");
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toEqual(cron);
  }
  expect((await f.call("POST", route + "/run", "bob")).status).toBe(403);
  expect((await f.call("GET", "/studio/v1/runs", "alice")).body.runs).toEqual([]);
  const started = await f.call("POST", route + "/run", "alice", {});
  expect(started.status).toBe(202);
  expect((await f.call("GET", route, "alice")).body).toEqual(cron);
  expect(f.seen.filter(request => request.operationId === "runCron").map(request => `${request.resource}:${request.action}`))
    .toEqual(["runs:update", "runs:update", "threads:create_run"]);
  expect(f.seen.every(request => request.resourceContext?.kind === "thread")).toBe(true);
  for (const request of f.seen) expect(request.resourceContext).toMatchObject({
    kind: "thread", state: "found", threadId, metadata: { owner: "alice", team: "fixture", "omega:stamped": ["owner", "team"] }
  });
  const paused = await f.call("PATCH", route, "alice", { paused: true });
  expect(paused.status).toBe(200);
  expect(paused.body).toMatchObject({ id: cron.id, paused: true });
  expect((await f.call("GET", route, "alice")).body.paused).toBe(true);
  const resumed = await f.call("PATCH", route, "alice", { paused: false });
  expect(resumed.status).toBe(200);
  expect(resumed.body.paused).toBe(false);
  const deleted = await f.call("DELETE", route, "alice");
  expect(deleted.status).toBe(200);
  expect(deleted.body).toEqual({ id: cron.id, deleted: true });
  expect((await f.call("GET", "/studio/v1/crons", "alice")).body.crons).toEqual([]);
  expect(new Set(f.seen.map(request => request.operationId))).toEqual(new Set(ITEM_OPS));
}, 60_000);

it("scopes cron lists by every matching stamped thread key, excluding threadless and unstamped crons", async () => {
  const f = await fixture();
  const mine = [await f.createCron("alice", await f.createThread("alice")), await f.createCron("alice", await f.createThread("alice"))];
  const theirs = await f.createCron("bob", await f.createThread("bob"));
  const threadless = await f.createCron("alice");
  const excluded = [];
  for (const id of ["planted", "partial", "malformed", "other-team"]) excluded.push(await f.createCron("alice", id));
  const alice = await f.call("GET", "/studio/v1/crons", "alice");
  expect(alice.status).toBe(200);
  expect(alice.body.limit).toBe(50);
  expect(alice.body.crons.map((cron: { id: string }) => cron.id).sort()).toEqual(mine.map(cron => cron.id).sort());
  const bob = await f.call("GET", "/studio/v1/crons", "bob");
  expect(bob.status).toBe(200);
  expect(bob.body.crons.map((cron: { id: string }) => cron.id)).toEqual([theirs.id]);
  const forged = { "x-omega-thread-scope": JSON.stringify({ owner: "bob", team: "fixture" }) };
  const query = `?metadata=${encodeURIComponent(JSON.stringify({ owner: "bob" }))}`;
  const asked = await f.call("GET", `/studio/v1/crons${query}`, "alice", undefined, forged);
  expect(asked.status).toBe(200);
  expect(asked.body).toEqual(alice.body);
  const plain = await f.call("GET", "/studio/v1/crons", "plain", undefined, forged);
  expect(plain.status).toBe(200);
  expect(plain.body.crons.map((cron: { id: string }) => cron.id).sort()).toEqual([...mine, theirs, threadless, ...excluded].map(cron => cron.id).sort());
}, 60_000);

it("refuses malformed list scopes without returning a cron identifier", async () => {
  const f = await fixture();
  const cron = await f.createCron("alice", await f.createThread("alice"));
  for (const user of ["bad", "empty", "huge"]) {
    const refused = await f.call("GET", "/studio/v1/crons", user);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe("forbidden");
    expect(refused.text).not.toContain(cron.id);
    expect(refused.body).not.toHaveProperty("crons");
  }
}, 60_000);

it("keeps unknown and threadless cron decisions with the handler as unsupported, including unknown malformed PATCH", async () => {
  const f = await fixture();
  const cron = await f.createCron("alice");
  const route = `/studio/v1/crons/${cron.id}`;
  expect((await f.call("GET", route, "alice")).status).toBe(403);
  expect((await f.call("GET", route, "unsupported")).status).toBe(200);
  expect((await f.call("PATCH", route, "unsupported", { paused: true })).status).toBe(200);
  expect((await f.call("DELETE", route, "unsupported")).status).toBe(200);
  const missing = "/studio/v1/crons/cron_missing";
  for (const [method, body] of [["GET", undefined], ["PATCH", { paused: true }], ["DELETE", undefined]] as const) {
    expect((await f.call(method, missing, "alice", body)).status).toBe(403);
    expect((await f.call(method, missing, "unsupported", body)).status).toBe(404);
  }
  expect((await f.call("PATCH", missing, "alice", { paused: "yes" })).status).toBe(403);
  // An unknown id is a 404 whatever the body, so a malformed body cannot tell a missing cron from a hidden one.
  expect((await f.call("PATCH", missing, "unsupported", { paused: "yes" })).status).toBe(404);
  expect((await f.call("PATCH", missing, "unsupported", "{")).status).toBe(404);
  expect(f.seen).toHaveLength(13);
  expect(f.seen.every(request => JSON.stringify(request.resourceContext) === '{"kind":"unsupported"}')).toBe(true);
}, 60_000);

it("preserves unscoped lists and cron CRUD with no authorization handler", async () => {
  const f = await fixture(false);
  const mine = await f.createCron("alice", await f.createThread("alice"));
  const theirs = await f.createCron("bob", await f.createThread("bob"));
  const threadless = await f.createCron("alice");
  const all = await f.call("GET", "/studio/v1/crons", "bob", undefined, { "x-omega-thread-scope": JSON.stringify({ owner: "nobody" }) });
  expect(all.status).toBe(200);
  expect(all.body.crons.map((cron: { id: string }) => cron.id).sort()).toEqual([mine.id, theirs.id, threadless.id].sort());
  const route = `/studio/v1/crons/${mine.id}`;
  expect((await f.call("GET", route, "bob")).status).toBe(200);
  expect((await f.call("PATCH", route, "bob", { paused: true })).body.paused).toBe(true);
  expect((await f.call("DELETE", route, "bob")).status).toBe(200);
  expect((await f.call("GET", route, "bob")).status).toBe(404);
  expect((await f.call("PATCH", route, "bob", { paused: "yes" })).status).toBe(404);
}, 60_000);

it("asks an auth function for a PATCH in a fixed order: the route's runs:update, then each create permission of the cron's shape", async () => {
  const f = await fixture();
  const threadId = await f.createThread("alice");
  const threadCron = await f.createCron("alice", threadId);
  const unbound = await f.createCron("alice");
  const asks = async (id: string, patch: unknown, user = "alice") => {
    f.seen.length = 0;
    expect((await f.call("PATCH", `/studio/v1/crons/${id}`, user, patch)).status).toBe(200);
    return f.seen.filter(request => request.operationId === "updateCron").map(request => `${request.resource}:${request.action}`);
  };
  expect(await asks(threadCron.id, { paused: true })).toEqual(["runs:update"]);
  expect(await asks(threadCron.id, { schedule: "@hourly" })).toEqual(["runs:update"]);
  expect(await asks(threadCron.id, { input: { name: "next" } })).toEqual(["runs:update", "threads:create_run"]);
  expect(await asks(unbound.id, { metadata: { team: "a" } }, "unsupported")).toEqual(["runs:update", "runs:create"]);
});
