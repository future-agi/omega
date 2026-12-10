// Retention and run policies on the Postgres run store: aged runs are selected and deleted in Postgres, a managed owner's
// pass is the deployment's current-admission gate, and a run's policy is written in the transaction that starts the run.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database. The store is the real one `createPostgresStudioRunStore` opens.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const OLD = "2020-01-01T00:00:00.000Z";
const NOW = "2026-01-01T00:00:00.000Z";
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const workflow = { id: "retained-flow", name: "Retained flow", nodes: [{ id: "input", kind: "input" }], edges: [] };

interface Retention {
  apply(options: { readonly now: Date; readonly policy?: { readonly maxAgeMs: number; readonly maxBytes: number; readonly graceMs?: number; readonly maxDeletes?: number }; readonly runtime?: RuntimeIdentity }): Promise<{
    readonly applied: boolean; readonly deletedRunIds: readonly string[]; readonly skippedRunIds: readonly string[]; readonly graceKeptRunIds: readonly string[]; readonly remaining: number;
  }>;
}
interface Policies {
  get(runId: string): Promise<Record<string, unknown> | undefined>;
  markCancelled(runId: string, reason: string, runtime?: RuntimeIdentity): Promise<void>;
  markSuperseded(runId: string, by: string, at: string, runtime?: RuntimeIdentity): Promise<void>;
}
type WithPolicies = PostgresStudioRunStore & { retention: Retention; policies: Policies };
const asStore = (store: PostgresStudioRunStore): WithPolicies => store as WithPolicies;

describe.skipIf(url === undefined || url === "")("retention and run policies on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const schema = `omega_retention_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
    cleanups.push(() => store.close());
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { store: asStore(store), pool };
  }
  async function admit(pool: PostgresPool, revision: number, generation: number) {
    await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'prepared')`, [key(revision)]);
    await transaction(pool, "admit", async (sql) => {
      const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
      await sql("INSERT INTO studio_admission_ledger VALUES ('dep-1', $1, NULL, $2, $3, NULL, NULL)", [generation + 1, key(revision), current?.identity ?? null]);
      if (current === undefined) await sql("INSERT INTO studio_admission VALUES ('dep-1', $1, $2)", [generation + 1, key(revision)]);
      else await sql("UPDATE studio_admission SET generation = $1, identity = $2 WHERE deployment_id = 'dep-1'", [generation + 1, key(revision)]);
      await sql("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = 'dep-1' AND phase = 'active'");
      await sql("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(revision)]);
    });
  }

  /** A run that ended long ago: its row, linked to nothing, with the status and last change given. */
  async function plant(store: PostgresStudioRunStore, id: string, status: "succeeded" | "failed" | "cancelled" | "paused" = "succeeded", at = OLD, metadata?: object) {
    await store.index.start({
      id, workflowId: workflow.id, traceId: "", executionId: id, createdAt: at, startedAt: at,
      workflow: { ...workflow, ...(metadata === undefined ? {} : { metadata }) }, input: { input: {} }, steps: [], checkpoints: [], status
    } as never, undefined);
    await store.threads.link({ runId: id, threadId: null, entryId: "retained-flow", createdAt: at });
  }
  const count = async (pool: PostgresPool, table: string, column: string, ids: readonly string[]) =>
    Number((await pool.query(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ANY($1::text[])`, [[...ids]])).rows[0]?.n);

  it("retention on a store deletes an aged run's rows and keeps a running, a queued and a young run, and an Omega Agents session", async () => {
    const { store, pool } = await open("select");
    await plant(store, "aged-1"); await plant(store, "aged-2", "failed"); await plant(store, "aged-3", "cancelled");
    await plant(store, "young", "succeeded", new Date().toISOString());
    await plant(store, "paused-old", "paused");
    await plant(store, "agent-old", "succeeded", OLD, { studioAdapter: "omega-agent" });
    await store.index.queue({ id: "queued-old", workflowId: workflow.id, createdAt: OLD, workflow, input: { input: {} } } as never);
    await pool.query("UPDATE studio_runs SET updated_at = $1 WHERE id = 'queued-old'", [OLD]);

    const report = await store.retention.apply({ now: new Date() });
    expect(report.applied).toBe(true);
    expect([...report.deletedRunIds].sort()).toEqual(["aged-1", "aged-2", "aged-3"]);
    expect(report.skippedRunIds).toContain("agent-old");
    expect(await count(pool, "studio_runs", "id", ["aged-1", "aged-2", "aged-3"])).toBe(0);
    expect(await count(pool, "studio_run_links", "run_id", ["aged-1", "aged-2", "aged-3"])).toBe(0);
    expect(await count(pool, "studio_runs", "id", ["young", "paused-old", "agent-old", "queued-old"])).toBe(4);
  });

  it("STUDIO-KEPT-OUTCOME-EXPIRY-SWEEP: removes expired kept outcomes and preserves live ones on the database clock", async () => {
    const { store, pool } = await open("write_outcomes");
    await pool.query(`INSERT INTO studio_write_outcomes (key, fingerprint, status, body_json, expires_at)
      SELECT key, 'fp', 200, '{}', to_char((clock_timestamp() + lifetime) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      FROM (VALUES ('expired', interval '-1 hour'), ('live', interval '1 hour')) AS outcomes(key, lifetime)`);
    const keys = async () => (await pool.query("SELECT key FROM studio_write_outcomes ORDER BY key")).rows;
    expect(await keys()).toEqual([{ key: "expired" }, { key: "live" }]);

    // No request reuses either key. The retention pass's supplied run clock is deliberately behind both deadlines.
    expect((await store.retention.apply({ now: new Date(0) })).applied).toBe(true);
    expect(await keys()).toEqual([{ key: "live" }]);
  });

  it("a managed owner's retention deletes under its current admission and its revision lock", async () => {
    const { store, pool } = await open("gated");
    await admit(pool, 1, 0);
    await plant(store, "aged-1"); await plant(store, "aged-2");
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const report = await store.retention.apply({ now: new Date(), runtime: runtime(1) });
    expect([...report.deletedRunIds].sort()).toEqual(["aged-1", "aged-2"]);
    // One gate for the whole pass: every delete of it is the gate's own writes.
    expect(admission).toHaveBeenCalledTimes(1);
    expect(await count(pool, "studio_runs", "id", ["aged-1", "aged-2"])).toBe(0);
  });

  it("a legacy owner's retention deletes without a revision gate", async () => {
    const { store, pool } = await open("legacy");
    await plant(store, "aged-1");
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const report = await store.retention.apply({ now: new Date() });
    expect(report.deletedRunIds).toEqual(["aged-1"]);
    expect(admission).not.toHaveBeenCalled();
    expect(await count(pool, "studio_runs", "id", ["aged-1"])).toBe(0);
  });

  it("a managed owner whose revision is no longer current deletes nothing", async () => {
    const { store, pool } = await open("lost");
    await admit(pool, 1, 0);
    await admit(pool, 2, 1);
    await plant(store, "aged-1");
    await expect(store.retention.apply({ now: new Date(), runtime: runtime(1) })).rejects.toThrow("Revision ownership lost");
    expect(await count(pool, "studio_runs", "id", ["aged-1"])).toBe(1);
    expect(await count(pool, "studio_run_links", "run_id", ["aged-1"])).toBe(1);
  });

  it("a managed owner's retention waits for the deployment's revision lock", async () => {
    const { store, pool } = await open("locked");
    await admit(pool, 1, 0);
    await plant(store, "aged-1");
    const holder = await pool.connect();
    let done = false;
    let pending: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      await lockRevisionDeployment((text, values) => holder.query(text, values), "dep-1");
      pending = store.retention.apply({ now: new Date(), runtime: runtime(1) }).then(() => { done = true; });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(done).toBe(false);
      expect(await count(pool, "studio_runs", "id", ["aged-1"])).toBe(1);
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    await pending;
    expect(await count(pool, "studio_runs", "id", ["aged-1"])).toBe(0);
  });

  it("a run's policy is written in the transaction that starts the run: a start that fails leaves no policy", async () => {
    const { store, pool } = await open("start");
    const link = { runId: "started-1", threadId: null, entryId: "retained-flow", createdAt: NOW };
    await store.threads.recordRun(link, undefined, { runId: "started-1", durability: "exit", createdAt: NOW } as never);
    expect(JSON.parse(String((await pool.query("SELECT policy_json FROM studio_run_policies WHERE run_id = 'started-1'")).rows[0]?.policy_json))).toMatchObject({ durability: "exit" });
    // The same link again fails; the policy it carried is not written.
    await expect(store.threads.recordRun(link, undefined, { runId: "started-1", durability: "sync", createdAt: NOW } as never)).rejects.toThrow();
    expect(JSON.parse(String((await pool.query("SELECT policy_json FROM studio_run_policies WHERE run_id = 'started-1'")).rows[0]?.policy_json))).toMatchObject({ durability: "exit" });
  });

  it("a managed run start writes its policy in the admitted run's transaction", async () => {
    const { store, pool } = await open("admitted");
    await admit(pool, 1, 0);
    const link = { runId: "started-2", threadId: null, entryId: "retained-flow", createdAt: NOW };
    const revision = (store.index as unknown as { revision: { recordAdmittedRun(given: object): Promise<boolean> } }).revision;
    await revision.recordAdmittedRun({ runtime: runtime(1), link, policy: { runId: "started-2", multitaskStrategy: "reject", createdAt: NOW } });
    expect(JSON.parse(String((await pool.query("SELECT policy_json FROM studio_run_policies WHERE run_id = 'started-2'")).rows[0]?.policy_json))).toMatchObject({ multitaskStrategy: "reject" });
    await expect(revision.recordAdmittedRun({ runtime: runtime(1), link, policy: { runId: "started-2", multitaskStrategy: "enqueue", createdAt: NOW } })).rejects.toThrow();
    expect(JSON.parse(String((await pool.query("SELECT policy_json FROM studio_run_policies WHERE run_id = 'started-2'")).rows[0]?.policy_json))).toMatchObject({ multitaskStrategy: "reject" });
  });

  it("a stored policy reads back with its webhook and notices, and later marks keep what the start wrote", async () => {
    const { store, pool } = await open("view");
    await plant(store, "viewed", "succeeded", NOW);
    await store.threads.recordRun({ runId: "viewed-2", threadId: null, entryId: "retained-flow", createdAt: NOW }, undefined,
      { runId: "viewed-2", durability: "exit", onDisconnect: "cancel", createdAt: NOW } as never);
    await pool.query("INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES ('viewed-2', 'https://hooks.example.test/x', NULL, $1)", [NOW]);
    expect(await store.policies.get("viewed-2")).toMatchObject({ runId: "viewed-2", durability: "exit", onDisconnect: "cancel", webhook: true });
    await store.policies.markCancelled("viewed-2", "interrupted");
    expect(await store.policies.get("viewed-2")).toMatchObject({ durability: "exit", onDisconnect: "cancel", cancellationReason: "interrupted" });
    // A run with no policy row has none; marking it superseded gives it one.
    expect(await store.policies.get("viewed")).toBeUndefined();
    await store.policies.markCancelled("viewed", "interrupted");
    expect(await store.policies.get("viewed")).toBeUndefined();
    await store.policies.markSuperseded("viewed", "viewed-3", NOW);
    expect(await store.policies.get("viewed")).toMatchObject({ cancellationReason: "superseded", supersededBy: "viewed-3" });
  });

  it("a managed owner's policy mark is the deployment's current-admission gate, and a revision that is not current marks nothing", async () => {
    const { store, pool } = await open("mark");
    await admit(pool, 1, 0);
    await store.threads.recordRun({ runId: "marked", threadId: null, entryId: "retained-flow", createdAt: NOW }, undefined, { runId: "marked", createdAt: NOW } as never);
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    await store.policies.markCancelled("marked", "interrupted", runtime(1));
    expect(admission).toHaveBeenCalledTimes(1);
    expect(await store.policies.get("marked")).toMatchObject({ cancellationReason: "interrupted" });
    await admit(pool, 2, 1);
    await expect(store.policies.markSuperseded("marked", "marked-2", NOW, runtime(1))).rejects.toThrow("Revision ownership lost");
    expect(await store.policies.get("marked")).toMatchObject({ cancellationReason: "interrupted" });
    expect((await store.policies.get("marked"))?.supersededBy).toBeUndefined();
  });
});
