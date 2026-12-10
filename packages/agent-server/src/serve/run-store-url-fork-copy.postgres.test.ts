// `omega serve --run-store-url`: fork and thread copy work on the run store. Two servers with their own SQLite files share
// one database, so the second can only know what the first did through Postgres: the fork's run, link and lineage, a
// copied thread's runs, events and history, and a run's recorded graph. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const handles: AgentServerHandle[] = [];
let dir: string;

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-fork-copy-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { await Promise.all(handles.splice(0).map((handle) => handle.close())); });

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

/** Runs `body` on one connection to the shared database, then ends it. */
async function sql<T>(body: (pool: Pool) => Promise<T>): Promise<T> {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  const pool = new PgPool({ connectionString: url!, max: 1, options: `-c search_path=${SCHEMA}` });
  try { return await body(pool); } finally { await pool.end(); }
}

async function serve(): Promise<StudioClient> {
  const token = mintServeToken();
  const storePath = path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`);
  const handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath, runStoreUrl: url! } as AgentServerOptions);
  handles.push(handle);
  return new StudioClient({ baseUrl: handle.url, token });
}

/** The checkpoint a fork of the greet workflow starts from: after its input step. */
function afterInput(run: StudioRunView): string {
  const checkpoint = run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("input"));
  if (checkpoint === undefined) throw new Error("the run has no checkpoint after its input step");
  return checkpoint.id;
}

async function failure(attempt: Promise<unknown>): Promise<{ status?: number }> {
  try { await attempt; } catch (error) { return error as { status?: number }; }
  throw new Error("expected the request to fail");
}

describe.skipIf(url === undefined || url === "")("fork and thread copy on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a fork of a finished run on a URL runs from its checkpoint, and its link and lineage are read on another server", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({ name: "forked" });
    const parent = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(parent.status).toBe("succeeded");
    const checkpointId = afterInput(parent);

    const forked = await a.fork(parent.id, { checkpointId });
    expect(forked.run.id).not.toBe(parent.id);
    expect(forked.run.status).toBe("succeeded");
    // It ran from the checkpoint: the input step was inherited, the greeter ran again.
    expect(forked.plan).toMatchObject({ runId: parent.id, checkpointId });
    expect(forked.plan.inheritedNodeIds).toContain("input");
    expect(forked.plan.willRun).toContain("greeter");
    expect(forked.run.threadId).toBe(thread.id);

    // Another server reads the run, its thread link and its lineage from Postgres.
    const read = await b.getRun(forked.run.id);
    expect(read).toMatchObject({ id: forked.run.id, status: "succeeded", threadId: thread.id, entryId: "greet" });
    expect(read.lineage).toMatchObject({ relation: forked.plan.kind, parentRunId: parent.id, parentCheckpointId: checkpointId, rootRunId: parent.id });
    const listed = await b.getThread(thread.id);
    expect(listed.runs.map((run) => run.id).sort()).toEqual([parent.id, forked.run.id].sort());
    expect(listed.runs.find((run) => run.id === forked.run.id)).toMatchObject({ parentRunId: parent.id, relation: forked.plan.kind });
    // A fork of the fork keeps the chain's root.
    const again = await b.fork(forked.run.id, { checkpointId: afterInput(await b.getRun(forked.run.id)) });
    expect(again.run.lineage).toMatchObject({ parentRunId: forked.run.id, rootRunId: parent.id });

    await sql(async (pool) => {
      expect((await pool.query("SELECT thread_id FROM studio_run_links WHERE run_id = $1", [forked.run.id])).rows).toEqual([{ thread_id: thread.id }]);
      expect((await pool.query("SELECT parent_run_id, root_run_id FROM studio_run_lineage WHERE run_id = $1", [forked.run.id])).rows)
        .toEqual([{ parent_run_id: parent.id, root_run_id: parent.id }]);
    });
  }, 60_000);

  it("a fork answers with the run it started again when its Idempotency-Key is sent twice", async () => {
    const a = await serve();
    const thread = await a.createThread({});
    const parent = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    const request = { checkpointId: afterInput(parent) };
    const first = await a.fork(parent.id, request, { idempotencyKey: "fork-once" });
    const second = await a.fork(parent.id, request, { idempotencyKey: "fork-once" });
    expect(second.run.id).toBe(first.run.id);
    expect((await a.getThread(thread.id)).runs).toHaveLength(2);
  }, 60_000);

  it("a fork whose lineage cannot be written leaves no link and no lineage row", async () => {
    const a = await serve();
    const thread = await a.createThread({});
    const parent = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    const checkpointId = afterInput(parent);
    await sql(async (pool) => {
      await pool.query(`CREATE FUNCTION refuse_lineage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
      await pool.query("CREATE TRIGGER refuse_lineage BEFORE INSERT ON studio_run_lineage FOR EACH ROW EXECUTE FUNCTION refuse_lineage()");
    });
    const refused = await failure(a.fork(parent.id, { checkpointId }));
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(refused.status).not.toBe(501);
    await sql(async (pool) => {
      expect((await pool.query("SELECT run_id FROM studio_run_links")).rows).toEqual([{ run_id: parent.id }]);
      expect((await pool.query("SELECT run_id FROM studio_run_lineage")).rows).toEqual([]);
    });
  }, 60_000);

  it("a thread copied on a URL has its runs, events and history on another server", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({ name: "to-copy", metadata: { team: "red" } });
    const first = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    const second = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Bea" } });
    const forked = await a.fork(first.id, { checkpointId: afterInput(first) });
    const originals = [first.id, second.id, forked.run.id];

    const copy = await a.copyThread(thread.id, { name: "the copy" });
    expect(copy.id).not.toBe(thread.id);
    expect(copy.runs).toHaveLength(3);
    expect(copy.runs.map((run) => run.id).some((id) => originals.includes(id))).toBe(false);

    // Another server reads the copy: the thread, its runs in order, each run's record and the thread's history.
    const read = await b.getThread(copy.id);
    expect(read).toMatchObject({ id: copy.id, name: "the copy", metadata: { team: "red" }, entryId: "greet", runCount: 3 });
    expect(read.runs.map((run) => run.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    const copied = await Promise.all(read.runs.map((run) => b.getRun(run.id)));
    expect(copied.map((run) => run.threadId)).toEqual([copy.id, copy.id, copy.id]);
    expect(copied.map((run) => run.steps.length)).toEqual([first, second, forked.run].map((run) => run.steps.length));
    // A copied run says where it came from; a fork inside the thread stays a fork of its copied parent.
    expect(copied[0]!.lineage).toMatchObject({ relation: "copy", parentRunId: first.id });
    expect(copied[2]!.lineage).toMatchObject({ relation: forked.plan.kind, parentRunId: copied[0]!.id, rootRunId: copied[0]!.id });
    expect((await b.threadHistory(copy.id)).items.length).toBeGreaterThan(0);
    expect((await b.threadState(copy.id)).runId).toBe(copied[2]!.id);
    // The original is untouched.
    expect((await b.getThread(thread.id)).runs.map((run) => run.id)).toEqual(originals);

    await sql(async (pool) => {
      const copiedIds = copied.map((run) => run.id);
      const events = (ids: string[]) => pool.query("SELECT run_id, count(*)::int AS n FROM studio_run_events WHERE run_id = ANY($1) GROUP BY run_id", [ids]);
      expect((await events(copiedIds)).rows.map((row) => row.n).sort()).toEqual((await events(originals)).rows.map((row) => row.n).sort());
      expect((await pool.query("SELECT count(*)::int AS n FROM omega_workflow_runs WHERE id = ANY($1)", [copiedIds])).rows[0]).toEqual({ n: 3 });
      expect((await pool.query("SELECT run_id FROM studio_run_links WHERE thread_id = $1 ORDER BY seq", [copy.id])).rows.map((row) => row.run_id)).toEqual(copiedIds);
      expect((await pool.query("SELECT count(*)::int AS n FROM studio_run_lineage WHERE run_id = ANY($1)", [copiedIds])).rows[0]).toEqual({ n: 3 });
    });
  }, 90_000);

  it("a thread copy that fails part way on a URL leaves no thread, runs, events, links or core records", async () => {
    const a = await serve();
    const thread = await a.createThread({});
    await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    await a.runOnThread(thread.id, { entry: "greet", input: { name: "Bea" } });
    const before = await sql(async (pool) => ({
      threads: (await pool.query("SELECT id FROM studio_threads ORDER BY id")).rows,
      runs: (await pool.query("SELECT id FROM studio_runs ORDER BY id")).rows,
      core: (await pool.query("SELECT id FROM omega_workflow_runs ORDER BY id")).rows,
      links: (await pool.query("SELECT run_id FROM studio_run_links ORDER BY run_id")).rows,
      events: (await pool.query("SELECT count(*)::int AS n FROM studio_run_events")).rows
    }));
    await sql(async (pool) => {
      await pool.query(`CREATE FUNCTION refuse_lineage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
      await pool.query("CREATE TRIGGER refuse_lineage BEFORE INSERT ON studio_run_lineage FOR EACH ROW EXECUTE FUNCTION refuse_lineage()");
    });
    const refused = await failure(a.copyThread(thread.id));
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(refused.status).not.toBe(501);
    const after = await sql(async (pool) => ({
      threads: (await pool.query("SELECT id FROM studio_threads ORDER BY id")).rows,
      runs: (await pool.query("SELECT id FROM studio_runs ORDER BY id")).rows,
      core: (await pool.query("SELECT id FROM omega_workflow_runs ORDER BY id")).rows,
      links: (await pool.query("SELECT run_id FROM studio_run_links ORDER BY run_id")).rows,
      events: (await pool.query("SELECT count(*)::int AS n FROM studio_run_events")).rows
    }));
    expect(after).toEqual(before);
  }, 60_000);

  it("a run graph written on a URL is read on another server", async () => {
    const a = await serve(), b = await serve();
    const thread = await a.createThread({});
    const run = await a.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    // The graph the run started on is recorded with the run store, so another server reads it as recorded, not rebuilt from the run's stored graph.
    expect(await b.runDrift(run.id)).toMatchObject({ runId: run.id, entryId: "greet", basis: "recorded", graph: "current" });
    await sql(async (pool) => {
      expect((await pool.query("SELECT entry_id FROM studio_run_graphs WHERE run_id = $1", [run.id])).rows).toEqual([{ entry_id: "greet" }]);
    });

    // A copy of the thread carries the graph with it: the copied run reads as recorded on the other server too.
    const copy = await a.copyThread(thread.id);
    const copied = copy.runs[0]!.id;
    expect(await b.runDrift(copied)).toMatchObject({ runId: copied, basis: "recorded", graph: "current" });
    await sql(async (pool) => {
      expect((await pool.query("SELECT entry_id FROM studio_run_graphs WHERE run_id = $1", [copied])).rows).toEqual([{ entry_id: "greet" }]);
    });
  }, 60_000);
});
