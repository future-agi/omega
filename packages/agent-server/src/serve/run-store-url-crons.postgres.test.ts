// `omega serve --run-store-url`: crons work on Postgres. A cron's schedule, its firings and their cleanup are rows in the
// run store's database, so a second server on the same URL lists, fires, pauses and deletes the same crons, and one
// scheduled time fires once however many servers run the loop. Each behaviour has one server act and another read. The
// loop's clock is the test's, so a scheduled time passes when the test says it does. Runs only when
// OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { mintRevisionControlCredential, mintServeToken, revisionControlDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const DEPLOYMENT = "crons-run-store-url-fixture";
const T0 = Date.parse("2026-11-12T10:00:30.000Z");
const at = (minute: number, second = 5) => Date.parse(`2026-11-12T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`);
const slot = (minute: number) => `2026-11-12T10:${String(minute).padStart(2, "0")}:00.000Z`;
const GREET = { schedule: "* * * * *", entry: "greet", input: { name: "Ada" } };
const handles: AgentServerHandle[] = [];
const cleanups: Array<() => void | Promise<unknown>> = [];
let dir: string;

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
function pool(): Pool {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  const made = new PgPool({ connectionString: url, max: 3, options: `-c search_path=${SCHEMA}` });
  cleanups.push(() => made.end());
  return made;
}
async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as unknown as { dropPostgresStudioRunStoreSchema(url: string, schema: string): Promise<void> };
  await testing.dropPostgresStudioRunStoreSchema(url!, SCHEMA);
}
// The serving port is chosen first: the managed wrapper does not expose its serving handle.
async function servingPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", () => resolve()); });
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-crons-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

/** A server on the shared URL with its own SQLite file and its own cron clock. */
async function serve(clock: { now: number }, extra: Partial<AgentServerOptions> = {}) {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({
    projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url!, crons: { clock: () => clock.now, tickMs: 25 }, ...extra
  } as AgentServerOptions);
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${handle.url}${route}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
    });
    return { status: response.status, body: await response.json() as any };
  };
  return { handle, token, call, client: new StudioClient({ baseUrl: handle.url, token }) };
}
type Served = Awaited<ReturnType<typeof serve>>;

const firings = async (db: Pool, cronId: string) =>
  (await db.query("SELECT scheduled_at, state, run_id, reason FROM studio_cron_firings WHERE cron_id = $1 ORDER BY scheduled_at", [cronId])).rows;
const count = async (db: Pool, table: string) => Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n);
const cronOf = (server: Served, id: string) => server.call("GET", `/studio/v1/crons/${id}`);

describe.skipIf(url === undefined || url === "")("crons on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a cron created on a URL is listed and fires on another server", async () => {
    // Server a's clock never reaches the scheduled time, so only server b can fire it.
    const early = { now: T0 }, late = { now: T0 };
    const a = await serve(early), b = await serve(late);
    const db = pool();
    const created = await a.call("POST", "/studio/v1/crons", GREET);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ schedule: "* * * * *", entry: "greet", paused: false, nextRunAt: slot(1) });
    const id: string = created.body.id;

    // The cron is a row in Postgres, listed and read the same on the other server.
    expect(await count(db, "studio_crons")).toBe(1);
    expect((await b.call("GET", "/studio/v1/crons")).body.crons.map((cron: { id: string }) => cron.id)).toEqual([id]);
    expect((await cronOf(b, id)).body).toEqual(created.body);
    expect((await b.call("POST", "/studio/v1/crons/count", {})).body).toEqual({ count: 1 });

    late.now = at(1);
    const fired = await until(() => cronOf(b, id), (r) => typeof r.body.lastRunId === "string", "the firing on the other server");
    expect(fired.body).toMatchObject({ lastRunAt: slot(1), nextRunAt: slot(2), lastSkippedAt: null });
    const runId: string = fired.body.lastRunId;

    // The run it started is in Postgres, seen by both servers, and the firing is recorded as started with it.
    await until(() => b.call("GET", `/studio/v1/runs/${runId}`), (r) => r.body.status === "succeeded", "the run to finish");
    expect((await a.call("GET", `/studio/v1/runs/${runId}`)).body).toMatchObject({ id: runId, status: "succeeded" });
    expect((await db.query("SELECT status FROM studio_runs WHERE id = $1", [runId])).rows).toEqual([{ status: "succeeded" }]);
    expect(await firings(db, id)).toEqual([{ scheduled_at: slot(1), state: "started", run_id: runId, reason: null }]);
    expect((await cronOf(a, id)).body).toMatchObject({ lastRunId: runId, lastRunAt: slot(1) });
    expect(await count(db, "studio_cron_firings")).toBe(1);
  }, 120_000);

  it("two servers on one URL fire a cron slot exactly once", async () => {
    const time = { now: T0 };
    const a = await serve(time), b = await serve(time);
    const db = pool();
    const created = await a.call("POST", "/studio/v1/crons", GREET);
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    // Both loops tick every 25 ms over the same slot: each of four slots is claimed by exactly one of them.
    for (const minute of [1, 2, 3, 4]) {
      time.now = at(minute);
      await until(() => firings(db, id), (rows) => rows.length === minute && rows.every((row) => row.state === "started"), `slot ${String(minute)} to be fired`);
    }
    await pause(400);
    const rows = await firings(db, id);
    expect(rows.map((row) => row.scheduled_at)).toEqual([slot(1), slot(2), slot(3), slot(4)]);
    expect(new Set(rows.map((row) => row.run_id)).size).toBe(4);
    // One run per slot: no slot started a second run, whichever server claimed it.
    expect(await count(db, "studio_runs")).toBe(4);
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_idempotency WHERE key LIKE $1", [`omega-cron.${id}.%`])).rows[0]?.n)).toBe(4);
    for (const server of [a, b]) expect((await cronOf(server, id)).body).toMatchObject({ lastRunAt: slot(4), nextRunAt: slot(5), lastSkippedAt: null });
  }, 120_000);

  it("a thread-bound cron on a URL runs on that Postgres thread", async () => {
    const early = { now: T0 }, late = { now: T0 };
    const a = await serve(early), b = await serve(late);
    const db = pool();
    const thread = await a.client.createThread({ name: "bound" });
    const created = await a.call("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/crons`, { schedule: "* * * * *", entry: "greet", input: { name: "Bea" } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ threadId: thread.id, entry: "greet" });
    const id: string = created.body.id;
    expect((await db.query("SELECT thread_id FROM studio_crons WHERE id = $1", [id])).rows).toEqual([{ thread_id: thread.id }]);
    // A thread that is not in Postgres takes no cron.
    expect((await b.call("POST", "/studio/v1/threads/thread-missing/crons", { schedule: "* * * * *", entry: "greet", input: {} })).status).toBe(404);
    expect(await count(db, "studio_crons")).toBe(1);

    late.now = at(1);
    const fired = await until(() => cronOf(b, id), (r) => typeof r.body.lastRunId === "string", "the thread cron to fire on the other server");
    const runId: string = fired.body.lastRunId;
    await until(() => a.call("GET", `/studio/v1/runs/${runId}`), (r) => r.body.status === "succeeded", "the run on the thread to finish");
    expect((await a.call("GET", `/studio/v1/runs/${runId}`)).body).toMatchObject({ id: runId, threadId: thread.id });
    expect((await db.query("SELECT thread_id FROM studio_run_links WHERE run_id = $1", [runId])).rows).toEqual([{ thread_id: thread.id }]);
    expect((await b.client.getThread(thread.id)).id).toBe(thread.id);

    // The cron goes with its thread, on every server.
    expect((await b.call("DELETE", `/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status).toBe(200);
    for (const server of [a, b]) expect((await cronOf(server, id)).status).toBe(404);
    expect(await count(db, "studio_crons")).toBe(0);
  }, 120_000);

  it("a deleted cron on a URL stops firing on every server", async () => {
    const time = { now: T0 };
    const a = await serve(time), b = await serve(time);
    const db = pool();
    const created = await a.call("POST", "/studio/v1/crons", GREET);
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    time.now = at(1);
    await until(() => firings(db, id), (rows) => rows.length === 1 && rows[0]!.state === "started", "the first slot to fire");

    const deleted = await b.call("DELETE", `/studio/v1/crons/${id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ id, deleted: true });
    expect((await b.call("DELETE", `/studio/v1/crons/${id}`)).status).toBe(404);
    for (const server of [a, b]) {
      expect((await cronOf(server, id)).status).toBe(404);
      expect((await server.call("GET", "/studio/v1/crons")).body.crons).toEqual([]);
    }
    // Two more slots pass while both loops run: nothing fires.
    time.now = at(2);
    await pause(500);
    time.now = at(3);
    await pause(500);
    expect(await firings(db, id)).toHaveLength(1);
    expect(await count(db, "studio_crons")).toBe(0);
    expect(await count(db, "studio_runs")).toBe(1);
  }, 120_000);

  it("a pause made on one server holds the cron on the other and a resume fires it again", async () => {
    const time = { now: T0 };
    const a = await serve(time), b = await serve(time);
    const db = pool();
    const created = await a.call("POST", "/studio/v1/crons", GREET);
    const id: string = created.body.id;
    const paused = await b.call("PATCH", `/studio/v1/crons/${id}`, { paused: true });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ paused: true, nextRunAt: null });
    expect((await cronOf(a, id)).body).toMatchObject({ paused: true, nextRunAt: null });
    time.now = at(1);
    await pause(500);
    expect(await firings(db, id)).toEqual([]);
    // The resume skips the slot the pause missed and fires the next one.
    expect((await a.call("PATCH", `/studio/v1/crons/${id}`, { paused: false })).body).toMatchObject({ paused: false, nextRunAt: slot(2), lastSkippedAt: slot(1) });
    time.now = at(2);
    await until(() => firings(db, id), (rows) => rows.length === 1 && rows[0]!.state === "started", "the resumed cron to fire");
    expect((await cronOf(b, id)).body).toMatchObject({ lastRunAt: slot(2), lastSkippedAt: slot(1) });
  }, 120_000);

  it("a cron that starts a fresh thread per firing deletes it in Postgres once its run completes", async () => {
    const early = { now: T0 }, late = { now: T0 };
    const a = await serve(early), b = await serve(late);
    const db = pool();
    const created = await a.call("POST", "/studio/v1/crons", { ...GREET, newThread: true, onRunCompleted: "delete" });
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    late.now = at(1);
    const fired = await until(() => cronOf(a, id), (r) => typeof r.body.lastRunId === "string", "the firing");
    const rows = await until(() => db.query("SELECT cleaned_at, cleanup_thread_id FROM studio_cron_firings WHERE cron_id = $1", [id]).then((r) => r.rows),
      (found) => found.length === 1 && typeof found[0]!.cleaned_at === "string", "the fresh thread to be cleaned up");
    expect(typeof rows[0]!.cleanup_thread_id).toBe("string");
    // The thread and its run are gone from Postgres on both servers; the firing record stays.
    expect((await a.client.listThreads()).threads).toEqual([]);
    expect((await b.call("GET", `/studio/v1/runs/${fired.body.lastRunId}`)).status).toBe(404);
    expect(await count(db, "studio_threads")).toBe(0);
    expect(await count(db, "studio_cron_firings")).toBe(1);
  }, 120_000);

  it("a managed revision whose lease is gone fires no cron", async () => {
    const time = { now: T0 }, frozen = { now: T0 };
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "managed-crons.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, crons: { clock: () => time.now, tickMs: 25 },
      env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential),
        OMEGA_DEPLOY_REVISION_DIGEST: `sha256:${"a".repeat(64)}` },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const base = `http://127.0.0.1:${port}`;
    const call = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${base}${route}`, {
        method, headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
      });
      return { status: response.status, body: await response.json() as any };
    };
    // Another server only reads: its clock stays before the first scheduled time.
    const reader = await serve(frozen);
    const db = pool();
    const created = await call("POST", "/studio/v1/crons", GREET);
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    expect((await cronOf(reader, id)).body).toMatchObject({ nextRunAt: slot(1), lastRunId: null });

    // While it holds the admission, the managed revision fires the cron.
    time.now = at(1);
    await until(() => firings(db, id), (rows) => rows.length === 1 && rows[0]!.state === "started", "the managed revision to fire the first slot");
    expect((await db.query("SELECT owner_runtime FROM studio_cron_firings WHERE cron_id = $1", [id])).rows[0]?.owner_runtime).not.toBeNull();

    // Its lease ends: the next slots fire nothing and the cron keeps its time for a server that holds the admission.
    await db.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE deployment_id = $1", [DEPLOYMENT]);
    time.now = at(2);
    await pause(1_000);
    time.now = at(3);
    await pause(500);
    expect(await firings(db, id)).toHaveLength(1);
    expect(await count(db, "studio_runs")).toBe(1);
    expect((await db.query("SELECT next_run_at FROM studio_crons WHERE id = $1", [id])).rows).toEqual([{ next_run_at: slot(2) }]);
    expect((await cronOf(reader, id)).body).toMatchObject({ lastRunAt: slot(1), nextRunAt: slot(2) });
  }, 180_000);
});
