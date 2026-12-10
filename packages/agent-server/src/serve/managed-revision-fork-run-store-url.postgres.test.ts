// A managed revision's fork on a Postgres run store: the new run's link and lineage are written under the revision's
// gate, in one transaction under the deployment's revision lock. With the revision's lease gone the fork starts nothing:
// no run, no link, no lineage. Studio's server runs on a dev store whose run path is on Postgres (as serve wires it), under
// a runtime whose lease and admission are rows in the same database. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { discoverStudioProject, loadStudioProject, openPostgresRevisionLedger, openStudioRunStoreUrl, startStudioServer, StudioDevStore } from "@omega/studio";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const runtime = { deploymentId: "fork-url-fixture", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const identity = JSON.stringify(runtime);
const cleanups: Array<() => Promise<unknown> | void> = [];
let dir: string;

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };

beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-managed-fork-url-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

function pool(): Pool {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  const opened = new PgPool({ connectionString: url!, max: 2, options: `-c search_path=${SCHEMA}` });
  cleanups.push(() => opened.end());
  return opened;
}

/** The run store, opened as a second server would open it, and a Studio server over it that serves as the managed runtime. */
async function managed(): Promise<{ api: StudioClient; db: Pool }> {
  const external = await openStudioRunStoreUrl(url!);
  const ledger = await openPostgresRevisionLedger(url!);
  const db = pool();
  // The runtime's lease and its admission: what a managed revision's election leaves in the database.
  await db.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
    VALUES ($1, $2, 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 600000, 'active')`, [identity, runtime.deploymentId]);
  await db.query("INSERT INTO studio_admission_ledger VALUES ($1, 1, NULL, $2, NULL, NULL, NULL)", [runtime.deploymentId, identity]);
  await db.query("INSERT INTO studio_admission VALUES ($1, 1, $2)", [runtime.deploymentId, identity]);
  const store = await StudioDevStore.open({
    location: path.join(dir, `${Math.random().toString(36).slice(2)}.sqlite`), runs: external.runs,
    runStore: {
      index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
      writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, graphs: external.store.graphs, lineage: external.store.lineage,
      forks: external.store.forks, close: () => external.close(), revisionLedger: ledger
    }
  });
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const token = mintServeToken();
  const server = await startStudioServer({ project, devStore: store, token, runtime });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), db };
}

function afterInput(run: StudioRunView): string {
  const checkpoint = run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("input"));
  if (checkpoint === undefined) throw new Error("the run has no checkpoint after its input step");
  return checkpoint.id;
}

const counts = async (db: Pool) => ({
  runs: Number((await db.query("SELECT count(*)::int AS n FROM studio_runs")).rows[0]!.n),
  links: Number((await db.query("SELECT count(*)::int AS n FROM studio_run_links")).rows[0]!.n),
  lineage: Number((await db.query("SELECT count(*)::int AS n FROM studio_run_lineage")).rows[0]!.n),
  core: Number((await db.query("SELECT count(*)::int AS n FROM omega_workflow_runs")).rows[0]!.n)
});

describe.skipIf(url === undefined || url === "")("a managed revision's fork on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(dropSchema);

  it("a managed revision's fork on a URL writes under its revision gate; with its lease gone it starts nothing", async () => {
    const { api, db } = await managed();
    const thread = await api.createThread({});
    const parent = await api.runOnThread(thread.id, { entry: "greet", input: { name: "Ada" } });
    expect(parent.status).toBe("succeeded");
    const checkpointId = afterInput(parent);

    // Under its live lease the fork runs, and its link and lineage are in Postgres.
    const forked = await api.fork(parent.id, { checkpointId });
    expect(forked.run).toMatchObject({ status: "succeeded", threadId: thread.id });
    expect((await db.query("SELECT thread_id FROM studio_run_links WHERE run_id = $1", [forked.run.id])).rows).toEqual([{ thread_id: thread.id }]);
    expect((await db.query("SELECT parent_run_id FROM studio_run_lineage WHERE run_id = $1", [forked.run.id])).rows).toEqual([{ parent_run_id: parent.id }]);

    // With the lease gone nothing starts: no run row, no link, no lineage, no core record.
    const before = await counts(db);
    await db.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [identity]);
    let refused: { status?: number } | undefined;
    try { await api.fork(parent.id, { checkpointId }); } catch (error) { refused = error as { status?: number }; }
    expect(refused).toBeDefined();
    expect(refused!.status).toBeGreaterThanOrEqual(400);
    expect(refused!.status).not.toBe(501);
    expect(await counts(db)).toEqual(before);
    expect((await api.getThread(thread.id)).runs).toHaveLength(2);
  }, 60_000);
});
