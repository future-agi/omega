// Native cron writes through the real front server. Each fixture owns its SQLite file; no scheduler firings.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const CRONS = "/studio/v1/crons";
const CRON = { schedule: "@daily", entry: "greet", input: { name: "fixture" } };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(policy: Pick<AgentServerOptions, "auth" | "authenticate"> = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "cron-idempotency-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const projectPath = path.join(dir, "project");
  await cp(FIXTURE, projectPath, { recursive: true });
  const storePath = path.join(dir, "studio.sqlite");
  const token = mintServeToken();
  const start = () => startAgentServer({ projectPath, storePath, port: 0, token, ...policy,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  let server = await start();
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, key?: string, credential = token) => {
    const response = await fetch(server.url + route, { method,
      headers: { authorization: `Bearer ${credential}`, ...(key === undefined ? {} : { "idempotency-key": key }),
        ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json(), location: response.headers.get("location") };
  };
  return { call, restart: async () => { await server.close(); server = await start(); },
    sql: (statement: string) => { const db = new DatabaseSync(storePath); try { db.exec(statement); } finally { db.close(); } } };
}

it.each([false, true])("replays the original 201 and Location after restart (thread-bound=%s)", async threadBound => {
  const f = await fixture();
  let route = CRONS;
  let threadId: string | null = null;
  if (threadBound) {
    const thread = await f.call("POST", "/studio/v1/threads", { entryId: "greet" });
    expect(thread.status).toBe(201);
    threadId = thread.body.id;
    route = `/studio/v1/threads/${threadId}/crons`;
  }
  const first = await f.call("POST", route, CRON, "create");
  expect(first.status).toBe(201);
  expect(first.body).toMatchObject({ id: expect.any(String), threadId, paused: false });
  const item = `${CRONS}/${first.body.id}`;
  expect(first.location).toBe(item);
  // Reconstructing a response from today's cron row would return the wrong body.
  const paused = await f.call("PATCH", item, { paused: true });
  expect(paused.body.paused).toBe(true);
  await f.restart();
  expect(await f.call("POST", route, CRON, "create")).toEqual(first);
  const conflict = await f.call("POST", route, { ...CRON, input: { name: "changed" } }, "create");
  expect(conflict).toMatchObject({ status: 422, body: { error: { code: "idempotency_conflict" } } });
  expect((await f.call("GET", CRONS)).body.crons).toEqual([paused.body]);
}, 60_000);

it("replays a keyed delete after restart, but not for a different cron", async () => {
  const f = await fixture();
  const first = await f.call("POST", CRONS, CRON);
  const other = await f.call("POST", CRONS, CRON);
  expect([first.status, other.status]).toEqual([201, 201]);
  const item = `${CRONS}/${first.body.id}`;
  const removed = await f.call("DELETE", item, undefined, "delete");
  expect(removed).toMatchObject({ status: 200, body: { id: first.body.id, deleted: true } });
  await f.restart();
  expect(await f.call("DELETE", item, undefined, "delete")).toEqual(removed);
  expect((await f.call("GET", item)).status).toBe(404);
  expect(await f.call("DELETE", `${CRONS}/${other.body.id}`, undefined, "delete"))
    .toMatchObject({ status: 422, body: { error: { code: "idempotency_conflict" } } });
  expect((await f.call("GET", CRONS)).body.crons).toEqual([other.body]);
}, 60_000);

it("returns 409 for a matching pending write without creating another cron", async () => {
  const f = await fixture();
  const first = await f.call("POST", CRONS, CRON, "original");
  expect(first.status).toBe(201);
  // Use the real fingerprint for this request; only the second key's in-flight state is simulated.
  f.sql(`INSERT INTO studio_write_keys (key, fingerprint, created_at, expires_at)
    SELECT 'pending', fingerprint, created_at, expires_at FROM studio_write_keys WHERE key = 'original'`);
  expect(await f.call("POST", CRONS, CRON, "pending"))
    .toMatchObject({ status: 409, body: { error: { code: "idempotency_in_flight" } } });
  expect((await f.call("GET", CRONS)).body.crons).toEqual([first.body]);
}, 60_000);

it.each(["POST", "DELETE"])("rolls back %s and frees its key when recording the response fails", async method => {
  const f = await fixture();
  const existing = method === "DELETE" ? await f.call("POST", CRONS, CRON) : undefined;
  if (existing) expect(existing.status).toBe(201);
  const write = () => existing ? f.call("DELETE", `${CRONS}/${existing.body.id}`, undefined, "fault") : f.call("POST", CRONS, CRON, "fault");
  f.sql(`CREATE TRIGGER refuse_answer BEFORE UPDATE OF body_json ON studio_write_keys
    BEGIN SELECT RAISE(ABORT, 'fixture refuses the write answer'); END`);
  expect((await write()).status).toBe(500);
  expect((await f.call("GET", CRONS)).body.crons).toEqual(existing ? [existing.body] : []);
  f.sql("DROP TRIGGER refuse_answer");
  const retried = await write();
  expect(retried.status).toBe(existing ? 200 : 201);
  expect((await f.call("GET", CRONS)).body.crons).toEqual(existing ? [] : [retried.body]);
}, 60_000);

it("authenticates and authorizes retries and scopes each user's key independently", async () => {
  let revoked = false;
  const f = await fixture({
    authenticate: ({ headers }) => {
      const id = headers.authorization === "Bearer alice" ? "alice" : headers.authorization === "Bearer bob" ? "bob" : null;
      return id === null ? null : { kind: "user", id };
    },
    auth: { "runs:create": () => revoked ? { allow: false, status: 403, reason: "Permission revoked." } : { allow: true } }
  });
  const create = (user: string) => f.call("POST", CRONS, CRON, "shared", user);
  const alice = await create("alice");
  expect(alice.status).toBe(201);
  expect((await create("unknown")).status).toBe(401);
  revoked = true;
  expect((await create("alice")).status).toBe(403);
  revoked = false;
  const bob = await create("bob");
  expect(bob.status).toBe(201);
  expect(bob.body.id).not.toBe(alice.body.id);
  expect(await create("alice")).toEqual(alice);
  expect(await create("bob")).toEqual(bob);
  expect((await f.call("GET", CRONS, undefined, undefined, "alice")).body.crons).toHaveLength(2);
}, 60_000);

it("keeps unkeyed creates independent and repeated unkeyed deletes return 404", async () => {
  const f = await fixture();
  const first = await f.call("POST", CRONS, CRON);
  const second = await f.call("POST", CRONS, CRON);
  expect([first.status, second.status]).toEqual([201, 201]);
  expect(second.body.id).not.toBe(first.body.id);
  const item = `${CRONS}/${first.body.id}`;
  expect((await f.call("DELETE", item)).status).toBe(200);
  expect((await f.call("DELETE", item)).status).toBe(404);
  expect((await f.call("GET", CRONS)).body.crons).toEqual([second.body]);
}, 60_000);

it("refuses reserved key forms on keyed cron writes from a deployment token, creating and deleting nothing", async () => {
  const f = await fixture();
  const kept = await f.call("POST", CRONS, CRON);
  expect(kept.status).toBe(201);
  for (const key of [`p.v1.${"a".repeat(64)}.${"b".repeat(64)}`, `batch-${"c".repeat(64)}-0`]) {
    expect(await f.call("POST", CRONS, CRON, key)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect(await f.call("DELETE", `${CRONS}/${kept.body.id}`, undefined, key)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
  }
  expect((await f.call("GET", CRONS)).body.crons).toEqual([kept.body]);
}, 60_000);
