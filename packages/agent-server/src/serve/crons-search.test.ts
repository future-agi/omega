// Cron search and count through the real front server, cron mount and persisted SQLite store (check container: nothing
// fires). Filters (entry, thread, paused) and the auth handler's thread scope apply before sort, limit and offset, so
// totals and counts never include a cron the caller could not list; a bad body is a 400 naming the field.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers, ServeAuthRequest } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-search-deployment-token-00000000000";
const SEARCH = "/studio/v1/crons/search";
const COUNT = "/studio/v1/crons/count";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type View = { id: string; threadId: string | null; entry: string; paused: boolean; nextRunAt: string | null; createdAt: string };

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-search-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
    { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
    { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
  ] }));
  const seen: ServeAuthRequest[] = [];
  const auth: ServeAuthHandlers = { "*": request => {
    const user = request.principal.kind === "user" ? request.principal.id : "token";
    if (request.operationId === "createThread") return { allow: true, metadata: { owner: user, team: "fixture" } };
    if (request.operationId === "listCrons") {
      seen.push(request);
      if (user === "plain") return { allow: true };
      if (user === "bad") return { allow: true, filter: { owner: 5 } as unknown as Record<string, string> };
      if (user === "denied") return { allow: false, status: 403, reason: "Cron search denied." };
      return { allow: true, filter: { owner: user, team: "fixture" } };
    }
    return { allow: true };
  } };
  const time = { now: Date.parse("2026-01-01T00:00:30.000Z") };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    crons: { clock: () => time.now }, auth,
    authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "alice"
    })
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user = "alice", body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  };
  const createThread = async (user: string) => {
    const response = await call("POST", "/studio/v1/threads", user, { entryId: "greet" });
    expect(response.status).toBe(201);
    return response.body.id as string;
  };
  const createCron = async (user: string, schedule: string, threadId?: string, entry = "greet") => {
    time.now += 1_000;
    const route = threadId === undefined ? "/studio/v1/crons" : `/studio/v1/threads/${encodeURIComponent(threadId)}/crons`;
    const response = await call("POST", route, user, { schedule, entry, input: { name: "fixture" } });
    expect(response.status).toBe(201);
    return response.body as View;
  };
  // Created in this order, one second apart; next firings 03:00, 01:00, 02:00, 04:00 and none (paused).
  const ta1 = await createThread("alice");
  const ta2 = await createThread("alice");
  const tb = await createThread("bob");
  const a1 = await createCron("alice", "0 3 * * *", ta1);
  const a2 = await createCron("alice", "0 1 * * *", ta2);
  const b1 = await createCron("bob", "0 2 * * *", tb);
  const s1 = await createCron("plain", "0 4 * * *", undefined, "wait");
  const s2 = await createCron("plain", "0 5 * * *");
  expect((await call("PATCH", `/studio/v1/crons/${s2.id}`, "plain", { paused: true })).body.paused).toBe(true);
  return { call, seen, threads: { ta1, ta2, tb }, crons: { a1, a2, b1, s1, s2 } };
}

const ids = (body: { crons: View[] }) => body.crons.map(cron => cron.id);

it("filters by entry, thread and pause state, sorts by createdAt or nextRunAt, pages with a total, and counts the same set", async () => {
  const f = await fixture();
  const { a1, a2, b1, s1, s2 } = f.crons;
  const search = async (body: unknown) => {
    const response = await f.call("POST", SEARCH, "plain", body);
    expect(response.status, response.text).toBe(200);
    expect(Object.keys(response.body).sort()).toEqual(["crons", "total"]);
    return response.body as { crons: View[]; total: number };
  };
  const count = async (body: unknown) => {
    const response = await f.call("POST", COUNT, "plain", body);
    expect(response.status, response.text).toBe(200);
    expect(Object.keys(response.body)).toEqual(["count"]);
    return response.body.count as number;
  };
  // Default: newest first, ten per page, the same view listCrons shows.
  const all = await search({});
  expect(ids(all)).toEqual([s2.id, s1.id, b1.id, a2.id, a1.id]);
  expect(all.total).toBe(5);
  const listed = (await f.call("GET", "/studio/v1/crons", "plain")).body.crons as View[];
  expect([...all.crons].reverse()).toEqual(listed);
  expect(await count({})).toBe(5);
  expect(ids(await search({ entry: "wait" }))).toEqual([s1.id]);
  expect(await count({ entry: "greet" })).toBe(4);
  expect(ids(await search({ threadId: f.threads.ta1 }))).toEqual([a1.id]);
  expect(await count({ threadId: f.threads.tb })).toBe(1);
  expect(ids(await search({ paused: true }))).toEqual([s2.id]);
  expect(await count({ paused: false })).toBe(4);
  expect(ids(await search({ entry: "greet", paused: false, sortBy: "createdAt", sortOrder: "asc" }))).toEqual([a1.id, a2.id, b1.id]);
  expect(await count({ entry: "greet", paused: false, threadId: f.threads.ta2 })).toBe(1);
  expect(await count({ entry: "missing" })).toBe(0);
  // nextRunAt: a paused cron has none and sorts last in either order.
  expect(ids(await search({ sortBy: "nextRunAt" }))).toEqual([s1.id, a1.id, b1.id, a2.id, s2.id]);
  expect(ids(await search({ sortBy: "nextRunAt", sortOrder: "asc" }))).toEqual([a2.id, b1.id, a1.id, s1.id, s2.id]);
  // Paging keeps the filtered total.
  const page = await search({ sortBy: "createdAt", sortOrder: "asc", limit: 2, offset: 1 });
  expect(ids(page)).toEqual([a2.id, b1.id]);
  expect(page.total).toBe(5);
  expect(await search({ sortOrder: "asc", limit: 2, offset: 4 })).toEqual({ crons: [{ ...s2, paused: true, nextRunAt: null }], total: 5 });
  expect(await search({ offset: 10 })).toEqual({ crons: [], total: 5 });
  expect(await search({ entry: "greet", limit: 1, offset: 1 })).toMatchObject({ total: 4 });
  // An empty body is an empty search.
  expect((await f.call("POST", SEARCH, "plain", "")).body.total).toBe(5);
  expect(await count("")).toBe(5);
  // Search and count are asked as the list is: a policy written for listCrons scopes them too.
  expect(f.seen.filter(request => request.pathname === SEARCH || request.pathname === COUNT).length).toBe(19);
  expect(f.seen.every(request => request.operationId === "listCrons" && request.resource === "runs" && request.action === "search")).toBe(true);
}, 60_000);

it("applies the handler's thread scope before filters, paging, totals and counts, and never shows another owner's cron", async () => {
  const f = await fixture();
  const { a1, a2, b1, s1, s2 } = f.crons;
  const alice = await f.call("POST", SEARCH, "alice", {});
  expect(alice.body).toEqual({ crons: [a2, a1], total: 2 });
  const aliceText = [alice.text];
  for (const body of [{ threadId: f.threads.tb }, { entry: "wait" }, { paused: true }]) {
    const hidden = await f.call("POST", SEARCH, "alice", body);
    expect(hidden.body).toEqual({ crons: [], total: 0 });
    expect((await f.call("POST", COUNT, "alice", body)).body).toEqual({ count: 0 });
    aliceText.push(hidden.text);
  }
  const paged = await f.call("POST", SEARCH, "alice", { limit: 1, offset: 1, sortBy: "nextRunAt" });
  expect(paged.body).toEqual({ crons: [a2], total: 2 });
  aliceText.push(paged.text);
  expect((await f.call("POST", COUNT, "alice", {})).body).toEqual({ count: 2 });
  for (const text of aliceText) for (const other of [b1, s1, s2]) expect(text).not.toContain(other.id);
  expect((await f.call("POST", SEARCH, "bob", {})).body).toEqual({ crons: [b1], total: 1 });
  expect((await f.call("POST", COUNT, "bob", { threadId: f.threads.ta1 })).body).toEqual({ count: 0 });
  // A malformed scope or a refusal lists nothing; neither is a count.
  for (const route of [SEARCH, COUNT]) {
    const bad = await f.call("POST", route, "bad", {});
    expect(bad.status).toBe(403);
    expect(bad.body.error.code).toBe("forbidden");
    expect(bad.body).not.toHaveProperty("crons");
    expect(bad.body).not.toHaveProperty("count");
    const denied = await f.call("POST", route, "denied", {});
    expect(denied.status).toBe(403);
    expect(denied.body.error).toEqual({ code: "forbidden", message: "Cron search denied." });
  }
}, 60_000);

it("refuses an invalid body with 400 invalid_request naming the field", async () => {
  const f = await fixture();
  const cases: Array<[string, unknown, string]> = [
    [SEARCH, { nope: 1 }, "nope"], [SEARCH, { limit: 0 }, "limit"], [SEARCH, { limit: 101 }, "limit"], [SEARCH, { limit: 1.5 }, "limit"],
    [SEARCH, { limit: "5" }, "limit"], [SEARCH, { offset: -1 }, "offset"], [SEARCH, { offset: 0.5 }, "offset"], [SEARCH, { sortBy: "id" }, "sortBy"],
    [SEARCH, { sortOrder: "up" }, "sortOrder"], [SEARCH, { paused: "yes" }, "paused"], [SEARCH, { entry: 5 }, "entry"], [SEARCH, { entry: "" }, "entry"],
    [SEARCH, { threadId: null }, "threadId"], [SEARCH, [], "body"], [SEARCH, "{", "body"], [SEARCH, "null", "body"],
    [COUNT, { limit: 5 }, "limit"], [COUNT, { sortBy: "createdAt" }, "sortBy"], [COUNT, { offset: 0 }, "offset"], [COUNT, { paused: 1 }, "paused"], [COUNT, "[1]", "body"]
  ];
  for (const [route, body, field] of cases) {
    const refused = await f.call("POST", route, "plain", body);
    expect(refused.status, `${route} ${JSON.stringify(body)}`).toBe(400);
    expect(refused.body.error.code).toBe("invalid_request");
    expect(refused.body.error.details).toEqual({ field });
    expect(typeof refused.body.error.message).toBe("string");
  }
  // Only POST answers; the other methods on these paths are not search.
  expect((await f.call("PUT", SEARCH, "plain", {})).status).toBe(405);
  expect((await f.call("PUT", COUNT, "plain", {})).status).toBe(405);
}, 60_000);
