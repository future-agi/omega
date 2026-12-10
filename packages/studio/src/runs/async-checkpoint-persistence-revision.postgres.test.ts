// A managed revision's attempt on the Postgres run store: the async recorder records it, and every write it makes commits
// inside the matching revision gate (one transaction under the deployment's revision lock, with the lease fence), so the
// ownership check and the write commit together or not at all. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent } from "@omega/core";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";
import type * as AsyncRecorderModule from "./async-checkpoint-persistence.js";

// Loaded per test rather than imported, so a module that fails to load fails every test by name.
const load = (): Promise<typeof AsyncRecorderModule> => import("./async-checkpoint-persistence.js");

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const workflow: AgentWorkflow = {
  id: "managed-recorder", name: "Managed recorder", outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "mid", kind: "decision" }, { id: "final", kind: "output", config: { inputFrom: "nodes.input" } }],
  edges: [{ id: "input-mid", source: "input", target: "mid" }, { id: "mid-final", source: "mid", target: "final" }]
};
const input = { input: { value: "v" } };
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const owner = (attempt: string, revision = 1) => ({ pid: process.pid, server: "managed-recorder-server", attempt, runtime: runtime(revision) });

describe.skipIf(url === undefined || url === "")("a managed revision's attempt on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    const schema = `omega_managed_recorder_${label}_${String(process.pid)}`;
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
  const count = async (pool: PostgresPool, table: "studio_runs" | "studio_run_events") =>
    Number((await pool.query(`SELECT COUNT(*)::integer AS n FROM ${table}`)).rows[0]?.n ?? 0);

  it("a managed revision's run on the Postgres store is recorded under its gates: start, events, checkpoint and settle", async () => {
    const mod = await load();
    const { store, pool } = await open("gated");
    await admit(pool, 1, 0);
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const attempt = vi.spyOn(PostgresRevisionOwnership.prototype, "withAttempt");
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m1"), { kind: "new", workflow, input }, true);
    expect(recorder).toBeInstanceOf(mod.AsyncStudioRunRecorder);
    const seen: AgentWorkflowStreamEvent[] = [];
    const run = await new AgentWorkflowRunner({
      onEvent: async (event) => { seen.push(event); const recorded = await recorder.record(event); expect(recorded.seq).toBe(seen.length); }
    }).run(workflow, input);
    expect(run.status).toBe("succeeded");
    const runId = recorder.runId!;
    // The first event starts the run under the current admission; every later event, and the settle, under the run's attempt.
    expect(admission).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledTimes(seen.length - 1);
    const running = await store.index.get(runId);
    expect(running).toMatchObject({ status: "running" });
    expect(running?.owner?.attempt).toBe("m1");
    expect(running?.checkpoints.length).toBeGreaterThan(0);
    expect((await store.events.list(runId)).map((row) => row.seq)).toEqual(seen.map((_event, i) => i + 1));
    expect((await pool.query("SELECT owner_runtime FROM studio_runs WHERE id = $1", [runId])).rows[0]?.owner_runtime).toBe(key(1));

    expect(await recorder.settle(run)).toBe("succeeded");
    expect(attempt).toHaveBeenCalledTimes(seen.length);
    const settled = await store.index.get(runId);
    expect(settled?.status).toBe("succeeded");
    expect(settled?.owner).toBeUndefined();
  });

  it("a managed revision whose lease is gone cannot record a run on the Postgres store, and no row is written", async () => {
    const mod = await load();
    const { store, pool } = await open("gone");
    await admit(pool, 1, 0);
    await end(pool, 1);
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m2"), { kind: "new", workflow, input }, true);
    const failures: unknown[] = [];
    const run = await new AgentWorkflowRunner({
      onEvent: async (event) => { try { await recorder.record(event); } catch (error) { failures.push(error); throw error; } }
    }).run(workflow, input).catch((error: unknown) => ({ status: "rejected", error }));
    expect(run.status === "succeeded").toBe(false);
    expect(failures.length).toBeGreaterThan(0);
    expect((failures[0] as Error).message).toBe("Revision ownership lost");
    // The refused start rolled back with its gate: no run row, no event, and no durable id kept for a row that does not exist.
    expect(await count(pool, "studio_runs")).toBe(0);
    expect(await count(pool, "studio_run_events")).toBe(0);
    expect(recorder.runId).toBeUndefined();
  });

  const queue = (pool: PostgresPool, id: string) => pool.query(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
    VALUES ($1, 'managed-recorder', 'queued', 0, '', 't', 't', 't', '{}', '{}', '[]', '[]')`, [id]);
  const policy = (revision: number) => () => JSON.stringify({ runId: "q-1", createdAt: "t", queuedBy: { pid: 1, server: "s", runtime: runtime(revision) } });

  it("a managed revision starts a queued run it accepted on the Postgres store under the queued-run gate", async () => {
    const mod = await load();
    const { store, pool } = await open("queued");
    await admit(pool, 1, 0);
    await queue(pool, "q-1");
    const queued = vi.spyOn(PostgresRevisionOwnership.prototype, "withQueuedRun");
    const admission = vi.spyOn(PostgresRevisionOwnership.prototype, "withCurrentAdmission");
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m4"),
      { kind: "new", workflow, input, runId: "q-1", createdAt: "t" }, true, policy(1));
    const run = await new AgentWorkflowRunner({ onEvent: async (event) => { await recorder.record(event); } }).run(workflow, input);
    expect(recorder.runId).toBe("q-1");
    expect(queued).toHaveBeenCalledTimes(1);
    expect(admission).not.toHaveBeenCalled();
    expect((await store.index.get("q-1"))?.owner?.attempt).toBe("m4");
    expect(await recorder.settle(run)).toBe("succeeded");
    expect((await store.index.get("q-1"))?.status).toBe("succeeded");
  });

  it("a queued run another boot accepted is not started by this revision on the Postgres store, and stays queued", async () => {
    const mod = await load();
    const { store, pool } = await open("queued_other");
    await admit(pool, 1, 0);
    await queue(pool, "q-1");
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m5"),
      { kind: "new", workflow, input, runId: "q-1", createdAt: "t" }, true, policy(2));
    const failures: unknown[] = [];
    await new AgentWorkflowRunner({
      onEvent: async (event) => { try { await recorder.record(event); } catch (error) { failures.push(error); throw error; } }
    }).run(workflow, input).catch(() => undefined);
    expect((failures[0] as Error).message).toBe("Revision ownership lost");
    const row = await store.index.get("q-1");
    expect(row?.status).toBe("queued");
    expect(row?.owner).toBeUndefined();
    expect(await count(pool, "studio_run_events")).toBe(0);
  });

  /** The queued run's accepted work, owned by `revision`'s runtime: on the Postgres store the owner of queued work. */
  const accept = (pool: PostgresPool, id: string, revision: number) => pool.query(`INSERT INTO studio_revision_work
    (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, request_json, revision_digest, accepted_at, state)
    VALUES ('dep-1', $1, $2, 1, $1, '{}', 'digest', (extract(epoch from clock_timestamp()) * 1000)::bigint, 'queued')`, [id, key(revision)]);

  it("a queued run whose accepted work this runtime owns starts on the Postgres store even when the policy's queuedBy names another", async () => {
    const mod = await load();
    const { store, pool } = await open("work_owner");
    await admit(pool, 1, 0);
    await queue(pool, "q-1");
    await accept(pool, "q-1", 1);
    // The policy is advice written after the commit that moved the work: here it still names another runtime.
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m6"),
      { kind: "new", workflow, input, runId: "q-1", createdAt: "t" }, true, policy(2));
    const run = await new AgentWorkflowRunner({ onEvent: async (event) => { await recorder.record(event); } }).run(workflow, input);
    expect((await store.index.get("q-1"))?.owner?.attempt).toBe("m6");
    expect(await recorder.settle(run)).toBe("succeeded");
  });

  it("a queued run whose accepted work another runtime owns is not started on the Postgres store, whatever the policy says", async () => {
    const mod = await load();
    const { store, pool } = await open("work_other");
    await admit(pool, 1, 0);
    await queue(pool, "q-1");
    await accept(pool, "q-1", 2);
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m7"),
      { kind: "new", workflow, input, runId: "q-1", createdAt: "t" }, true, policy(1));
    const failures: unknown[] = [];
    await new AgentWorkflowRunner({
      onEvent: async (event) => { try { await recorder.record(event); } catch (error) { failures.push(error); throw error; } }
    }).run(workflow, input).catch(() => undefined);
    expect((failures[0] as Error).message).toBe("Revision ownership lost");
    const row = await store.index.get("q-1");
    expect(row?.status).toBe("queued");
    expect(row?.owner).toBeUndefined();
    expect(await count(pool, "studio_run_events")).toBe(0);
  });

  it("a managed revision that lost admission mid-run fails its attempt at the next write; nothing later is written", async () => {
    const mod = await load();
    const { store, pool } = await open("lost");
    await admit(pool, 1, 0);
    const recorder = mod.createStudioAttemptRecorder(store.index, store.events, owner("m3"), { kind: "new", workflow, input }, true);
    const failures: unknown[] = [];
    let recorded = 0;
    const run = await new AgentWorkflowRunner({
      onEvent: async (event) => {
        try {
          await recorder.record(event);
          recorded += 1;
          // After the second stored event a newer revision is admitted and this runtime's lease ends: a draining runtime with a
          // live lease still finishes its attempts (as on SQLite), so the ownership this attempt loses is its lease.
          if (recorded === 2) { await admit(pool, 2, 1); await end(pool, 1); }
        } catch (error) { failures.push(error); throw error; }
      }
    }).run(workflow, input).catch((error: unknown) => ({ status: "rejected", error }));
    expect(run.status === "succeeded").toBe(false);
    expect((failures[0] as Error).message).toBe("Revision ownership lost");
    const runId = recorder.runId!;
    expect((await store.events.list(runId)).map((row) => row.seq)).toEqual([1, 2]);
    // Every later event is refused without a write, and the settle is refused under the same gate: the row stays as it was.
    await expect(recorder.record({ kind: "workflow.completed" } as unknown as AgentWorkflowStreamEvent)).rejects.toThrow("Revision ownership lost");
    expect(await count(pool, "studio_run_events")).toBe(2);
    await expect(recorder.settle({ status: "failed", steps: [], checkpoints: [] } as unknown as Parameters<typeof recorder.settle>[0], "failed")).rejects.toThrow("Revision ownership lost");
    const row = await store.index.get(runId);
    expect(row?.status).toBe("running");
    expect(row?.owner?.attempt).toBe("m3");
  });
});
