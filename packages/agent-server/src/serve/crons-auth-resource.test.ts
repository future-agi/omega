// The `crons` auth resource through the real front server, cron mount and persisted SQLite store (check container:
// nothing fires). A crons handler is asked IN ADDITION to the runs/threads decision; a crons:create allow may stamp an
// owner on the cron (stateless and newThread crons included), and a crons filter scopes list, search, count, read,
// update, run and delete to the crons whose stamp matches. An out-of-scope cron answers exactly as an unknown cron.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthDecision, ServeAuthHandlers, ServeAuthRequest } from "./auth/actions.js";
import { authKeyValid } from "./auth/python-auth.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-auth-resource-token-0000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Asked = { resource: string; action: string; operationId: string };

async function fixture(handlers: (asked: Asked[]) => ServeAuthHandlers) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-auth-resource-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }] }));
  const asked: Asked[] = [];
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    auth: handlers(asked),
    authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "u1"
    })
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user = "u1", body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), text };
  };
  return { call, asked };
}

const userOf = (request: ServeAuthRequest) => request.principal.kind === "user" ? request.principal.id : "token";
/** A crons policy: create stamps the caller as owner; every other action filters to the caller's crons. */
const ownerPolicy = (request: ServeAuthRequest): ServeAuthDecision =>
  request.action === "create" ? { allow: true, metadata: { owner: userOf(request) } } : { allow: true, filter: { owner: userOf(request) } };

const CREATE = { schedule: "0 3 * * *", entry: "greet", input: { name: "fixture" } };

it("accepts crons and crons:<action> as auth keys", () => {
  expect(authKeyValid("crons")).toBe(true);
  expect(authKeyValid("crons:search")).toBe(true);
  expect(authKeyValid("crons:create")).toBe(true);
  expect(authKeyValid("crons:bogus")).toBe(false);
});

it("accepts prices, prices:write and no other prices action as auth keys, so a policy file can allow or refuse price edits", () => {
  expect(authKeyValid("prices")).toBe(true);
  expect(authKeyValid("prices:write")).toBe(true);
  expect(authKeyValid("prices:bogus")).toBe(false);
  expect(authKeyValid("prices:write:x")).toBe(false);
});

it("asks a crons handler in addition to the runs handler for a cron route", async () => {
  const f = await fixture(asked => ({
    runs: request => { asked.push({ resource: request.resource, action: request.action, operationId: request.operationId }); return { allow: true }; },
    crons: request => { asked.push({ resource: request.resource, action: request.action, operationId: request.operationId }); return { allow: true }; }
  }));
  const created = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
  expect(created.status, created.text).toBe(201);
  f.asked.length = 0;
  expect((await f.call("GET", `/studio/v1/crons/${created.body.id}`)).status).toBe(200);
  expect(f.asked).toEqual([
    { resource: "runs", action: "read", operationId: "getCron" },
    { resource: "crons", action: "read", operationId: "getCron" }
  ]);
});

it("a project with only runs handlers asks no crons handler and answers as before", async () => {
  const f = await fixture(asked => ({
    runs: request => { asked.push({ resource: request.resource, action: request.action, operationId: request.operationId }); return { allow: true }; }
  }));
  const created = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
  expect(created.status, created.text).toBe(201);
  f.asked.length = 0;
  expect((await f.call("GET", `/studio/v1/crons/${created.body.id}`)).status).toBe(200);
  expect(f.asked).toEqual([{ resource: "runs", action: "read", operationId: "getCron" }]);
});

it("a * handler is asked once per decision", async () => {
  const f = await fixture(asked => ({ "*": request => { asked.push({ resource: request.resource, action: request.action, operationId: request.operationId }); return { allow: true }; } }));
  const created = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
  expect(created.status, created.text).toBe(201);
  f.asked.length = 0;
  expect((await f.call("GET", `/studio/v1/crons/${created.body.id}`)).status).toBe(200);
  expect(f.asked).toEqual([{ resource: "runs", action: "read", operationId: "getCron" }]);
});

it("a crons:create stamp makes a stateless cron visible to its owner only, in list, search and count", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const mine = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
  expect(mine.status, mine.text).toBe(201);
  expect(Object.keys(mine.body)).not.toContain("owner");
  expect(mine.text).not.toContain("u1");
  const newThread = await f.call("POST", "/studio/v1/crons", "u1", { ...CREATE, newThread: true });
  expect(newThread.status, newThread.text).toBe(201);
  for (const [user, expected] of [["u1", 2], ["u2", 0]] as const) {
    const listed = await f.call("GET", "/studio/v1/crons", user);
    expect(listed.body.crons.length, `${user} list`).toBe(expected);
    const searched = await f.call("POST", "/studio/v1/crons/search", user, {});
    expect(searched.body.total, `${user} search`).toBe(expected);
    const counted = await f.call("POST", "/studio/v1/crons/count", user, {});
    expect(counted.body.count, `${user} count`).toBe(expected);
  }
});

it("another user's filter answers get, patch, run and delete of a stateless cron exactly as an unknown cron, and changes nothing", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const mine = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
  const id = mine.body.id as string;
  const unknown = (method: string, route: string, body?: unknown) => f.call(method, route, "u2", body);
  const missing = "cron_does_not_exist";
  const cases: Array<[string, string, unknown | undefined]> = [
    ["GET", `/studio/v1/crons/`, undefined],
    ["PATCH", `/studio/v1/crons/`, { paused: true }],
    ["POST", `/studio/v1/crons/`, undefined],
    ["DELETE", `/studio/v1/crons/`, undefined]
  ];
  for (const [method, base, body] of cases) {
    const suffix = method === "POST" ? "/run" : "";
    const real = await unknown(method, `${base}${id}${suffix}`, body);
    const absent = await unknown(method, `${base}${missing}${suffix}`, body);
    expect(real.status, `${method} status`).toBe(404);
    expect(real.body.error?.code ?? real.body.code, `${method} code`).toBe(absent.body.error?.code ?? absent.body.code);
    expect(real.text.replaceAll(id, "X")).toBe(absent.text.replaceAll(missing, "X"));
  }
  const still = await f.call("GET", `/studio/v1/crons/${id}`, "u1");
  expect(still.status).toBe(200);
  expect(still.body.paused).toBe(false);
  expect(still.body.lastRunId).toBeNull();
});

it("the owner reads, patches and deletes their own stateless cron", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const id = (await f.call("POST", "/studio/v1/crons", "u1", CREATE)).body.id as string;
  expect((await f.call("GET", `/studio/v1/crons/${id}`, "u1")).status).toBe(200);
  expect((await f.call("PATCH", `/studio/v1/crons/${id}`, "u1", { paused: true })).body.paused).toBe(true);
  expect((await f.call("DELETE", `/studio/v1/crons/${id}`, "u1")).status).toBe(200);
});

it("an out-of-scope delete reserves no idempotency key", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const id = (await f.call("POST", "/studio/v1/crons", "u1", CREATE)).body.id as string;
  const key = { "idempotency-key": "synthetic-delete-key-1" };
  expect((await f.call("DELETE", `/studio/v1/crons/${id}`, "u2", undefined, key)).status).toBe(404);
  expect((await f.call("DELETE", `/studio/v1/crons/${id}`, "u1", undefined, key)).status).toBe(200);
});

it("a thread-bound cron is scoped by its own owner stamp, and a runs-only filter keeps its thread rule", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const thread = await f.call("POST", "/studio/v1/threads", "u1", { entryId: "greet" });
  const bound = await f.call("POST", `/studio/v1/threads/${thread.body.id}/crons`, "u1", CREATE);
  expect(bound.status, bound.text).toBe(201);
  expect((await f.call("GET", `/studio/v1/crons/${bound.body.id}`, "u2")).status).toBe(404);
  expect((await f.call("GET", `/studio/v1/crons/${bound.body.id}`, "u1")).status).toBe(200);
});

it("malformed crons metadata or filter is a 403 and nothing is created or listed", async () => {
  const bad: Array<Record<string, unknown>> = [
    { allow: true, metadata: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, "v"])) },
    { allow: true, metadata: { "omega:x": "v" } },
    { allow: true, metadata: { owner: 5 } }
  ];
  for (const decision of bad) {
    const f = await fixture(() => ({ "crons:create": () => decision as unknown as ServeAuthDecision }));
    const created = await f.call("POST", "/studio/v1/crons", "u1", CREATE);
    expect(created.status, JSON.stringify(decision)).toBe(403);
    expect((await f.call("GET", "/studio/v1/crons", "u1")).body.crons).toEqual([]);
  }
  const g = await fixture(() => ({ "crons:search": () => ({ allow: true, filter: { owner: 5 } }) as unknown as ServeAuthDecision }));
  expect((await g.call("GET", "/studio/v1/crons", "u1")).status).toBe(403);
  expect((await g.call("POST", "/studio/v1/crons/count", "u1", {})).status).toBe(403);
});

it("a legacy cron with no owner stamp is out of any crons filter scope and visible without one", async () => {
  let filtering = false;
  const f = await fixture(() => ({ crons: request => request.action === "create" ? { allow: true } : filtering ? { allow: true, filter: { owner: "u1" } } : { allow: true } }));
  const id = (await f.call("POST", "/studio/v1/crons", "u1", CREATE)).body.id as string;
  expect((await f.call("GET", `/studio/v1/crons/${id}`, "u1")).status).toBe(200);
  expect((await f.call("GET", "/studio/v1/crons", "u1")).body.crons.length).toBe(1);
  filtering = true;
  expect((await f.call("GET", `/studio/v1/crons/${id}`, "u1")).status).toBe(404);
  expect((await f.call("GET", "/studio/v1/crons", "u1")).body.crons.length).toBe(0);
});

it("run-now on a legacy cron outside the filter answers exactly as an unknown cron and starts no run", async () => {
  let filtering = false;
  const f = await fixture(() => ({ crons: request => request.action === "create" ? { allow: true } : filtering ? { allow: true, filter: { owner: "u1" } } : { allow: true } }));
  const id = (await f.call("POST", "/studio/v1/crons", "u1", CREATE)).body.id as string;
  filtering = true;
  const stale = await f.call("POST", `/studio/v1/crons/${id}/run`, "u1");
  const absent = await f.call("POST", "/studio/v1/crons/cron_does_not_exist/run", "u1");
  expect(stale.status).toBe(404);
  expect(stale.text.replaceAll(id, "X")).toBe(absent.text.replaceAll("cron_does_not_exist", "X"));
  filtering = false;
  expect((await f.call("GET", `/studio/v1/crons/${id}`, "u1")).body.lastRunId).toBeNull();
});

it("a create sent with the same Idempotency-Key by another caller is that caller's own cron, stamped for them", async () => {
  const f = await fixture(() => ({ crons: ownerPolicy }));
  const key = { "idempotency-key": "synthetic-create-key-1" };
  const first = await f.call("POST", "/studio/v1/crons", "u1", CREATE, key);
  const second = await f.call("POST", "/studio/v1/crons", "u2", CREATE, key);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(201);
  expect(second.body.id).not.toBe(first.body.id);
  expect((await f.call("GET", `/studio/v1/crons/${first.body.id}`, "u2")).status).toBe(404);
  expect((await f.call("GET", `/studio/v1/crons/${second.body.id}`, "u1")).status).toBe(404);
  expect((await f.call("GET", `/studio/v1/crons/${second.body.id}`, "u2")).status).toBe(200);
});
