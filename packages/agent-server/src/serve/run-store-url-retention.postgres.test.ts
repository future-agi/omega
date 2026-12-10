// `omega serve --run-store-url`: retention and run policies act on Postgres, so a second server on the same URL sees the
// result. Retention selects aged runs in Postgres and deletes them whole in one transaction; a run's policy is written with
// the run's start and read from Postgres by every server. Each behaviour has one server act and another read. Runs only
// when OMEGA_TEST_POSTGRES_URL names a database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { parseStudioMaskKey, studioSharedMaskScope } from "@omega/studio";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const NOW = "2026-01-01T00:00:00.000Z";
/** Far older than the 30 days retention keeps an ended run. */
const OLD = "2020-01-01T00:00:00.000Z";
const DAY = 24 * 60 * 60 * 1000;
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

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-retention-url-")); });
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

interface RetentionReport {
  readonly applied: boolean; readonly deletedRunIds: readonly string[]; readonly skippedRunIds: readonly string[]; readonly graceKeptRunIds: readonly string[];
  readonly overBudget: boolean; readonly remaining: number; readonly bytesBefore: number; readonly bytesAfter: number;
}
interface RetentionPolicy { readonly maxAgeMs: number; readonly maxBytes: number; readonly graceMs?: number; readonly maxDeletes?: number }
interface DevStore { applyRetentionOnUrl(policy?: RetentionPolicy): Promise<RetentionReport>; close(): void | Promise<void> }

/** A second server's store on the URL, with the retention pass its scheduler runs: the REAL store openStudioRunStoreUrl opens. */
async function openStore(): Promise<DevStore> {
  const { StudioDevStore, openStudioRunStoreUrl } = await import("@omega/studio") as unknown as {
    StudioDevStore: { open(options: object): Promise<DevStore> };
    openStudioRunStoreUrl(url: string): Promise<{ store: object; runs: unknown; close(): Promise<void> }>;
  };
  const external = await openStudioRunStoreUrl(url!);
  const store = await StudioDevStore.open({ location: ":memory:", runs: external.runs, runStore: { ...external.store, close: () => external.close() } });
  cleanups.push(() => store.close());
  return store;
}

/** The rows Postgres holds for these runs, per table that a delete must clear (and the notices it must keep). */
async function runRows(db: Pool, runIds: readonly string[]) {
  const count = async (table: string, column: string) => Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ANY($1)`, [runIds])).rows[0]?.n);
  return {
    runs: await count("studio_runs", "id"), events: await count("studio_run_events", "run_id"), links: await count("studio_run_links", "run_id"),
    core: await count("omega_workflow_runs", "id"), policies: await count("studio_run_policies", "run_id"), webhooks: await count("studio_run_webhooks", "run_id"),
    graphs: await count("studio_run_graphs", "run_id"), lineage: await count("studio_run_lineage", "run_id")
  };
}
const NONE = { runs: 0, events: 0, links: 0, core: 0, policies: 0, webhooks: 0, graphs: 0, lineage: 0 };

/** Makes these runs' last change `at`, in Studio's row and in core's record, as an old run has it. */
async function age(db: Pool, runIds: readonly string[], at: string): Promise<void> {
  await db.query("UPDATE studio_runs SET updated_at = $2 WHERE id = ANY($1)", [runIds, at]);
  await db.query("UPDATE omega_workflow_runs SET record = jsonb_set(record, '{updatedAt}', to_jsonb($2::text)) WHERE id = ANY($1)", [runIds, at]);
}

async function finished(a: Served, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const run = await a.client.run({ entry: "greet", input: { name: `Ada${String(index)}` } });
    expect(run.status).toBe("succeeded");
    ids.push(run.id);
  }
  return ids;
}

/** A run another server owns and executes (or has queued): in Postgres only, linked to its own thread. */
async function plantRun(runId: string, status: "running" | "queued"): Promise<string> {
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
    const thread = `thread_of_${runId}`;
    await store.threads.create({ id: thread, entryId: "greet", name: "planted", metadata: {}, createdAt: NOW, updatedAt: NOW });
    await store.threads.link({ runId, threadId: thread, entryId: "greet", createdAt: NOW });
  } finally { await store.close(); }
  await pool().query("UPDATE studio_runs SET mask_scope = $1 WHERE id = $2", [plantedScope(), runId]);
  return runId;
}

describe.skipIf(url === undefined || url === "")("retention and run policies on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("retention on a URL deletes aged finished runs in Postgres and every server stops seeing them", async () => {
    const a = await serve();
    const aged = await finished(a, 3), recent = await finished(a, 1);
    const db = pool();
    await age(db, aged, OLD);
    expect((await runRows(db, aged)).runs).toBe(3);
    // The runs are listed and readable on the first server before any retention pass.
    expect((await a.call("GET", `/studio/v1/runs/${aged[0]}`)).status).toBe(200);

    // A second server's start applies retention to the URL's database.
    const b = await serve();
    expect(await runRows(db, aged)).toEqual(NONE);
    for (const server of [a, b]) {
      for (const id of aged) expect((await server.call("GET", `/studio/v1/runs/${id}`)).status).toBe(404);
      const listed = await (await server.call("GET", "/studio/v1/runs")).json() as { runs?: Array<{ id: string }> } | Array<{ id: string }>;
      const ids = (Array.isArray(listed) ? listed : listed.runs ?? []).map((run) => run.id);
      for (const id of aged) expect(ids).not.toContain(id);
      expect((await server.call("GET", `/studio/v1/runs/${recent[0]}`)).status).toBe(200);
    }
    expect((await runRows(db, recent)).runs).toBe(1);
  });

  it("retention on a URL never deletes a running or queued run", async () => {
    const a = await serve();
    const [ended] = await finished(a, 1);
    const running = await plantRun("run_aged_running", "running"), queued = await plantRun("run_aged_queued", "queued");
    const db = pool();
    const others = ["run_aged_waiting", "run_aged_paused", "run_aged_interrupted"];
    for (const [index, id] of others.entries()) {
      await plantRun(id, "running");
      await db.query("UPDATE studio_runs SET status = $2, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL WHERE id = $1", [id, ["waiting", "paused", "interrupted"][index]]);
    }
    const everything = [ended!, running, queued, ...others];
    await age(db, everything, OLD);

    const report = await (await openStore()).applyRetentionOnUrl();
    expect(report.applied).toBe(true);
    expect(report.deletedRunIds).toEqual([ended]);
    expect((await runRows(db, [running, queued, ...others])).runs).toBe(5);
    expect((await runRows(db, [running, queued, ...others])).links).toBe(5);
    expect((await db.query("SELECT id, status FROM studio_runs WHERE id = ANY($1) ORDER BY id", [[running, queued, ...others]])).rows.map((row) => row.status))
      .toEqual(["interrupted", "paused", "queued", "running", "waiting"]);
    // The next server to start (and its own pass) leaves them too.
    const b = await serve();
    expect((await b.call("GET", `/studio/v1/runs/${running}`)).status).toBe(200);
    expect((await b.call("GET", `/studio/v1/runs/${queued}`)).status).toBe(200);
    expect((await runRows(db, [ended!])).runs).toBe(0);
  });

  it("two servers running retention on one URL delete each aged run exactly once", async () => {
    const a = await serve();
    const aged = await finished(a, 12);
    const db = pool();
    await age(db, aged, OLD);
    const first = await openStore(), second = await openStore(), third = await openStore();

    const reports = await Promise.all([first, second, third].map((store) => store.applyRetentionOnUrl()));
    const deleted = reports.flatMap((report) => [...report.deletedRunIds]);
    // Each run is deleted by one pass and counted once: no run twice, none missed.
    expect(new Set(deleted).size).toBe(deleted.length);
    expect([...deleted].sort()).toEqual([...aged].sort());
    expect(await runRows(db, aged)).toEqual(NONE);
    // A pass after the rest has nothing to delete and counts nothing.
    expect((await first.applyRetentionOnUrl()).deletedRunIds).toEqual([]);
    for (const id of aged) expect((await a.call("GET", `/studio/v1/runs/${id}`)).status).toBe(404);
  });

  it("a run's policy recorded on a URL is read on another server (run events and webhook view)", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.client.createThread({ name: "policy" });
    const started = await a.call("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { entry: "greet", input: { name: "Ada" }, durability: "exit", multitaskStrategy: "reject" });
    expect(started.status).toBe(200);
    const run = await started.json() as { id: string };
    const db = pool();
    // The policy is a row of the run store, written with the run's start.
    const stored = (await db.query("SELECT policy_json FROM studio_run_policies WHERE run_id = $1", [run.id])).rows;
    expect(stored).toHaveLength(1);
    expect(JSON.parse(String(stored[0]!.policy_json))).toMatchObject({ runId: run.id, durability: "exit", multitaskStrategy: "reject" });

    // Another server reads it: the run's view reports the policy it was started with.
    const seen = await (await b.call("GET", `/studio/v1/runs/${run.id}`)).json() as { policy?: Record<string, unknown> };
    expect(seen.policy).toMatchObject({ durability: "exit", multitaskStrategy: "reject", onDisconnect: "continue" });

    // The webhook the run names and its notices are rows of the store too: the other server's view says so.
    await db.query("INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES ($1, 'https://hooks.example.test/run', NULL, $2)", [run.id, NOW]);
    await db.query(`INSERT INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
      VALUES ('notice_policy_1', $1, 1, 'end', 'test', '{"event":"run.completed"}', 'pending', 0, $2, $2)`, [run.id, NOW]);
    const withNotices = await (await b.call("GET", `/studio/v1/runs/${run.id}`)).json() as { policy?: { webhook?: boolean; runEvents?: unknown[]; durability?: string } };
    expect(withNotices.policy).toMatchObject({ durability: "exit", webhook: true });
    expect(withNotices.policy?.runEvents).toEqual([{ noticeId: "notice_policy_1", attempt: 1, event: "run.completed", state: "pending", code: null, webhookStatus: null }]);
    // And the server that started the run reads the same.
    const own = await (await a.call("GET", `/studio/v1/runs/${run.id}`)).json() as { policy?: { webhook?: boolean; durability?: string } };
    expect(own.policy).toMatchObject({ durability: "exit", webhook: true });

    // A run with no policy row of its own (a planted one) that names a webhook and has notices gets a policy that carries them.
    const planted = await plantRun("run_policy_planted", "running");
    await db.query("UPDATE studio_runs SET status = 'succeeded', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL WHERE id = $1", [planted]);
    await db.query("INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES ($1, 'https://hooks.example.test/planted', NULL, $2)", [planted, NOW]);
    const bare = await (await b.call("GET", `/studio/v1/runs/${planted}`)).json() as { policy?: { webhook?: boolean } };
    expect(bare.policy).toMatchObject({ webhook: true });
  });

  it("retention on a URL keeps the run that ended within the grace period and deletes at most maxDeletes, oldest first", async () => {
    const a = await serve();
    const ids = await finished(a, 5);
    const db = pool();
    const now = Date.now();
    // Oldest first: ids[0] is the oldest. ids[4] ended a minute ago: inside the grace hour, though older than the (tiny) age limit.
    await age(db, [ids[0]!], new Date(now - 5 * DAY).toISOString());
    await age(db, [ids[1]!], new Date(now - 4 * DAY).toISOString());
    await age(db, [ids[2]!], new Date(now - 3 * DAY).toISOString());
    await age(db, [ids[3]!], new Date(now - 2 * DAY).toISOString());
    await age(db, [ids[4]!], new Date(now - 60_000).toISOString());
    const store = await openStore();
    const policy = { maxAgeMs: 1000, maxBytes: 2 * 1024 ** 3, graceMs: 60 * 60 * 1000, maxDeletes: 2 };

    const one = await store.applyRetentionOnUrl(policy);
    expect(one.deletedRunIds).toEqual([ids[0], ids[1]]);
    expect(one.remaining).toBe(2);
    expect(one.graceKeptRunIds).toEqual([ids[4]]);
    const two = await store.applyRetentionOnUrl(policy);
    expect(two.deletedRunIds).toEqual([ids[2], ids[3]]);
    expect(two.remaining).toBe(0);
    const three = await store.applyRetentionOnUrl(policy);
    expect(three.deletedRunIds).toEqual([]);
    expect(three.graceKeptRunIds).toEqual([ids[4]]);
    expect((await runRows(db, [ids[4]!])).runs).toBe(1);
    expect((await runRows(db, ids.slice(0, 4))).runs).toBe(0);
  });

  it("retention on a URL deletes the oldest runs first while the store is over its size budget, and says when it still is", async () => {
    const a = await serve();
    const ids = await finished(a, 4);
    const db = pool();
    const now = Date.now();
    for (const [index, id] of ids.entries()) await age(db, [id], new Date(now - (10 - index) * DAY).toISOString());
    const store = await openStore();

    // Younger than the age limit, so only the size budget selects them: one run per pass, the oldest.
    const first = await store.applyRetentionOnUrl({ maxAgeMs: 30 * DAY, maxBytes: 1, maxDeletes: 1 });
    expect(first.deletedRunIds).toEqual([ids[0]]);
    expect(first.bytesBefore).toBeGreaterThan(first.bytesAfter);
    expect(first.overBudget).toBe(true);
    expect(first.remaining).toBeGreaterThan(0);
    // Under budget, nothing more goes.
    const roomy = await store.applyRetentionOnUrl({ maxAgeMs: 30 * DAY, maxBytes: 2 * 1024 ** 3 });
    expect(roomy.deletedRunIds).toEqual([]);
    expect(roomy.overBudget).toBe(false);
    expect((await runRows(db, ids.slice(1))).runs).toBe(3);
  });

  it("retention on a URL removes the run's policy, webhook, graph and lineage with it and keeps its notices", async () => {
    const a = await serve();
    const thread = await a.client.createThread({ name: "retained" });
    const started = await a.call("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { entry: "greet", input: { name: "Ada" }, durability: "exit" });
    const run = await started.json() as { id: string };
    const db = pool();
    await db.query("INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES ($1, 'https://hooks.example.test/run', NULL, $2)", [run.id, NOW]);
    await db.query("INSERT INTO studio_run_graphs (run_id, entry_id, generation, fingerprint, nodes_json, recorded_at) VALUES ($1, 'greet', 1, 'f', '[]', $2) ON CONFLICT (run_id) DO NOTHING", [run.id, NOW]);
    await db.query("INSERT INTO studio_run_lineage (run_id, relation, parent_run_id, root_run_id, edited_json, inherited_json, created_at) VALUES ($1, 'fork', 'run_parent_synthetic', 'run_parent_synthetic', '{}', '[]', $2)", [run.id, NOW]);
    await db.query(`INSERT INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
      VALUES ('notice_kept_1', $1, 1, 'end', 'test', '{"event":"run.completed"}', 'pending', 0, $2, $2)`, [run.id, NOW]);
    expect(await runRows(db, [run.id])).toMatchObject({ runs: 1, policies: 1, webhooks: 1, graphs: 1, lineage: 1, core: 1 });
    await age(db, [run.id], OLD);

    const report = await (await openStore()).applyRetentionOnUrl();
    expect(report.deletedRunIds).toEqual([run.id]);
    expect(await runRows(db, [run.id])).toEqual(NONE);
    // A notice still to be sent outlives its run, as it does in the local store.
    expect(Number((await db.query("SELECT count(*) AS n FROM studio_run_notices WHERE run_id = $1", [run.id])).rows[0]?.n)).toBe(1);
  });

  it("a run delete on a URL removes the run's policy row", async () => {
    const a = await serve(), b = await serve();
    const run = await a.client.run({ entry: "greet", input: { name: "Ada" }, durability: "exit" } as never);
    const db = pool();
    expect((await runRows(db, [run.id])).policies).toBe(1);
    expect((await b.call("DELETE", `/studio/v1/runs/${run.id}`)).status).toBe(200);
    expect(await runRows(db, [run.id])).toEqual(NONE);
  });

  it("a retention pass on a URL is one transaction: a failure part way leaves every aged run whole", async () => {
    const a = await serve();
    const aged = await finished(a, 3);
    const db = pool();
    await age(db, aged, OLD);
    // The index row is removed after the run's events: a failure there must undo the deletes before it.
    await db.query(`CREATE FUNCTION refuse_retention_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db.query("CREATE TRIGGER refuse_retention_delete BEFORE DELETE ON studio_runs FOR EACH ROW EXECUTE FUNCTION refuse_retention_delete()");
    const store = await openStore();
    await expect(store.applyRetentionOnUrl()).rejects.toThrow();
    const rows = await runRows(db, aged);
    expect(rows.runs).toBe(3);
    expect(rows.events).toBeGreaterThan(0);
    expect(rows.links).toBe(3);
    expect(rows.core).toBe(3);
    for (const id of aged) expect((await a.call("GET", `/studio/v1/runs/${id}`)).status).toBe(200);
  });
});
