// One cron's routes apply the auth decision like the cron list: a returned filter is never dropped.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import type { ServeAuthHandlers } from "./auth/actions.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-cron-one-scope-deployment-token-000000000";
const CRON = { schedule: "@daily", entry: "greet", input: { name: "fixture" } };
const ITEM_OPS = ["getCron", "updateCron", "deleteCron", "runCron"];
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-one-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }]
  }));
  // Every item operation returns the same owner filter as the list does, except user "plain", which gets a plain allow.
  const auth: ServeAuthHandlers = { "*": request => {
    const user = request.principal.kind === "user" ? request.principal.id : "token";
    if (request.operationId === "createThread") return { allow: true, metadata: { owner: user } };
    if (request.operationId === "listCrons" || ITEM_OPS.includes(request.operationId)) {
      return user === "plain" ? { allow: true } : { allow: true, filter: { owner: user } };
    }
    return { allow: true };
  } };
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" },
    auth, authenticate: ({ headers }: { headers: Readonly<Record<string, unknown>> }) => ({
      kind: "user" as const, id: typeof headers["x-fixture-user"] === "string" ? headers["x-fixture-user"] : "u1"
    })
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    const headers = Object.fromEntries([...response.headers].filter(([name]) => !["date", "x-request-id", "content-length"].includes(name)));
    return { status: response.status, text, headers, body: JSON.parse(text) };
  };
  const thread = async (user: string) => (await call("POST", "/studio/v1/threads", user, { entryId: "greet" })).body.id as string;
  const cron = async (user: string, threadId?: string) => {
    const response = await call("POST", threadId === undefined ? "/studio/v1/crons" : `/studio/v1/threads/${threadId}/crons`, user, CRON);
    expect(response.status).toBe(201);
    return response.body as { id: string };
  };
  return { call, thread, cron };
}

type Reply = { status: number; text: string; headers: Record<string, string> };
/** The reply with the cron id masked, so a hidden cron and a missing one can be compared byte for byte. */
const masked = (reply: Reply, id: string) => ({ status: reply.status, text: reply.text.split(id).join("<id>"), headers: reply.headers });

const ROUTES = (id: string) => [["GET", `/studio/v1/crons/${id}`, undefined], ["PATCH", `/studio/v1/crons/${id}`, { paused: true }],
  ["POST", `/studio/v1/crons/${id}/run`, {}], ["DELETE", `/studio/v1/crons/${id}`, undefined]] as const;

for (const kind of ["stateless", "thread-bound"] as const) {
  it(`answers another user's ${kind} cron as an unknown cron on all four routes, changing nothing`, async () => {
    const f = await fixture();
    const owner = await f.cron("u1", kind === "stateless" ? undefined : await f.thread("u1"));
    const before = await f.call("GET", `/studio/v1/crons/${owner.id}`, "plain");
    for (const [index, [method, route, body]] of ROUTES(owner.id).entries()) {
      const hidden = await f.call(method, route, "u2", body);
      const missingId = "cron_missing";
      const missing = await f.call(method, route.replace(owner.id, missingId), "u2", body);
      expect(hidden.status, ITEM_OPS[index]).toBe(404);
      expect(masked(hidden, owner.id)).toEqual(masked(missing, missingId));
    }
    expect(await f.call("GET", `/studio/v1/crons/${owner.id}`, "plain")).toMatchObject({ status: 200, body: before.body });
    expect((await f.call("GET", "/studio/v1/runs", "plain")).body.runs).toEqual([]);
  }, 60_000);
}

it("keeps all four routes working for the owner of a thread-bound cron", async () => {
  const f = await fixture();
  const owned = await f.cron("u1", await f.thread("u1"));
  const route = `/studio/v1/crons/${owned.id}`;
  expect((await f.call("GET", route, "u1")).status).toBe(200);
  expect((await f.call("PATCH", route, "u1", { paused: true })).body.paused).toBe(true);
  expect((await f.call("POST", `${route}/run`, "u1", {})).status).toBe(202);
  expect((await f.call("DELETE", route, "u1")).body).toEqual({ id: owned.id, deleted: true });
});

it("leaves a plain allow unchanged for a stateless cron", async () => {
  const f = await fixture();
  const route = `/studio/v1/crons/${(await f.cron("u1")).id}`;
  expect((await f.call("GET", route, "plain")).status).toBe(200);
  expect((await f.call("DELETE", route, "plain")).status).toBe(200);
});

it("reserves no idempotency key when the one-cron answer is a 404", async () => {
  const f = await fixture();
  const route = `/studio/v1/crons/${(await f.cron("u1", await f.thread("u1"))).id}`;
  const key = { "idempotency-key": "one-cron-scope-key-1" };
  expect((await f.call("DELETE", route, "u2", undefined, key)).status).toBe(404);
  const deleted = await f.call("DELETE", route, "plain", undefined, key);
  expect(deleted.status).toBe(200);
  expect(deleted.headers["idempotent-replayed"]).toBeUndefined();
});

it("answers a hidden cron and a missing id alike for a body the route would refuse, and still refuses it for the owner", async () => {
  const f = await fixture();
  const owner = await f.cron("u1", await f.thread("u1"));
  const cases = [["PATCH", (id: string) => `/studio/v1/crons/${id}`, { paused: "yes" }], ["PATCH", (id: string) => `/studio/v1/crons/${id}`, { nothing: 1 }],
    ["POST", (id: string) => `/studio/v1/crons/${id}/run`, { extra: 1 }], ["POST", (id: string) => `/studio/v1/crons/${id}/run`, [1]]] as const;
  for (const [method, route, body] of cases) {
    const hidden = await f.call(method, route(owner.id), "u2", body);
    const missing = await f.call(method, route("cron_missing"), "u2", body);
    expect(hidden.status, `${method} ${route("x")}`).toBe(404);
    expect(masked(hidden, owner.id)).toEqual(masked(missing, "cron_missing"));
    // The owner still gets the body refusal on its own cron.
    expect((await f.call(method, route(owner.id), "u1", body)).status).toBe(400);
  }
});

it("reserves no key and starts no run for a hidden PATCH or run", async () => {
  const f = await fixture();
  const owned = await f.cron("u1", await f.thread("u1"));
  const route = `/studio/v1/crons/${owned.id}`;
  for (const [method, path, body] of [["PATCH", route, { paused: true }], ["POST", `${route}/run`, {}]] as const) {
    const key = { "idempotency-key": `one-cron-scope-${method}` };
    expect((await f.call(method, path, "u2", body, key)).status).toBe(404);
    const owner = await f.call(method, path, "u1", body, key);
    expect(owner.status, method).toBeLessThan(300);
    expect(owner.headers["idempotent-replayed"]).toBeUndefined();
  }
  // The hidden attempts started no run beyond the owner's one manual run and changed nothing the owner did not.
  expect((await f.call("GET", "/studio/v1/runs", "plain")).body.runs).toHaveLength(1);
  expect((await f.call("GET", route, "plain")).body.paused).toBe(true);
});
