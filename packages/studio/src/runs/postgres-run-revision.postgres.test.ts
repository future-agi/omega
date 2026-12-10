// The run-coupled managed-revision writes of the Postgres run store (postgres-run-revision.ts): each commits its ledger rows
// with the run rows in one transaction under the deployment's revision lock. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const runtime: RuntimeIdentity = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const key = runtimeKey(runtime)!;
const queued = (id: string) => ({ id, workflowId: workflow.id, createdAt: "2026-11-15T00:00:00.000Z", workflow, input: { input: "x" } });
const work = (runId: string, threadId: string | null = null) => ({ digest: "sha256:abc", run: { runId, threadId, request: { input: runId }, createdAt: "t", afterThread: false } });

describe.skipIf(url === undefined || url === "")("run-coupled revision writes on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string, admitted = true) {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const schema = `omega_run_revision_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 3 });
    cleanups.push(() => store.close());
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
      VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'active')`, [key]);
    if (admitted) {
      await pool.query("INSERT INTO studio_admission_ledger VALUES ('dep-1', 1, NULL, $1, NULL, NULL, NULL)", [key]);
      await pool.query("INSERT INTO studio_admission VALUES ('dep-1', 1, $1)", [key]);
    }
    return { store, pool };
  }
  const count = async (pool: PostgresPool, table: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);

  it("the queue row and its accepted work commit together; a refused admission writes neither (postgres)", async () => {
    const { store, pool } = await open("queue");
    await store.index.queueRevision(queued("q-1"), runtime, work("q-1"));
    expect((await store.index.get("q-1"))?.status).toBe("queued");
    expect((await pool.query("SELECT runtime_identity, state FROM studio_revision_work WHERE run_id = 'q-1'")).rows[0]).toEqual({ runtime_identity: key, state: "queued" });
    // A runtime that is not the current admission is refused, and nothing is left behind.
    const other: RuntimeIdentity = { ...runtime, revision: 2, runtimeId: "runtime-2", incarnation: "boot-2" };
    await expect(store.index.queueRevision(queued("q-2"), other, work("q-2"))).rejects.toThrow("Revision ownership lost");
    expect(await store.index.get("q-2")).toBeUndefined();
    expect(await count(pool, "studio_revision_work")).toBe(1);
    // A work row that cannot be written undoes the queue row (its run id is taken by q-1's work).
    await expect(store.index.queueRevision(queued("q-3"), runtime, work("q-1"))).rejects.toThrow();
    expect(await store.index.get("q-3")).toBeUndefined();
  });

  it("a queued run's end, its notice and the end of its accepted work commit together (postgres)", async () => {
    const { store, pool } = await open("end");
    await store.index.queueRevision(queued("q-1"), runtime, work("q-1"));
    expect(await store.index.endQueuedRevision("q-1", runtime, "failed", "2026-11-15T00:00:01.000Z")).toBe(true);
    expect((await store.index.get("q-1"))?.status).toBe("failed");
    expect((await pool.query("SELECT state FROM studio_revision_work WHERE run_id = 'q-1'")).rows[0]?.state).toBe("terminal");
    expect(await store.index.endQueuedRevision("q-1", runtime, "failed", "2026-11-15T00:00:02.000Z")).toBe(false);
    // Another runtime's accepted work is not this runtime's to end.
    await store.index.queueRevision(queued("q-2"), runtime, work("q-2"));
    await pool.query("UPDATE studio_revision_work SET runtime_identity = 'someone-else' WHERE run_id = 'q-2'");
    await expect(store.index.endQueuedRevision("q-2", runtime, "cancelled", "2026-11-15T00:00:03.000Z")).rejects.toThrow("Revision ownership lost");
    expect((await store.index.get("q-2"))?.status).toBe("queued");
  });

  it("settleWork ends the accepted work and frees the thread in the run store's transaction (postgres)", async () => {
    const { store, pool } = await open("settle");
    expect(await store.index.reserveThreadAdmission({ deploymentId: "dep-1", threadId: "t-1", runId: "r-1", attemptId: "r-1", runtime })).toEqual({ reserved: true });
    await store.index.queueRevision(queued("r-1"), runtime, work("r-1", "t-1"));
    expect(await store.index.settleWork("r-1", runtime, "terminal")).toBe(true);
    expect((await pool.query("SELECT state FROM studio_revision_work WHERE run_id = 'r-1'")).rows[0]?.state).toBe("terminal");
    expect(await count(pool, "studio_thread_admission")).toBe(0);
    expect(await store.index.settleWork("r-1", runtime, "terminal")).toBe(false);
  });

  it("a run start's link, reservation rename and ticket acceptance commit together (postgres)", async () => {
    const { store, pool } = await open("start");
    await pool.query(`INSERT INTO studio_admission_tickets (deployment_id, request_id, switch_generation, runtime_identity, state, created_at, deadline_at)
      VALUES ('dep-1', 'req-1', 1, $1, 'pending', 0, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000)`, [key]);
    await store.index.reserveThreadAdmission({ deploymentId: "dep-1", threadId: "t-1", runId: "attempt-1", attemptId: "attempt-1", runtime });
    const link = { runId: "run-1", threadId: "t-1", entryId: "entry", createdAt: "2026-11-15T00:00:00.000Z" };
    expect(await store.index.recordAdmittedRun({ runtime, link, admission: { threadId: "t-1", attemptId: "attempt-1" }, ticket: "req-1" })).toBe(true);
    expect((await pool.query("SELECT run_id, attempt_id FROM studio_thread_admission WHERE thread_id = 't-1'")).rows[0]).toEqual({ run_id: "run-1", attempt_id: "run-1" });
    expect((await store.threads.linkOf("run-1"))?.threadId).toBe("t-1");
    expect((await pool.query("SELECT state, run_id FROM studio_admission_tickets WHERE request_id = 'req-1'")).rows[0]).toEqual({ state: "consumed", run_id: "run-1" });
    // A start that does not hold the reservation renames nothing but still links.
    expect(await store.index.recordAdmittedRun({ runtime, link: { ...link, runId: "run-2" }, admission: { threadId: "t-1", attemptId: "nobody" } })).toBe(false);
    expect((await store.threads.linkOf("run-2"))?.threadId).toBe("t-1");
    // A refused link (a run linked twice) undoes the rename in the same transaction.
    await expect(store.index.recordAdmittedRun({ runtime, link, admission: { threadId: "t-1", attemptId: "run-1" } })).rejects.toThrow();
    expect((await pool.query("SELECT attempt_id FROM studio_thread_admission WHERE thread_id = 't-1'")).rows[0]?.attempt_id).toBe("run-1");
  });

  it("an expired owner's queued run without accepted work is cancelled with its lease revoked; one with accepted work is left to adoption (postgres)", async () => {
    const { store, pool } = await open("expired");
    await store.index.queueRevision(queued("plain"), runtime);
    await store.index.queueRevision(queued("kept"), runtime, work("kept"));
    expect(await store.index.hasQueuedWork("kept")).toBe(true);
    expect(await store.index.hasQueuedWork("plain")).toBe(false);
    // The owner's lease is still live: nothing is taken.
    expect(await store.index.cancelExpiredQueue("plain", runtime, "2026-11-15T00:00:01.000Z")).toBe(false);
    await pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key]);
    expect(await store.index.cancelExpiredQueue("kept", runtime, "2026-11-15T00:00:02.000Z")).toBe(false);
    expect((await store.index.get("kept"))?.status).toBe("queued");
    expect(await store.index.cancelExpiredQueue("plain", runtime, "2026-11-15T00:00:03.000Z")).toBe(true);
    expect((await store.index.get("plain"))?.status).toBe("cancelled");
    expect((await pool.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [key])).rows[0]?.phase).toBe("revoked");
    expect(await store.index.cancelExpiredQueue("plain", runtime, "2026-11-15T00:00:04.000Z")).toBe(false);
  });

  it("an expired owner's queued run whose accepted work names no code digest is cancelled with its work ended: no code can adopt it (postgres)", async () => {
    const { store, pool } = await open("unrecorded");
    // A server with no revision digest records its queued work under the marker "unrecorded", which no code's sha256 digest equals.
    await store.index.queueRevision(queued("orphan"), runtime, { ...work("orphan"), digest: "unrecorded" });
    // Not work for the orphan sweep to leave to adoption: no code can adopt it.
    expect(await store.index.hasQueuedWork("orphan")).toBe(false);
    expect((await pool.query("SELECT state FROM studio_revision_work WHERE run_id = 'orphan'")).rows[0]?.state).toBe("queued");
    expect(await store.index.cancelExpiredQueue("orphan", runtime, "2026-11-15T00:00:01.000Z")).toBe(false); // the owner's lease is live
    await pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key]);
    expect(await store.index.cancelExpiredQueue("orphan", runtime, "2026-11-15T00:00:02.000Z")).toBe(true);
    expect((await store.index.get("orphan"))?.status).toBe("cancelled");
    expect((await pool.query("SELECT state FROM studio_revision_work WHERE run_id = 'orphan'")).rows[0]?.state).toBe("cancelled");
    expect(await store.index.hasQueuedWork("orphan")).toBe(false);
  });
});
