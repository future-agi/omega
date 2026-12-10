// Continue on the Postgres run store: the claim, attach and release go through the store's own promises, and a managed
// owner's go through its revision gates (the claim under the current admission, every later write under the run's
// attempt), as the SQLite Continue runs them inside its one SQLite write. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type WorkflowRunRecord, type WorkflowRunStore } from "@omega/core";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";
import type { StudioRunOwner } from "./run-index.js";
import type * as ContinueModule from "./continue.js";

// Loaded per test rather than imported, so a module that fails to load fails every test by name.
const load = (): Promise<typeof ContinueModule> => import("./continue.js");

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const ID = "continue-run";
const workflow: AgentWorkflow = {
  id: "continue-flow", name: "Continue flow", outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "decision" }, { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }],
  edges: [{ id: "input-mid", source: "input", target: "mid" }, { id: "mid-final", source: "mid", target: "final" }]
};
const input = { input: { value: "v" } };
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const managed = (attempt: string, revision = 1): StudioRunOwner => ({ pid: process.pid, server: "continue-server", attempt, runtime: runtime(revision) });
const legacy = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "continue-server", attempt });

/** Core's records for these runs: none is stored, so Continue continues from the index snapshot (own methods, as revisionContext reads them). */
function noCoreRecords(): WorkflowRunStore {
  return {
    get: async () => undefined,
    list: async () => [],
    save: async (record) => record as unknown as WorkflowRunRecord,
    saveIf: async () => undefined,
    saveIfOwned: async () => undefined
  } as unknown as WorkflowRunStore;
}

describe.skipIf(url === undefined || url === "")("Continue on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const schema = `omega_continue_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 3 });
    cleanups.push(() => store.close());
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    return { store, pool };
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
  const end = (pool: PostgresPool, revision: number) => pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(revision)]);

  /** A run paused at its first checkpoint, owned by no attempt: the steps and checkpoint are a real run's. */
  async function paused(store: PostgresStudioRunStore) {
    const run = await new AgentWorkflowRunner({}).run(workflow, input);
    const checkpoint = run.checkpoints[0]!;
    await store.index.start({
      id: ID, workflowId: workflow.id, traceId: run.traceId, executionId: ID, createdAt: run.startedAt, startedAt: run.startedAt,
      workflow, input, steps: run.steps.filter((step) => step.superstep <= checkpoint.superstep), checkpoints: [checkpoint], status: "paused"
    }, undefined);
    return checkpoint;
  }
  const context = (store: PostgresStudioRunStore) => ({ fixture: { workflow }, runs: noCoreRecords(), index: store.index, events: store.events });

  it("a managed revision continues a paused run on the Postgres store under its gates", async () => {
    const mod = await load();
    const { store, pool } = await open("gated");
    await admit(pool, 1, 0);
    const checkpoint = await paused(store);
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const attempt = vi.spyOn(PostgresRevisionOwnership.prototype, "withAttempt");
    const continuation = await mod.claimStudioContinuation(context(store), ID, {}, managed("c1"));
    expect(continuation.from.checkpoint.id).toBe(checkpoint.id);
    // The claim under the current admission, the attach under the run's attempt.
    expect(admission).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledTimes(1);
    const claimed = await store.index.get(ID);
    expect(claimed).toMatchObject({ status: "running" });
    expect(claimed?.owner?.attempt).toBe("c1");
    expect((await pool.query("SELECT owner_runtime FROM studio_runs WHERE id = $1", [ID])).rows[0]?.owner_runtime).toBe(key(1));

    await mod.releaseStudioContinuation(context(store), continuation);
    expect(attempt).toHaveBeenCalledTimes(2);
    const released = await store.index.get(ID);
    expect(released?.status).toBe("paused");
    expect(released?.owner).toBeUndefined();
  });

  it("a managed revision whose lease is gone cannot continue a paused run on the Postgres store; the run stays paused and unowned", async () => {
    const mod = await load();
    const { store, pool } = await open("gone");
    await admit(pool, 1, 0);
    await paused(store);
    await end(pool, 1);
    await expect(mod.claimStudioContinuation(context(store), ID, {}, managed("c2"))).rejects.toThrow("Revision ownership lost");
    const row = await store.index.get(ID);
    expect(row?.status).toBe("paused");
    expect(row?.owner).toBeUndefined();
    expect((await pool.query("SELECT owner_runtime FROM studio_runs WHERE id = $1", [ID])).rows[0]?.owner_runtime).toBeNull();
  });

  it("a Continue without a runtime claims and releases a paused run on the Postgres store", async () => {
    const mod = await load();
    const { store } = await open("legacy");
    await paused(store);
    const continuation = await mod.claimStudioContinuation(context(store), ID, {}, legacy("c3"));
    expect((await store.index.get(ID))?.owner?.attempt).toBe("c3");
    await mod.releaseStudioContinuation(context(store), continuation);
    const released = await store.index.get(ID);
    expect(released?.status).toBe("paused");
    expect(released?.owner).toBeUndefined();
  });
});
