// With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off), recovery of a managed-revision
// (runtime-stamped) run on the Postgres run store needs proof that the exact container of the recorded runtime
// incarnation stopped. An expired or revoked lease fences a writer; it is not that proof, so in overlap mode such a run
// stays unresolved: its lease, row and notices are unchanged, the drain read still shows it, and a recovery without a
// death receipt is refused. With the flag off, recovery is what it was. Two Postgres run store handles (each its own pool)
// on one database schema per case. It runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the suite is
// reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { recoverInterruptedRun, recoverInterruptedRuns } from "./interrupted-recovery.js";
import { openPostgresPool, query, transaction, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema, PostgresStudioRunStore } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";
import type { StudioRunOwner, StudioRunStart } from "./run-index.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const drainModule: Record<string, unknown> = await import("./postgres-revision-drain.js").catch(() => ({}));
const recoveryModule: Record<string, unknown> = await import("./postgres-revision-recovery.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gate = (...args: any[]) => Promise<any>;
function P(name: string): Gate {
  const value = drainModule[name] ?? recoveryModule[name];
  if (typeof value !== "function") throw new Error(`postgres-revision-drain or postgres-revision-recovery does not export ${name}`);
  return value as Gate;
}

type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };
const pools: PostgresPool[] = [];
const schemas: string[] = [];
let cases = 0;
async function closeAll(): Promise<void> {
  for (const pool of pools.splice(0).reverse()) await pool.end();
  for (const schema of schemas.splice(0)) await dropPostgresStudioRunStoreSchema(url!, schema);
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeAll();
});

const at = "2026-11-18T00:00:00.000Z";
const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = { id: "overlap-flow", name: "Overlap flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const runtime = (incarnation: string): RuntimeIdentity => ({ deploymentId: "overlap-deployment", revision: 1, runtimeId: "overlap-runtime", incarnation });
// Every owner has this process's PID: equal PIDs in the local namespace say nothing about which incarnation is alive.
const owner = (incarnation: string): RevisionOwner => ({ pid: process.pid, server: "overlap-server", attempt: `attempt-${incarnation}`, runtime: runtime(incarnation) });
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId, executionId: id, createdAt: at, startedAt: at, workflow, input: { input: "fixture" }, steps: [], checkpoints: []
});
const sql = (pool: PostgresPool, text: string, values: readonly unknown[] = []) => query(pool, "overlap test", text, values);

interface Handle { readonly pool: PostgresPool; readonly store: PostgresStudioRunStore }
/** Two Postgres run store handles on one schema, with run events on (so a recovery would queue a notice); overlap as given. */
async function pair(overlap: boolean): Promise<{ first: Handle; second: Handle }> {
  if (overlap) vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  else vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "");
  const schema = `omega_revision_overlap_${process.pid}_${String(cases += 1)}`;
  schemas.push(schema);
  const open = async (): Promise<Handle> => {
    const pool = await openPostgresPool(url!, schema, 4);
    pools.push(pool);
    await migratePostgresRunStore(pool, schema);
    return { pool, store: new PostgresStudioRunStore(pool, { runEvents: { environment: "preview", revision: 1 } }, overlap) };
  };
  return { first: await open(), second: await open() };
}
/** As the ownership gate's activate from no admission: the ledger row, the admission at generation 1, the lease active. */
function activate(pool: PostgresPool, a: RevisionOwner) {
  return transaction(pool, "activate", async (tx) => {
    await tx("INSERT INTO studio_admission_ledger VALUES ($1, 1, NULL, $2, NULL, NULL, NULL)", [a.runtime.deploymentId, runtimeKey(a.runtime)]);
    await tx("INSERT INTO studio_admission VALUES ($1, 1, $2)", [a.runtime.deploymentId, runtimeKey(a.runtime)]);
    await tx("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [runtimeKey(a.runtime)]);
  });
}
/** A runtime-stamped run "run" owned by `a`, admitted at generation 1. */
async function admitted(handle: Handle, a: RevisionOwner): Promise<void> {
  expect(await handle.store.index.leases.register(a.runtime, 300_000)).toBe(1);
  await activate(handle.pool, a);
  await handle.store.index.start(start("run"), a);
}
function expire(handle: Handle, a: RevisionOwner) {
  // An already-expired lease whose owner was never stopped: production has no caller-supplied timestamp.
  return sql(handle.pool, "UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [runtimeKey(a.runtime)]);
}
/** Everything recovery could change, read as stored: the lease row, the run row and the notice count. */
async function state(handle: Handle, a: RevisionOwner) {
  return {
    lease: (await sql(handle.pool, "SELECT * FROM studio_runtime_leases WHERE identity = $1", [runtimeKey(a.runtime)])).rows[0],
    run: (await sql(handle.pool, "SELECT *, encode(convert_to(steps_json, 'UTF8'), 'hex') AS steps_bytes FROM studio_runs WHERE id = 'run'")).rows[0],
    notices: Number((await sql(handle.pool, "SELECT COUNT(*) AS n FROM studio_run_notices")).rows[0]?.n)
  };
}
/** Both recovery entries, from the peer's store: the startup scan and the per-run read. */
async function recoverBoth(handle: Handle): Promise<{ scan: string[]; one: boolean }> {
  const scan = await recoverInterruptedRuns(handle.store.index);
  const entry = await handle.store.index.get("run");
  expect(entry).toBeDefined();
  const one = await recoverInterruptedRun(handle.store.index, entry!);
  return { scan, one };
}
const noProof = (a: RevisionOwner, replacement: RevisionOwner) => ({ deploymentId: a.runtime.deploymentId, oldRuntime: a.runtime, replacementRuntime: replacement.runtime,
  revisionDigest: "sha256:overlap", containerId: "container-1", expectedGeneration: 1, resultingGeneration: 2, kind: "admission" });

describe.skipIf(url === undefined || url === "")("postgres managed-revision recovery under OMEGA_DEPLOY_REVISION_OVERLAP (OMEGA_TEST_POSTGRES_URL)", () => {
  it("same PID in different runtime incarnations cannot recover a live peer run (postgres)", async () => {
    const readRevisionDrain = P("readRevisionDrain");
    for (const overlap of [true, false]) {
      const { first, second } = await pair(overlap);
      const a = owner("boot-1");
      await admitted(first, a);
      // The peer: the same runtime and PID, another incarnation, with its own lease.
      const b = owner("boot-2");
      expect(await second.store.index.leases.register(b.runtime, 300_000)).toBe(1);
      const before = await state(second, a);
      expect(before.run?.status, `overlap=${String(overlap)}`).toBe("running");
      expect(await recoverBoth(second), `overlap=${String(overlap)}`).toEqual({ scan: [], one: false });
      expect(await state(first, a), `overlap=${String(overlap)}`).toEqual(before);
      expect((await second.store.index.get("run"))?.owner).toEqual(a);
      await expect(first.store.index.leases.renew(a.runtime, 1, 300_000), `overlap=${String(overlap)}`).resolves.toBe(2);
      // The live peer's run is still in its drain, read from the same Postgres tables.
      if (overlap) expect(await readRevisionDrain(second.pool, "overlap-deployment", a.runtime)).toMatchObject({ complete: false, runs: ["run"] });
      else await expect(readRevisionDrain(second.pool, "overlap-deployment", a.runtime)).rejects.toThrow("Revision overlap is not enabled");
      await closeAll();
    }
  });

  it("expired identity cannot renew or recover without proven death (postgres)", async () => {
    const recordRevisionRecovery = P("recordRevisionRecovery");
    // Arm 1: the lease ran out, but its owner was not stopped.
    {
      const { first, second } = await pair(true);
      const a = owner("boot-1");
      await admitted(first, a);
      await expire(first, a);
      await expect(first.store.index.leases.renew(a.runtime, 1, 300_000), "an exact sequence cannot renew an expired lease").rejects.toThrow();
      const before = await state(second, a);
      expect(before.lease?.phase).toBe("active");
      expect(before.lease?.sequence).toBe(1);
      expect(before.run?.status).toBe("running");
      expect(before.notices).toBe(0);
      expect(await recoverBoth(second)).toEqual({ scan: [], one: false });
      expect(await second.store.index.endExpiredRevision("run", a, at)).toBeUndefined();
      // An expired lease is no death receipt: the recovery gate refuses it too.
      expect(await recordRevisionRecovery(second.pool, noProof(a, owner("boot-2")))).toEqual({ recorded: false, reason: "no_proof" });
      expect(await state(second, a)).toEqual(before);
      expect(await state(first, a)).toEqual(before);
      await closeAll();
    }
    // Arm 2: a revoked lease fences the writer; it does not say the container stopped.
    {
      const { first, second } = await pair(true);
      const a = owner("boot-1");
      await admitted(first, a);
      expect(await second.store.index.leases.expire(a.runtime, 1)).toBe(2);
      const before = await state(second, a);
      expect(before.lease?.phase).toBe("revoked");
      expect(before.lease?.sequence).toBe(2);
      expect(before.run?.status).toBe("running");
      expect(before.notices).toBe(0);
      expect(await recoverBoth(second)).toEqual({ scan: [], one: false });
      expect(await second.store.index.endExpiredRevision("run", a, at)).toBeUndefined();
      expect(await recordRevisionRecovery(second.pool, noProof(a, owner("boot-2")))).toEqual({ recorded: false, reason: "no_proof" });
      expect(await state(second, a)).toEqual(before);
      expect(Number((await sql(first.pool, "SELECT COUNT(*) AS n FROM studio_revision_recoveries")).rows[0]?.n)).toBe(0);
    }
  });

  it("flag off keeps today's behavior (postgres)", async () => {
    const recordRevisionRecovery = P("recordRevisionRecovery");
    // Arm 1: the path with no admission row (a prepared lease, the run stamped without the gate): interrupted, lease revoked.
    {
      const { first, second } = await pair(false);
      const a = owner("boot-1");
      expect(await first.store.index.leases.register(a.runtime, 300_000)).toBe(1);
      await first.store.index.start(start("run"), a);
      expect(Number((await sql(first.pool, "SELECT COUNT(*) AS n FROM studio_admission")).rows[0]?.n)).toBe(0);
      await expire(first, a);
      expect(await recoverInterruptedRuns(second.store.index)).toEqual(["run"]);
      const after = await state(first, a);
      expect(after.run?.status).toBe("interrupted");
      expect(after.run?.owner_attempt).toBeNull();
      expect(after.lease?.phase).toBe("revoked");
      expect(after.lease?.sequence).toBe(2);
      expect(after.notices).toBe(1);
      // The managed-revision recovery gate stays shut with the flag off.
      await expect(recordRevisionRecovery(second.pool, noProof(a, owner("boot-2")))).rejects.toThrow("Revision overlap is not enabled");
      await closeAll();
    }
    // Arm 2: core's saved records are not in this database (runs/postgres-run-endings.ts), so a gone owner's admitted run
    // is interrupted, fenced on its attempt, with its notice queued; the SQLite store ends it as core saved it.
    {
      const { first, second } = await pair(false);
      const a = owner("boot-1");
      await admitted(first, a);
      await expire(first, a);
      const entry = await second.store.index.get("run");
      expect(await recoverInterruptedRun(second.store.index, entry!)).toBe(true);
      const after = await state(first, a);
      expect(after.run?.status).toBe("interrupted");
      expect(after.lease?.phase).toBe("revoked");
      expect(after.notices).toBe(1);
      await expect(recordRevisionRecovery(second.pool, noProof(a, owner("boot-2")))).rejects.toThrow("Revision overlap is not enabled");
    }
  });
});
