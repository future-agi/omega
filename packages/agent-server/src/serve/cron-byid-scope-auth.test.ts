// A by-id filter never replaces a cron route's own scope. Cron routes keep the filter so the cron mount enforces it (a stamped
// thread, or the crons owner stamp); a newThread cron stamps the threads it fires for its creator's scope; importThread's
// second decision (runs:create) is not a stamping decision.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthDecision, ServeAuthHandlers, ServeAuthRequest } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-byid-scope-deployment-token-00";
const at = "2026-01-01T00:00:00.000Z";
const REASON = "A scoped caller's new thread must be stamped for its scope.";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(handlers: ServeAuthHandlers, seed?: (store: StudioDevStore) => void) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-byid-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }] }));
  const storePath = path.join(dir, "runs.sqlite");
  if (seed !== undefined) { const store = await StudioDevStore.open({ location: storePath }); seed(store); store.close(); }
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, auth: handlers,
    authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({ kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "alice" })
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user = "alice", body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), text };
  };
  const sql = async <T>(use: (store: StudioDevStore) => T): Promise<T> => {
    const store = await StudioDevStore.open({ location: storePath });
    try { return use(store); } finally { store.close(); }
  };
  return { call, sql };
}

const userOf = (request: ServeAuthRequest) => request.principal.kind === "user" ? request.principal.id : "token";
/** A raw policy: a create stamps the caller; every other decision filters to the caller. It never reads resourceContext. */
const scoped = (request: ServeAuthRequest): ServeAuthDecision =>
  request.action === "create" || request.action === "create_run" ? { allow: true, metadata: { owner: userOf(request) } } : { allow: true, filter: { owner: userOf(request) } };
const CREATE = { schedule: "0 3 * * *", entry: "greet", input: { name: "fixture" } };

describe("cron by-id routes keep their own scope", () => {
  it("a cron whose thread is gone answers 404 to a filtered caller on get, update, run and delete, and nothing changes", async () => {
    const f = await fixture({ "*": scoped });
    const thread = await f.call("POST", "/studio/v1/threads", "alice", { entryId: "greet" });
    expect(thread.status, thread.text).toBe(201);
    const cron = await f.call("POST", `/studio/v1/threads/${thread.body.id}/crons`, "alice", CREATE);
    expect(cron.status, cron.text).toBe(201);
    const id = cron.body.id as string;
    // The thread row goes away without its crons (a cleanup race the foreign key normally prevents): the cron's thread is missing.
    await f.sql(store => { store.sqlite.exec("PRAGMA foreign_keys = OFF"); store.sqlite.prepare("DELETE FROM studio_threads WHERE id = ?").run(thread.body.id); });
    const runsBefore = (await f.call("GET", "/studio/v1/runs", "alice")).body.runs.length;
    for (const [method, route, body] of [
      ["GET", `/studio/v1/crons/${id}`], ["PATCH", `/studio/v1/crons/${id}`, { paused: true }],
      ["POST", `/studio/v1/crons/${id}/run`], ["DELETE", `/studio/v1/crons/${id}`]
    ] as Array<[string, string, unknown?]>) {
      const answer = await f.call(method, route, "bob", body);
      expect(answer.status, `${method} ${route}: ${answer.text}`).toBe(404);
    }
    const row = await f.sql(store => store.sqlite.prepare("SELECT paused, last_run_id FROM studio_crons WHERE id = ?").get(id));
    expect(row).toEqual({ paused: 0, last_run_id: null });
    expect((await f.call("GET", "/studio/v1/runs", "alice")).body.runs.length).toBe(runsBefore);
  }, 60_000);

  it("a cron on a thread whose matching key is caller-writable (not server-stamped) is 404 to that caller", async () => {
    const f = await fixture({ "*": scoped }, store =>
      store.threads.create({ id: "writable", entryId: "greet", name: "w", metadata: { owner: "bob" }, createdAt: at, updatedAt: at }));
    const cron = await f.call("POST", "/studio/v1/threads/writable/crons", "alice", CREATE);
    expect(cron.status, cron.text).toBe(201);
    const id = cron.body.id as string;
    for (const [method, route, body] of [
      ["GET", `/studio/v1/crons/${id}`], ["PATCH", `/studio/v1/crons/${id}`, { paused: true }],
      ["POST", `/studio/v1/crons/${id}/run`], ["DELETE", `/studio/v1/crons/${id}`]
    ] as Array<[string, string, unknown?]>) {
      const answer = await f.call(method, route, "bob", body);
      expect(answer.status, `${method} ${route}: ${answer.text}`).toBe(404);
    }
    expect((await f.sql(store => store.sqlite.prepare("SELECT paused FROM studio_crons WHERE id = ?").get(id)))).toEqual({ paused: 0 });
  }, 60_000);

  it("a stamped thread's cron is still read by its owner", async () => {
    const f = await fixture({ "*": scoped });
    const thread = await f.call("POST", "/studio/v1/threads", "alice", { entryId: "greet" });
    const cron = await f.call("POST", `/studio/v1/threads/${thread.body.id}/crons`, "alice", CREATE);
    expect((await f.call("GET", `/studio/v1/crons/${cron.body.id}`, "alice")).status).toBe(200);
    expect((await f.call("GET", `/studio/v1/crons/${cron.body.id}`, "bob")).status).toBe(404);
  }, 60_000);
});

describe("a crons owner filter on a cron whose thread is gone", () => {
  const owned: ServeAuthHandlers = { crons: request => request.action === "create" ? { allow: true, metadata: { owner: userOf(request) } } : { allow: true, filter: { owner: userOf(request) } } };

  it("answers 404 to another owner on get, update, run and delete, and nothing changes", async () => {
    const f = await fixture(owned);
    const thread = await f.call("POST", "/studio/v1/threads", "bob", { entryId: "greet" });
    expect(thread.status, thread.text).toBe(201);
    const cron = await f.call("POST", `/studio/v1/threads/${thread.body.id}/crons`, "bob", CREATE);
    expect(cron.status, cron.text).toBe(201);
    const id = cron.body.id as string;
    await f.sql(store => { store.sqlite.exec("PRAGMA foreign_keys = OFF"); store.sqlite.prepare("DELETE FROM studio_threads WHERE id = ?").run(thread.body.id); });
    const runsBefore = (await f.call("GET", "/studio/v1/runs", "bob")).body.runs.length;
    for (const [method, route, body] of [
      ["GET", `/studio/v1/crons/${id}`], ["PATCH", `/studio/v1/crons/${id}`, { paused: true }],
      ["POST", `/studio/v1/crons/${id}/run`], ["DELETE", `/studio/v1/crons/${id}`]
    ] as Array<[string, string, unknown?]>) {
      const answer = await f.call(method, route, "alice", body);
      expect(answer.status, `${method} ${route}: ${answer.text}`).toBe(404);
    }
    const row = await f.sql(store => store.sqlite.prepare("SELECT paused, last_run_id FROM studio_crons WHERE id = ?").get(id));
    expect(row).toEqual({ paused: 0, last_run_id: null });
    expect((await f.call("GET", "/studio/v1/runs", "bob")).body.runs.length).toBe(runsBefore);
  }, 60_000);
});

describe("a newThread cron stamps the threads it fires", () => {
  const handlers: ServeAuthHandlers = { "threads:create": request => ({ allow: true, metadata: { owner: userOf(request) } }),
    "threads:search": request => ({ allow: true, filter: { owner: userOf(request) } }), "threads:read": request => ({ allow: true, filter: { owner: userOf(request) } }), crons: request =>
    request.action === "create" ? { allow: true, metadata: { who: userOf(request) } } : { allow: true, filter: { who: userOf(request) } } };

  it("the fired thread is stamped for the creator's scope: the creator reads it, another caller does not", async () => {
    const f = await fixture(handlers);
    const cron = await f.call("POST", "/studio/v1/crons", "alice", { ...CREATE, newThread: true });
    expect(cron.status, cron.text).toBe(201);
    const fired = await f.call("POST", `/studio/v1/crons/${cron.body.id}/run`, "alice");
    expect(fired.status, fired.text).toBe(202);
    const mine = await f.call("GET", "/studio/v1/threads", "alice");
    expect(mine.body.threads.length).toBe(1);
    expect((await f.call("GET", `/studio/v1/threads/${mine.body.threads[0].id}`, "alice")).status).toBe(200);
    expect((await f.call("GET", "/studio/v1/threads", "bob")).body.threads).toEqual([]);
    // The stamp is never shown in the cron's view.
    expect((await f.call("GET", `/studio/v1/crons/${cron.body.id}`, "alice")).text).not.toContain("alice");
  }, 60_000);

  it("a threads filter with no satisfying stamp is refused at create and nothing is stored", async () => {
    const f = await fixture({ "threads:create": request => ({ allow: true, filter: { owner: userOf(request) } }) });
    const cron = await f.call("POST", "/studio/v1/crons", "alice", { ...CREATE, newThread: true });
    expect(cron.status, cron.text).toBe(403);
    expect(cron.text).toContain(REASON);
    expect((await f.call("GET", "/studio/v1/crons", "alice")).body.crons).toEqual([]);
  }, 60_000);

  it("an unscoped creator's newThread cron fires an unstamped thread as before", async () => {
    const f = await fixture({ "threads:create": () => ({ allow: true }) });
    const cron = await f.call("POST", "/studio/v1/crons", "alice", { ...CREATE, newThread: true });
    expect(cron.status, cron.text).toBe(201);
    expect((await f.call("POST", `/studio/v1/crons/${cron.body.id}/run`, "alice")).status).toBe(202);
    expect((await f.call("GET", "/studio/v1/threads", "alice")).body.threads.length).toBe(1);
  }, 60_000);
});

describe("importThread's second decision", () => {
  const body = { entryId: "greet", name: "Imported", source: { url: "https://staging.example.test", threadId: "t_src" },
    runs: [{ runId: "r_src", checkpoints: [{ id: "cp1", phase: "finished", superstep: 0, createdAt: at, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} }] }] };

  it("is not a stamping decision: a runs:create filter without a stamp does not refuse an import whose threads:create stamps", async () => {
    const f = await fixture({
      "threads:create": request => ({ allow: true, filter: { owner: userOf(request) }, metadata: { owner: userOf(request) } }),
      "runs:create": request => ({ allow: true, filter: { owner: userOf(request) } })
    });
    const imported = await f.call("POST", "/studio/v1/threads/import", "alice", body);
    expect(imported.status, imported.text).toBeLessThan(300);
  }, 60_000);

  it("a threads:create filter without a satisfying stamp is still 403", async () => {
    const f = await fixture({
      "threads:create": request => ({ allow: true, filter: { owner: userOf(request) } }),
      "runs:create": () => ({ allow: true })
    });
    const imported = await f.call("POST", "/studio/v1/threads/import", "alice", body);
    expect(imported.status, imported.text).toBe(403);
    expect(imported.text).toContain(REASON);
  }, 60_000);
});
