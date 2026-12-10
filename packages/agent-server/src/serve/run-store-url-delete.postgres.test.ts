// `omega serve --run-store-url`: thread delete, thread prune and run delete act on Postgres, so a second server on the
// same URL sees the result. Two servers with their own SQLite files share one database; each behaviour has one server
// act and the other read. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { parseStudioMaskKey, studioSharedMaskScope } from "@omega/studio";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import { mintRevisionControlCredential, mintServeToken, revisionControlDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const DEPLOYMENT = "delete-run-store-url-fixture";
const NOW = "2026-01-01T00:00:00.000Z";
const handles: AgentServerHandle[] = [];
const cleanups: Array<() => void | Promise<unknown>> = [];
let dir: string;

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void>; connect(): Promise<{ query(text: string, values?: unknown[]): Promise<unknown>; release(): void }> };
/**
 * The mask scope a server of `deployment` holding this test run's key writes on each run it executes (agent-server.ts: an
 * unmanaged server's deployment is "serve"): a planted run is stamped with it, as a real server of the deployment stamps its runs.
 */
const plantedScope = (deployment = "serve") => studioSharedMaskScope(parseStudioMaskKey(process.env.OMEGA_RUN_STORE_MASK_KEY ?? ""), deployment);

function pool(): Pool {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  const made = new PgPool({ connectionString: url, max: 3, options: `-c search_path=${SCHEMA}` });
  cleanups.push(() => made.end());
  return made;
}
async function testing() {
  return await import("@omega/studio/testing") as Record<string, unknown>;
}
async function dropSchema(): Promise<void> {
  await ((await testing()).dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-delete-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

async function serve() {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  const call = (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${handle.url}${route}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000)
  });
  return { handle, token, call, client: new StudioClient({ baseUrl: handle.url, token }) };
}
type Served = Awaited<ReturnType<typeof serve>>;

/** The rows Postgres holds for these runs, per table that the delete must clear. */
async function runRows(db: Pool, runIds: readonly string[]) {
  const count = async (table: string, column: string) => Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ANY($1)`, [runIds])).rows[0]?.n);
  return {
    runs: await count("studio_runs", "id"), events: await count("studio_run_events", "run_id"), links: await count("studio_run_links", "run_id"),
    core: await count("omega_workflow_runs", "id"), notices: await count("studio_run_notices", "run_id"),
    graphs: await count("studio_run_graphs", "run_id"), lineage: await count("studio_run_lineage", "run_id")
  };
}
const NONE = { runs: 0, events: 0, links: 0, core: 0, notices: 0, graphs: 0, lineage: 0 };

async function threadWithRuns(a: Served, key?: string) {
  const thread = await a.client.createThread({ name: "to-delete" }, key);
  const first = await a.client.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
  const second = await a.client.runOnThread(thread.id, { entry: "greet", input: { name: "Bea" } });
  expect([first.status, second.status]).toEqual(["succeeded", "succeeded"]);
  return { thread, runIds: [first.id, second.id].sort() };
}

describe.skipIf(url === undefined || url === "")("thread delete, thread prune and run delete on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a thread deleted on a URL is gone on another server and its id is refused by a create", async () => {
    const a = await serve(), b = await serve();
    const { thread, runIds } = await threadWithRuns(a, "key-delete-thread-1");
    const db = pool();
    expect((await runRows(db, runIds)).runs).toBe(2);
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_idempotency WHERE resource_id = $1", [thread.id])).rows[0]?.n)).toBe(1);

    const deleted = await b.call("DELETE", `/studio/v1/threads/${encodeURIComponent(thread.id)}`);
    expect(deleted.status).toBe(200);
    const body = await deleted.json() as { threadId: string; deletedRunIds: string[] };
    expect(body.threadId).toBe(thread.id);
    expect([...body.deletedRunIds].sort()).toEqual(runIds);

    // Gone on both servers, runs with it.
    for (const server of [a, b]) {
      expect((await server.call("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status).toBe(404);
      expect((await server.client.listThreads()).threads.map((item) => item.id)).not.toContain(thread.id);
      expect((await server.call("GET", `/studio/v1/runs/${runIds[0]}`)).status).toBe(404);
    }
    expect(await runRows(db, runIds)).toEqual(NONE);
    // The idempotency key of the thread is forgotten and its id is recorded as deleted, in Postgres.
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_idempotency WHERE resource_id = $1", [thread.id])).rows[0]?.n)).toBe(0);
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_deleted_thread_ids WHERE thread_id = $1", [thread.id])).rows[0]?.n)).toBe(1);
    // Neither server hands the id out again.
    for (const server of [a, b]) expect((await server.call("POST", "/studio/v1/threads", { threadId: thread.id })).status).toBe(409);
  });

  it("a thread delete on a URL is one transaction: a failure part way leaves the thread and its runs whole", async () => {
    const a = await serve();
    const { thread, runIds } = await threadWithRuns(a);
    const db = pool();
    // The thread row is the last thing the delete removes: a failure there must undo the run, event and link deletes before it.
    await db.query(`CREATE FUNCTION refuse_thread_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db.query("CREATE TRIGGER refuse_thread_delete BEFORE DELETE ON studio_threads FOR EACH ROW EXECUTE FUNCTION refuse_thread_delete()");
    const failed = await a.call("DELETE", `/studio/v1/threads/${encodeURIComponent(thread.id)}`);
    // The delete ran and failed (it is not refused up front as unsupported).
    expect(failed.status).not.toBe(501);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect((await runRows(db, runIds)).runs).toBe(2);
    expect((await runRows(db, runIds)).events).toBeGreaterThan(0);
    expect((await runRows(db, runIds)).links).toBe(2);
    expect((await runRows(db, runIds)).core).toBe(2);
    expect((await a.call("GET", `/studio/v1/threads/${encodeURIComponent(thread.id)}`)).status).toBe(200);
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_deleted_thread_ids WHERE thread_id = $1", [thread.id])).rows[0]?.n)).toBe(0);
  });

  it("thread prune on a URL removes the threads it selects on every server", async () => {
    const a = await serve(), b = await serve();
    const first = await threadWithRuns(a), second = await threadWithRuns(a), kept = await threadWithRuns(a);
    const db = pool();
    const pruned = await b.call("POST", "/studio/v1/threads/prune", { threadIds: [first.thread.id, second.thread.id, "thread-missing"], strategy: "delete" });
    expect(pruned.status).toBe(200);
    const result = await pruned.json() as { deleted: Array<{ threadId: string }>; skipped: Array<{ threadId: string; code: string }>; prunedCount: number };
    expect(result.deleted.map((item) => item.threadId).sort()).toEqual([first.thread.id, second.thread.id].sort());
    expect(result.skipped).toEqual([{ threadId: "thread-missing", code: "thread_not_found" }]);
    expect(result.prunedCount).toBe(2);
    for (const server of [a, b]) {
      expect((await server.client.listThreads()).threads.map((item) => item.id)).toEqual([kept.thread.id]);
    }
    expect(await runRows(db, [...first.runIds, ...second.runIds])).toEqual(NONE);
    expect((await runRows(db, kept.runIds)).runs).toBe(2);
  });

  it("thread prune with keep_latest on a URL keeps every thread and every run, as it does when core's records are not in the file", async () => {
    const a = await serve(), b = await serve();
    const { thread, runIds } = await threadWithRuns(a);
    const answer = await b.call("POST", "/studio/v1/threads/prune", { threadIds: [thread.id], strategy: "keep_latest" });
    expect(answer.status).toBe(200);
    const result = await answer.json() as { deleted: unknown[]; pruned: Array<{ threadId: string; deletedRunIds: string[] }> };
    expect(result.deleted).toEqual([]);
    expect(result.pruned.map((item) => item.threadId)).toEqual([thread.id]);
    expect(result.pruned[0]!.deletedRunIds).toEqual([]);
    expect((await runRows(pool(), runIds)).runs).toBe(2);
  });

  it("a finished run deleted on a URL is gone on another server; a running run is refused", async () => {
    const a = await serve(), b = await serve();
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    expect(finished.status).toBe("succeeded");
    const db = pool();
    const planted = await plantRun("run_planted_running", "running");
    expect((await runRows(db, [finished.id])).runs).toBe(1);
    // On a URL a run's graph and lineage are rows in Postgres too (fork and thread copy write them there): the delete clears them.
    await db.query("INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at) VALUES ($1, 'greet', 1, 'f', '[]', '2026-11-21T00:00:00.000Z') ON CONFLICT (run_id) DO NOTHING", [finished.id]);
    await db.query("INSERT INTO studio_run_lineage (run_id, relation, parent_run_id, root_run_id, edited_json, inherited_json, created_at) VALUES ($1, 'fork', 'run_parent_synthetic', 'run_parent_synthetic', '{}', '[]', '2026-11-21T00:00:00.000Z')", [finished.id]);
    expect(await runRows(db, [finished.id])).toMatchObject({ graphs: 1, lineage: 1 });

    const deleted = await b.call("DELETE", `/studio/v1/runs/${finished.id}`, undefined, { "idempotency-key": "key-delete-run-1" });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: finished.id });
    for (const server of [a, b]) expect((await server.call("GET", `/studio/v1/runs/${finished.id}`)).status).toBe(404);
    expect(await runRows(db, [finished.id])).toEqual(NONE);

    // A run another server is executing is refused on both, and nothing of it is removed.
    for (const server of [a, b]) {
      const refused = await server.call("DELETE", `/studio/v1/runs/${planted}`);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "run_not_deletable" } });
    }
    expect((await runRows(db, [planted])).runs).toBe(1);
    expect((await runRows(db, [planted])).links).toBe(1);
  });

  it("a run delete on a URL is one transaction: a failure part way leaves the run, its events and its links whole", async () => {
    const a = await serve();
    const finished = await a.client.run({ entry: "greet", input: { name: "Ada" } });
    const db = pool();
    await db.query(`CREATE FUNCTION refuse_run_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db.query("CREATE TRIGGER refuse_run_delete BEFORE DELETE ON studio_runs FOR EACH ROW EXECUTE FUNCTION refuse_run_delete()");
    const failed = await a.call("DELETE", `/studio/v1/runs/${finished.id}`);
    expect(failed.status).not.toBe(501);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const rows = await runRows(db, [finished.id]);
    expect(rows.runs).toBe(1);
    expect(rows.events).toBeGreaterThan(0);
    expect(rows.core).toBe(1);
    expect((await a.call("GET", `/studio/v1/runs/${finished.id}`)).status).toBe(200);
  });

  /** A run another server owns and executes (its owner is a live process other than this one): in Postgres only, linked to its own thread. */
  async function plantRun(runId: string, status: "running" | "queued", threadId?: string, deployment?: string): Promise<string> {
    const seed = await (await testing()).createPostgresStudioRunStore as unknown as (url: string) => Promise<{
      index: { start(start: unknown, owner: unknown): Promise<void>; queue(run: unknown): Promise<void> };
      threads: { create(row: unknown): Promise<unknown>; link(link: unknown): Promise<void> }; close(): Promise<void>;
    }>;
    const store = await seed(url!);
    try {
      const start = { id: runId, workflowId: "greet", traceId: "", executionId: runId, createdAt: NOW, startedAt: NOW,
        workflow: { id: "greet", name: "Greet", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: { name: "Ada" } }, steps: [], checkpoints: [] };
      if (status === "running") await store.index.start(start, { pid: process.ppid, server: "other-server", attempt: `attempt_${runId}` });
      else await store.index.queue(start);
      let thread = threadId;
      if (thread === undefined) {
        thread = `thread_of_${runId}`;
        await store.threads.create({ id: thread, entryId: "greet", name: "planted", metadata: {}, createdAt: NOW, updatedAt: NOW });
      }
      await store.threads.link({ runId, threadId: thread, entryId: "greet", createdAt: NOW });
    } finally { await store.close(); }
    await pool().query("UPDATE studio_runs SET mask_scope = $1 WHERE id = $2", [plantedScope(deployment), runId]);
    return runId;
  }

  it("a managed revision's delete on a URL runs under the deployment lock and refuses a busy thread", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio-managed.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const base = `http://127.0.0.1:${port}`;
    const client = new StudioClient({ baseUrl: base, token: bearer });
    const del = (route: string, init: RequestInit = {}) => fetch(`${base}${route}`, { method: "DELETE", headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(60_000), ...init });
    const db = pool();

    // A thread with a run another server is executing is busy: refused, and every row is still there.
    const busy = await client.createThread({ name: "busy" });
    await plantRun("run_managed_busy", "running", busy.id, DEPLOYMENT);
    const refused = await del(`/studio/v1/threads/${encodeURIComponent(busy.id)}`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "thread_busy" } });
    expect((await runRows(db, ["run_managed_busy"])).runs).toBe(1);
    expect((await client.getThread(busy.id)).id).toBe(busy.id);

    // A finished thread is deleted under the deployment's revision lock: while another transaction holds it, the delete waits.
    const idle = await client.createThread({ name: "idle" });
    const run = await client.runOnThread(idle.id, { entry: "greet", input: { name: "Ada" } });
    expect(run.status).toBe("succeeded");
    const holder = await db.connect();
    let answered = false;
    let pending: Promise<Response> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-revision:${DEPLOYMENT}`]);
      pending = del(`/studio/v1/threads/${encodeURIComponent(idle.id)}`).then((response) => { answered = true; return response; });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(answered).toBe(false);
      expect((await runRows(db, [run.id])).runs).toBe(1);
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    const deleted = await pending!;
    expect(deleted.status).toBe(200);
    expect(await runRows(db, [run.id])).toEqual(NONE);
    await expect(client.getThread(idle.id)).rejects.toMatchObject({ status: 404 });
  }, 120_000);

  it("a managed revision's run delete on a URL runs under the deployment lock", async () => {
    const bearer = mintServeToken(), controlCredential = mintRevisionControlCredential();
    const port = await servingPort();
    const managed = prepareManagedRevisionServer({
      projectPath: FIXTURE, storePath: path.join(dir, "studio-managed-run.sqlite"), token: bearer, host: "127.0.0.1", port, getuid: () => 1000,
      runStoreUrl: url!, env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_RUN_STORE_MASK_KEY: "7777777777777777777777777777777777777777777777777777777777777777", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
      revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0
    } as Parameters<typeof prepareManagedRevisionServer>[0]);
    cleanups.push(() => managed.close());
    expect((await managed.ready()).phase).toBe("active");
    const base = `http://127.0.0.1:${port}`;
    const client = new StudioClient({ baseUrl: base, token: bearer });
    const run = await client.run({ entry: "greet", input: { name: "Ada" } });
    expect(run.status).toBe("succeeded");
    const db = pool();
    const holder = await db.connect();
    let answered = false;
    let pending: Promise<Response> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-revision:${DEPLOYMENT}`]);
      pending = fetch(`${base}/studio/v1/runs/${run.id}`, { method: "DELETE", headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(60_000) })
        .then((response) => { answered = true; return response; });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(answered).toBe(false);
      expect((await runRows(db, [run.id])).runs).toBe(1);
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    expect((await pending!).status).toBe(200);
    expect(await runRows(db, [run.id])).toEqual(NONE);
  }, 120_000);
});

// The serving port is chosen first: the managed wrapper does not expose its serving handle.
async function servingPort(): Promise<number> {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(0, "127.0.0.1", () => resolve()); });
  const address = socket.address();
  if (address === null || typeof address === "string") throw new Error("No fixture address");
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
