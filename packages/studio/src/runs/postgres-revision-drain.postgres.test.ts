// Durable drain obligations and sidecar eligibility on the Postgres run store. Two pools on one database schema per case,
// as two replicas share one database; every primitive is with revision overlap on (the default;
// OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). Rows another ledger gate writes (leases, admission, work, threads,
// tickets, stops) are inserted as that gate stores them. It runs only when OMEGA_TEST_POSTGRES_URL names a database;
// without it the suite is reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW_MS, openPostgresPool, query, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresStudioRunIndexStore } from "./postgres-run-index.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { PostgresStudioRuntimeLeases } from "./postgres-runtime-leases.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const drain: Record<string, unknown> = await import("./postgres-revision-drain.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function P(name: string): (...args: any[]) => Promise<any> {
  const value = drain[name];
  if (typeof value !== "function") throw new Error(`postgres-revision-drain does not export ${name}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return value as (...args: any[]) => Promise<any>;
}

const pools: PostgresPool[] = [];
const schemas: string[] = [];
let cases = 0;
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const pool of pools.splice(0).reverse()) await pool.end();
  for (const schema of schemas.splice(0)) await dropPostgresStudioRunStoreSchema(url!, schema);
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => JSON.stringify(runtime(revision));
const sql = (pool: PostgresPool, text: string, values: readonly unknown[] = []) => query(pool, "drain test", text, values);
async function pair() {
  const schema = `omega_revision_drain_${process.pid}_${String(cases += 1)}`;
  schemas.push(schema);
  const open = async () => {
    const pool = await openPostgresPool(url!, schema, 4);
    pools.push(pool);
    await migratePostgresRunStore(pool, schema);
    return pool;
  };
  return { first: await open(), second: await open() };
}
const register = (pool: PostgresPool, revision: number) => new PostgresStudioRuntimeLeases(pool).register(runtime(revision), 60_000);
/** As the ownership gate's activate: the ledger row, then the admission, the former active lease draining, this one active. */
function activate(pool: PostgresPool, revision: number, generation: number) {
  return transaction(pool, "activate", async (tx) => {
    const current = (await tx("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
    await tx("INSERT INTO studio_admission_ledger VALUES ('dep-1', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
    if (current === undefined) await tx("INSERT INTO studio_admission VALUES ('dep-1', $1, $2)", [generation + 1, key(revision)]);
    else await tx("UPDATE studio_admission SET generation = generation + 1, identity = $1 WHERE deployment_id = 'dep-1' AND generation = $2", [key(revision), generation]);
    await tx("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-1' AND phase = 'active'");
    await tx("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
  });
}
/** Revision 1 held generation 1; revision 2 now holds generation 2, so revision 1 is draining. */
async function draining() {
  const both = await pair();
  await register(both.first, 1);
  await activate(both.first, 1, 0);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return both;
}
async function cutover(pool: PostgresPool) {
  await register(pool, 2);
  await activate(pool, 2, 1);
}
const AT = "2026-11-19T00:00:00.000Z";
function run(pool: PostgresPool, id: string, status: string, owner: number | null) {
  return sql(pool, `INSERT INTO studio_runs (id, workflow_id, status, owner_attempt, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json, owner_runtime) VALUES ($1, 'flow', $2, $3, 1, 'trace', $4, $4, $4, '{}', '{}', '[]', '[]', $5)`,
  [id, status, status === "running" ? `attempt-${id}` : null, AT, owner === null ? null : key(owner)]);
}
const status = (pool: PostgresPool, id: string, value: string) => sql(pool, "UPDATE studio_runs SET status = $1 WHERE id = $2", [value, id]);
/** Accepted work as the work gate reserves it: queued, accepted on the database clock. */
function reserveWork(pool: PostgresPool, runId: string, revision = 1, extra: { request?: unknown; revisionDigest?: string } = {}) {
  return sql(pool, `INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
    VALUES ('dep-1', $1, $2, 1, $3, NULL, $4, $5, ${NOW_MS}, 'queued')`, [runId, key(revision), `attempt-${runId}`, JSON.stringify(extra.request ?? { input: "hello" }), extra.revisionDigest ?? "sha256:one"]);
}
const obligation = (kind: string, objectId: string, revision = 1) => ({ deploymentId: "dep-1", runtime: runtime(revision), kind, objectId });

describe.skipIf(url === undefined || url === "")("postgres revision drain (OMEGA_TEST_POSTGRES_URL)", () => {
  describe("revision drain obligations", () => {
    it("HTTP idle is not drain complete while a detached or resumable run remains (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain"), recordDrainObligation = P("recordDrainObligation"), settleDrainObligation = P("settleDrainObligation");
      const { first, second } = await draining();
      await run(first, "run-detached", "running", 1);
      await run(first, "run-paused", "interrupted", 1);
      await run(first, "run-other", "running", 2);
      await cutover(second);
      // No request is open anywhere: only the durable rows say whether revision 1 is done.
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: ["run-detached"], resumable: ["run-paused"] });
      await status(first, "run-detached", "succeeded");
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: [], resumable: ["run-paused"] });
      // A resumable run is accounted for only by a settled continuation obligation naming it, never by time.
      await recordDrainObligation(first, obligation("continuation", "run-paused"));
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, resumable: ["run-paused"],
        obligations: [{ kind: "continuation", objectId: "run-paused" }] });
      expect(await settleDrainObligation(second, obligation("continuation", "run-paused"))).toBe(true);
      expect(await readRevisionDrain(first, "dep-1", runtime(1))).toEqual({ complete: true, work: [], runs: [], resumable: [], stranded: [],
        threads: [], tickets: [], stops: [], obligations: [] });
    });

    it("reads the run's status, not only the work row, for accepted work whose row still says queued (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain");
      const { first, second } = await draining();
      await reserveWork(first, "run-started");
      await reserveWork(first, "run-cron", 1, { request: { kind: "cron", cronId: "cron-1" } });
      await run(first, "run-started", "running", 1);
      await cutover(second);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, work: ["run-cron", "run-started"] });
      await status(first, "run-started", "succeeded");
      // The work row is still 'queued', but its run has ended.
      expect((await sql(first, "SELECT state FROM studio_revision_work WHERE run_id = 'run-started'")).rows[0]?.state).toBe("queued");
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, work: ["run-cron"] });
      await sql(first, "UPDATE studio_revision_work SET state = 'terminal' WHERE run_id = 'run-cron'");
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [] });
    });

    it("counts the old runtime's thread, ticket and stop reservations (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain");
      const { first, second } = await draining();
      await sql(first, "INSERT INTO studio_thread_admission VALUES ('dep-1', 'thread-1', 'run-t', 'attempt-t', $1)", [key(1)]);
      await sql(first, `INSERT INTO studio_admission_tickets VALUES ('dep-1', 'request-1', 1, $1, 'pending', ${NOW_MS}, ${NOW_MS} + 5000, NULL)`, [key(1)]);
      await reserveWork(first, "run-s");
      await sql(first, "INSERT INTO studio_stop_cancellations VALUES ('dep-1', 'run-s', 'attempt-run-s', 'receipt-1', 'pending')");
      await sql(first, "UPDATE studio_revision_work SET state = 'cancelled' WHERE run_id = 'run-s'");
      // A cutover is refused while a ticket is pending: the drain read needs no cutover, only the old runtime's rows.
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], threads: ["thread-1"], tickets: ["request-1"], stops: ["run-s"] });
    });

    it("hands a resumable run with accepted work to its continuation obligation, not to the work list (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain"), recordDrainObligation = P("recordDrainObligation"), settleDrainObligation = P("settleDrainObligation");
      const { first, second } = await draining();
      await reserveWork(first, "run-w");
      await run(first, "run-w", "interrupted", 1);
      await cutover(second);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], resumable: ["run-w"] });
      await recordDrainObligation(first, obligation("continuation", "run-w"));
      await settleDrainObligation(first, obligation("continuation", "run-w"));
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [], resumable: [] });
    });

    it("does not charge the old runtime with a stop of another runtime's attempt of a run it once accepted (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain");
      const { first, second } = await draining();
      await reserveWork(first, "run-x");
      await cutover(second);
      await run(second, "run-x", "running", 2);
      await sql(second, "INSERT INTO studio_stop_cancellations VALUES ('dep-1', 'run-x', 'attempt-of-2', 'receipt-2', 'pending')");
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true, work: [], stops: [] });
      expect(await readRevisionDrain(second, "dep-1", runtime(2))).toMatchObject({ runs: ["run-x"], stops: ["run-x"] });
    });

    it("counts other code's queued work whose owner died as an explicit stranded obligation (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain");
      const { first, second } = await draining();
      await reserveWork(first, "run-orphan", 1, { revisionDigest: "sha256:zero" });
      await sql(first, "UPDATE studio_revision_work SET runtime_identity = $1 WHERE run_id = 'run-orphan'", [key(9)]);
      await cutover(second);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, work: [], stranded: ["run-orphan"] });
      // Its owner's live lease would take it over itself: then it is not stranded.
      await sql(second, `INSERT INTO studio_runtime_leases VALUES ($1, 'dep-1', 1, ${NOW_MS} + 60000, 'draining')`, [key(9)]);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true, stranded: [] });
    });

    it("persists obligations across connections, settles each exactly once and never moves one back to pending (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain"), recordDrainObligation = P("recordDrainObligation"), settleDrainObligation = P("settleDrainObligation");
      const { first, second } = await draining();
      expect(await recordDrainObligation(first, obligation("notice", "notice-1"))).toEqual({ recorded: true, state: "pending" });
      expect(await recordDrainObligation(second, obligation("notice", "notice-1"))).toEqual({ recorded: false, state: "pending" });
      await recordDrainObligation(first, obligation("cleanup", "handle-1"));
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false,
        obligations: [{ kind: "notice", objectId: "notice-1" }, { kind: "cleanup", objectId: "handle-1" }] });
      expect(await settleDrainObligation(second, obligation("notice", "notice-1"))).toBe(true);
      expect(await settleDrainObligation(first, obligation("notice", "notice-1"))).toBe(false);
      expect(await recordDrainObligation(first, obligation("notice", "notice-1"))).toEqual({ recorded: false, state: "settled" });
      expect(await settleDrainObligation(first, obligation("cleanup", "handle-1"))).toBe(true);
      expect(await settleDrainObligation(first, obligation("cleanup", "never"))).toBe(false);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true, obligations: [] });
      for (const bad of [obligation("credential", "x"), obligation("notice", ""), { ...obligation("notice", "x"), deploymentId: "dep-2" }]) {
        await expect(recordDrainObligation(first, bad as never)).rejects.toThrow("Invalid drain obligation");
      }
    });

    it("drain is not complete while the runtime owns a running run in the Postgres store (postgres)", async () => {
      const readRevisionDrain = P("readRevisionDrain"), recordDrainObligation = P("recordDrainObligation"), settleDrainObligation = P("settleDrainObligation");
      const { first, second } = await draining();
      // The run is started through the Postgres run index, as a revision 1 replica stores it: nothing of it is in any SQLite file.
      const index = new PostgresStudioRunIndexStore(first, true);
      await index.start({ id: "run-pg", workflowId: "flow", traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: "run-pg", createdAt: AT, startedAt: AT,
        workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: "fixture" }, steps: [], checkpoints: [] },
      { pid: process.pid, server: "server-1", attempt: "attempt-pg", runtime: runtime(1) });
      await cutover(second);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: ["run-pg"] });
      // Its end notice is still owed, from the same Postgres store, until delivery settles it.
      await sql(first, "UPDATE studio_runs SET status = 'succeeded' WHERE id = 'run-pg'");
      await sql(first, `INSERT INTO studio_run_notices (notice_id, run_id, attempt, environment, body, state, next_try_at, created_at)
        VALUES ('notice-pg', 'run-pg', 1, 'preview', '{}', 'pending', $1, $1)`, [AT]);
      await recordDrainObligation(first, obligation("notice", "notice-pg"));
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: false, runs: [], obligations: [{ kind: "notice", objectId: "notice-pg" }] });
      expect(await P("settleNoticeObligations")(second, runtime(1))).toBe(0);
      await sql(first, "UPDATE studio_run_notices SET state = 'sent' WHERE notice_id = 'notice-pg'");
      expect(await P("settleNoticeObligations")(second, runtime(1))).toBe(1);
      expect(await readRevisionDrain(second, "dep-1", runtime(1))).toMatchObject({ complete: true });
      expect(await settleDrainObligation(first, obligation("notice", "notice-pg"))).toBe(false);
    });
  });

  describe("revision overlap sidecar eligibility", () => {
    it("unsupported sidecar capability refuses overlap before withdrawal (postgres)", async () => {
      const declareRevisionSidecars = P("declareRevisionSidecars"), revisionOverlapEligibility = P("revisionOverlapEligibility");
      const { first, second } = await draining();
      await register(second, 2);
      await declareRevisionSidecars(first, runtime(1), ["mcp", "trace"]);
      await declareRevisionSidecars(second, runtime(2), []);
      const before = (await sql(first, "SELECT * FROM studio_admission")).rows;
      expect(await revisionOverlapEligibility(second, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
        refusals: [{ identity: key(1), reason: "unqualified", sidecars: ["mcp", "trace"] }] });
      // The refusal is a read: nothing withdrew, revision 1 still holds admission and its active lease.
      expect((await sql(first, "SELECT * FROM studio_admission")).rows).toEqual(before);
      expect((await sql(first, "SELECT phase FROM studio_runtime_leases WHERE identity = $1", [key(1)])).rows[0]?.phase).toBe("active");
    });

    it("refuses an undeclared runtime and an unknown capability, and allows only runtimes whose sidecars all qualify (postgres)", async () => {
      const declareRevisionSidecars = P("declareRevisionSidecars"), revisionOverlapEligibility = P("revisionOverlapEligibility");
      const { first, second } = await draining();
      await register(second, 2);
      expect(await revisionOverlapEligibility(second, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
        refusals: [{ identity: key(1), reason: "undeclared", sidecars: [] }, { identity: key(2), reason: "undeclared", sidecars: [] }] });
      await declareRevisionSidecars(first, runtime(1), []);
      await declareRevisionSidecars(second, runtime(2), ["control", "file", "unknown-store"]);
      expect(await revisionOverlapEligibility(first, "dep-1", [runtime(1), runtime(2)])).toEqual({ eligible: false,
        refusals: [{ identity: key(2), reason: "unqualified", sidecars: ["control", "file", "unknown-store"] }] });
      expect(await revisionOverlapEligibility(first, "dep-1", [runtime(1)])).toEqual({ eligible: true });
      // A declaration is fixed for its incarnation: it is never narrowed afterwards.
      await expect(declareRevisionSidecars(second, runtime(2), [])).rejects.toThrow("Revision sidecars already declared");
      await declareRevisionSidecars(second, runtime(2), ["file", "control", "unknown-store"]);
      // Only a runtime holding a live lease declares.
      await expect(declareRevisionSidecars(first, runtime(3), [])).rejects.toThrow("Revision ownership lost");
    });
  });

  describe("=0 (flag off)", () => {
    it("creates the tables with the planned columns and refuses every primitive, writing nothing (postgres)", async () => {
      const recordDrainObligation = P("recordDrainObligation"), settleDrainObligation = P("settleDrainObligation"), readRevisionDrain = P("readRevisionDrain");
      const declareRevisionSidecars = P("declareRevisionSidecars"), revisionOverlapEligibility = P("revisionOverlapEligibility");
      const { first } = await pair();
      await register(first, 1);
      await activate(first, 1, 0);
      await P("setupRevisionDrain")(first);
      expect((await sql(first, `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'studio_revision_obligations'
        ORDER BY ordinal_position`)).rows.map((column) => column.column_name)).toEqual(["deployment_id", "runtime_identity", "kind", "object_id", "state"]);
      for (const value of ["0", "false", "off"]) {
        vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", value);
        await expect(recordDrainObligation(first, obligation("notice", "n"))).rejects.toThrow("Revision overlap is not enabled");
        await expect(settleDrainObligation(first, obligation("notice", "n"))).rejects.toThrow("Revision overlap is not enabled");
        await expect(readRevisionDrain(first, "dep-1", runtime(1))).rejects.toThrow("Revision overlap is not enabled");
        await expect(declareRevisionSidecars(first, runtime(1), [])).rejects.toThrow("Revision overlap is not enabled");
        await expect(revisionOverlapEligibility(first, "dep-1", [runtime(1)])).rejects.toThrow("Revision overlap is not enabled");
      }
      expect(Number((await sql(first, "SELECT COUNT(*) AS n FROM studio_revision_obligations")).rows[0]?.n)).toBe(0);
      expect(Number((await sql(first, "SELECT COUNT(*) AS n FROM studio_revision_sidecars")).rows[0]?.n)).toBe(0);
    });
  });
});
