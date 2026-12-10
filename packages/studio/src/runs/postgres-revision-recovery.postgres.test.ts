// Recovery mapping, death-proof validation, the atomic accepted-owner transfer and the composed owner recovery on the
// Postgres run store. Two pools on one database schema per case, with revision overlap on (the default;
// OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). Rows another ledger gate writes (leases, admission, work, threads,
// tickets, obligations) are inserted as that gate stores them. Claimed cron firings are not in this database: the
// transfer moves them through the caller's `moveFirings`, here an in-memory list. It runs only when
// OMEGA_TEST_POSTGRES_URL names a database; without it the suite is reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NOW_MS, openPostgresPool, query, transaction, type PostgresPool } from "./postgres-connection.js";
import { liveAttempt } from "./postgres-run-endings.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { PostgresStudioRuntimeLeases } from "./postgres-runtime-leases.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const recoveryModule: Record<string, unknown> = await import("./postgres-revision-recovery.js").catch(() => ({}));
const drainModule: Record<string, unknown> = await import("./postgres-revision-drain.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gate = (...args: any[]) => Promise<any>;
function P(name: string): Gate {
  const value = recoveryModule[name];
  if (typeof value !== "function") throw new Error(`postgres-revision-recovery does not export ${name}`);
  return value as Gate;
}
function D(name: string): Gate {
  const value = drainModule[name];
  if (typeof value !== "function") throw new Error(`postgres-revision-drain does not export ${name}`);
  return value as Gate;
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
const sql = (pool: PostgresPool, text: string, values: readonly unknown[] = []) => query(pool, "recovery test", text, values);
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
async function admitted() {
  const schema = `omega_revision_recovery_${process.pid}_${String(cases += 1)}`;
  schemas.push(schema);
  const open = async () => {
    const pool = await openPostgresPool(url!, schema, 4);
    pools.push(pool);
    await migratePostgresRunStore(pool, schema);
    return pool;
  };
  const first = await open(), second = await open();
  await register(first, 1);
  await activate(first, 1, 0);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
const proof = (extra: Record<string, unknown> = {}) => ({ receiptId: "death-1", deploymentId: "dep-1", containerId: "container-1", incarnation: "boot-1", ...extra });
const recovery = (extra: Record<string, unknown> = {}) => ({
  deploymentId: "dep-1", oldRuntime: runtime(1), replacementRuntime: runtime(2), revisionDigest: "sha256:abc", containerId: "container-1",
  expectedGeneration: 1, resultingGeneration: 2, kind: "admission", deathProof: proof(), ...extra });
const rows = async (pool: PostgresPool) => (await sql(pool, "SELECT * FROM studio_revision_recoveries")).rows;

describe.skipIf(url === undefined || url === "")("postgres revision recovery (OMEGA_TEST_POSTGRES_URL)", () => {
  describe("recovery schema", () => {
    it("is created with the planned columns when a store opens (postgres)", async () => {
      const { first } = await admitted();
      await P("setupRevisionRecovery")(first);
      expect((await sql(first, `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'studio_revision_recoveries'
        ORDER BY ordinal_position`)).rows.map((c) => c.column_name)).toEqual([
        "deployment_id", "old_identity", "replacement_identity", "revision_digest", "container_id", "death_receipt_id",
        "expected_generation", "resulting_generation", "kind", "completed_at"]);
    });
  });

  describe("death-proof validation", () => {
    it("lease expiry alone never authorizes replacement (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      await sql(first, "UPDATE studio_runtime_leases SET expires_at = 0");
      expect(await recordRevisionRecovery(second, recovery({ deathProof: undefined }))).toEqual({ recorded: false, reason: "no_proof" });
      expect(await recordRevisionRecovery(second, recovery({ deathProof: {} }))).toEqual({ recorded: false, reason: "no_proof" });
      expect(await rows(first)).toEqual([]);
    });

    it.each([
      ["another incarnation", { incarnation: "boot-9" }],
      ["another container", { containerId: "container-9" }],
      ["another deployment", { deploymentId: "dep-2" }],
      ["a pid instead of a container", { containerId: 4242 }]
    ])("a proof for %s is refused and writes nothing (postgres)", async (_name, override) => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      expect(await recordRevisionRecovery(second, recovery({ deathProof: proof(override) }))).toEqual({ recorded: false, reason: "proof_mismatch" });
      expect(await rows(first)).toEqual([]);
    });

    it("refuses a recovery that names a stale generation or a runtime that does not own admission (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      expect(await recordRevisionRecovery(second, recovery({ expectedGeneration: 7, resultingGeneration: 8 }))).toEqual({ recorded: false, reason: "generation" });
      expect(await recordRevisionRecovery(second, recovery({ oldRuntime: runtime(2), replacementRuntime: runtime(3), deathProof: proof({ incarnation: "boot-2" }) }))).toEqual({ recorded: false, reason: "generation" });
      expect(await rows(first)).toEqual([]);
    });

    it("never lets the generation stay or decrease, and validates every field (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      for (const bad of [{ resultingGeneration: 1 }, { resultingGeneration: 0 }, { kind: "other" }, { revisionDigest: "" }, { containerId: "" }, { expectedGeneration: 1.5 }]) {
        await expect(recordRevisionRecovery(second, recovery(bad))).rejects.toThrow("Invalid revision recovery");
      }
      expect(await rows(first)).toEqual([]);
    });
  });

  describe("recording and idempotency", () => {
    it("records the mapping once, visible from the other connection (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery"), readRevisionRecovery = P("readRevisionRecovery");
      const { first, second } = await admitted();
      const done = await recordRevisionRecovery(second, recovery());
      expect(done).toMatchObject({ recorded: true, replayed: false, mapping: { deploymentId: "dep-1", kind: "admission", expectedGeneration: 1, resultingGeneration: 2, deathReceiptId: "death-1", containerId: "container-1" } });
      expect(typeof done.mapping.completedAt).toBe("number");
      expect(await readRevisionRecovery(first, "dep-1", runtime(1))).toEqual(done.recorded ? done.mapping : undefined);
      expect(await rows(first)).toHaveLength(1);
      // Recording never moves admission: that is the transfer's work.
      expect((await sql(first, "SELECT generation FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0]?.generation).toBe(1);
    });

    it("duplicate death receipt returns the same recovery mapping (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      const one = await recordRevisionRecovery(second, recovery());
      const two = await recordRevisionRecovery(first, recovery());
      expect(two).toMatchObject({ recorded: true, replayed: true });
      expect(two.recorded && one.recorded && two.mapping).toEqual(one.recorded ? one.mapping : null);
      expect(await rows(first)).toHaveLength(1);
    });

    it("a reused receipt or replacement for different content is refused (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      await recordRevisionRecovery(second, recovery());
      expect(await recordRevisionRecovery(first, recovery({ revisionDigest: "sha256:other" }))).toEqual({ recorded: false, reason: "receipt_conflict" });
      expect(await recordRevisionRecovery(first, recovery({ oldRuntime: { ...runtime(1), runtimeId: "runtime-1b" }, deathProof: proof() }))).toMatchObject({ recorded: false });
      expect(await rows(first)).toHaveLength(1);
    });

    it("refuses a second recovery of the same old runtime with another receipt (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery");
      const { first, second } = await admitted();
      await recordRevisionRecovery(second, recovery());
      expect(await recordRevisionRecovery(first, recovery({ deathProof: proof({ receiptId: "death-2" }) }))).toEqual({ recorded: false, reason: "already_recovered" });
      expect(await rows(first)).toHaveLength(1);
    });
  });

  describe("flag off", () => {
    it("refuses every call while OMEGA_DEPLOY_REVISION_OVERLAP is not 1 and writes nothing (postgres)", async () => {
      const recordRevisionRecovery = P("recordRevisionRecovery"), readRevisionRecovery = P("readRevisionRecovery");
      const { first } = await admitted();
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      await expect(recordRevisionRecovery(first, recovery())).rejects.toThrow("Revision overlap is not enabled");
      await expect(readRevisionRecovery(first, "dep-1", runtime(1))).rejects.toThrow("Revision overlap is not enabled");
      expect(await rows(first)).toEqual([]);
    });
  });

  // The atomic accepted-owner transfer. Everything a dead runtime owned moves to its replacement in one transaction.
  const AT = "2026-11-19T00:00:00.000Z";
  interface Firing { cron_id: string; scheduled_at: string; idempotency_key: string; state: string; owner_runtime: string; admitted_generation: number; reserved_run_id: string }
  /** Revision 1 (dead) owns work with a thread hold, a running run, a claimed firing, a notice claim and obligations; revision 2 is prepared. */
  async function owned(extra: { digest?: string } = {}) {
    const recordRevisionRecovery = P("recordRevisionRecovery");
    const both = await admitted();
    const { first, second } = both;
    await sql(first, `INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
      VALUES ('dep-1', 'run-1', $1, 1, 'run-1', 'thread-1', $2, $3, ${NOW_MS}, 'queued')`, [key(1), JSON.stringify({ input: "hi" }), extra.digest ?? "sha256:abc"]);
    await sql(first, "INSERT INTO studio_thread_admission VALUES ('dep-1', 'thread-1', 'run-1', 'run-1', $1)", [key(1)]);
    await sql(first, `INSERT INTO studio_runs (id, workflow_id, status, owner_attempt, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json,
      checkpoints_json, owner_runtime) VALUES ('run-2', 'flow', 'running', 'attempt-old', 1, 'trace', $1, $1, $1, '{}', '{}', '[]', '[]', $2)`, [AT, key(1)]);
    const firings: Firing[] = [{ cron_id: "cron-1", scheduled_at: AT, idempotency_key: "idem-1", state: "claimed", owner_runtime: key(1), admitted_generation: 1, reserved_run_id: "run-cron" }];
    const moveFirings = (from: string, to: string) => firings.filter((firing) => firing.owner_runtime === from && firing.state === "claimed").map((firing) => { firing.owner_runtime = to; return 1; }).length;
    await sql(first, "INSERT INTO studio_notice_claims VALUES ('notice-1', 'dep-1', $1)", [key(1)]);
    for (const [kind, objectId] of [["notice", "notice-1"], ["cleanup", "handle-1"]] as const) await D("recordDrainObligation")(first, { deploymentId: "dep-1", runtime: runtime(1), kind, objectId });
    await register(second, 2);
    return { ...both, firings, moveFirings, record: (more: Record<string, unknown> = {}) => recordRevisionRecovery(second, recovery(more)) };
  }
  const TABLES = [["studio_revision_work", "run_id"], ["studio_thread_admission", "deployment_id, thread_id"], ["studio_notice_claims", "notice_id"],
    ["studio_revision_obligations", "deployment_id, runtime_identity, kind, object_id"]] as const;
  const snapshot = (pool: PostgresPool) => Promise.all(TABLES.map(async ([table, order]) => (await sql(pool, `SELECT * FROM ${table} ORDER BY ${order}`)).rows));
  const pendingTransfer = async (pool: PostgresPool) => (await sql(pool, "SELECT runtime_identity, kind, state FROM studio_revision_obligations WHERE object_id LIKE 'transfer:%'")).rows;

  describe("atomic accepted-owner transfer", () => {
    it("dead predecessor transfer preserves old digest and firing identity while fencing the old attempt (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, record, firings, moveFirings } = await owned();
      expect(await record()).toMatchObject({ recorded: true });
      const before = (await sql(first, "SELECT accepted_at, revision_digest, admitted_generation, request_json FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0];
      const done = await transferRevisionOwnership(second, "dep-1", runtime(1), false, moveFirings);
      expect(done).toMatchObject({ transferred: true, moved: { work: 1, threads: 1, firings: 1, notices: 1, runs: 1 } });
      expect((await sql(first, "SELECT runtime_identity, accepted_at, revision_digest, admitted_generation, request_json FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0])
        .toMatchObject({ ...before, runtime_identity: key(2) });
      expect((await sql(first, "SELECT runtime_identity FROM studio_thread_admission WHERE thread_id = 'thread-1'")).rows[0]?.runtime_identity).toBe(key(2));
      expect(firings[0]).toMatchObject({ owner_runtime: key(2), idempotency_key: "idem-1", scheduled_at: AT, reserved_run_id: "run-cron", admitted_generation: 1 });
      expect((await sql(first, "SELECT runtime_identity FROM studio_notice_claims WHERE notice_id = 'notice-1'")).rows[0]?.runtime_identity).toBe(key(2));
      // The old attempt is fenced: the run's owner and attempt moved, so the dead runtime's attempt can write nothing.
      const moved = (await sql(first, "SELECT owner_runtime, owner_attempt FROM studio_runs WHERE id = 'run-2'")).rows[0];
      expect(moved?.owner_runtime).toBe(key(2));
      expect(moved?.owner_attempt).not.toBe("attempt-old");
      await expect(transaction(first, "old attempt", (tx) => liveAttempt(tx, "run-2", "attempt-old", key(1)))).rejects.toThrow("Revision ownership lost");
      // Obligations keep their history: the old runtime's settled, the replacement's pending (cleanup handles included).
      expect((await sql(first, "SELECT runtime_identity, kind, object_id, state FROM studio_revision_obligations ORDER BY runtime_identity, kind")).rows).toEqual([
        { runtime_identity: key(1), kind: "cleanup", object_id: "handle-1", state: "settled" }, { runtime_identity: key(1), kind: "notice", object_id: "notice-1", state: "settled" },
        { runtime_identity: key(2), kind: "cleanup", object_id: "handle-1", state: "pending" }, { runtime_identity: key(2), kind: "notice", object_id: "notice-1", state: "pending" }]);
      // A repeat moves nothing more.
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1), false, moveFirings)).toMatchObject({ transferred: true, moved: { work: 0, threads: 0, firings: 0, notices: 0, runs: 0 } });
    });

    it("unsafe recovery remains an unresolved obligation (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, record, firings, moveFirings } = await owned({ digest: "sha256:other" });
      expect(await record()).toMatchObject({ recorded: true });
      const before = await snapshot(first);
      // Work accepted by other code than the recovery's digest is never reconstructed by this one.
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1), false, moveFirings)).toMatchObject({ transferred: false, reason: "unsafe" });
      expect((await snapshot(first)).slice(0, 3)).toEqual(before.slice(0, 3));
      expect(firings[0]?.owner_runtime).toBe(key(1));
      expect((await sql(first, "SELECT owner_runtime FROM studio_runs WHERE id = 'run-2'")).rows[0]?.owner_runtime).toBe(key(1));
      expect(await pendingTransfer(first)).toEqual([{ runtime_identity: key(2), kind: "continuation", state: "pending" }]);
      // Asking again keeps the one obligation.
      await transferRevisionOwnership(second, "dep-1", runtime(1), false, moveFirings);
      expect(await pendingTransfer(first)).toHaveLength(1);
    });

    it("admission-kind transfer requires the dead holder's lease phase active and its current admission (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, record } = await owned();
      expect(await record()).toMatchObject({ recorded: true });
      await sql(first, "UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = $1", [key(1)]);
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
      await activate(second, 2, 1); // the successor now holds admission
      await sql(first, "UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(1)]);
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
      expect((await sql(first, "SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0]?.runtime_identity).toBe(key(1));
      expect(await pendingTransfer(first)).toHaveLength(1);
    });

    it("drain-kind transfer requires the dead holder's lease phase draining and not the current admission holder (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, record } = await owned();
      // The successor is admitted and the dead runtime is draining: a drain recovery is recorded and safe.
      await activate(second, 2, 1);
      await register(second, 3);
      expect(await record({ kind: "drain", replacementRuntime: runtime(3), expectedGeneration: 2, resultingGeneration: 3 })).toMatchObject({ recorded: true });
      await sql(first, "UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = $1", [key(1)]);
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1))).toMatchObject({ transferred: false, reason: "unsafe" });
      await sql(first, "UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = $1", [key(1)]);
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1))).toMatchObject({ transferred: true, moved: { work: 1 } });
      expect((await sql(first, "SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0]?.runtime_identity).toBe(key(3));
    });

    it("(control) with no recorded recovery nothing moves (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, firings, moveFirings } = await owned();
      const before = await snapshot(first);
      expect(await transferRevisionOwnership(second, "dep-1", runtime(1), false, moveFirings)).toEqual({ transferred: false, reason: "no_recovery" });
      expect(await snapshot(first)).toEqual(before);
      expect(firings[0]?.owner_runtime).toBe(key(1));
    });

    it("on by default; =0 turns it off and moves nothing (the transfer is refused) (postgres)", async () => {
      const transferRevisionOwnership = P("transferRevisionOwnership");
      const { first, second, record } = await owned();
      expect(await record()).toMatchObject({ recorded: true });
      const before = await snapshot(first);
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      await expect(transferRevisionOwnership(second, "dep-1", runtime(1))).rejects.toThrow("Revision overlap is not enabled");
      expect(await snapshot(first)).toEqual(before);
    });
  });

  // Admission-owner versus draining-owner recovery, composed in one transaction each.
  const ledger = async (pool: PostgresPool) => (await sql(pool, "SELECT generation, identity, expected_identity AS predecessor FROM studio_admission_ledger ORDER BY generation")).rows;
  const admission = async (pool: PostgresPool) => ({ ...(await sql(pool, "SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0] });
  const phaseOf = async (pool: PostgresPool, revision: number) => (await sql(pool, "SELECT phase FROM studio_runtime_leases WHERE identity = $1", [key(revision)])).rows[0]?.phase;

  describe("admission-owner versus draining-owner recovery", () => {
    it("expired admitted owner is replaced at generation plus one after proven death (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned();
      await sql(first, `INSERT INTO studio_admission_tickets VALUES ('dep-1', 'request-dead', 1, $1, 'pending', ${NOW_MS}, ${NOW_MS} + 5000, NULL)`, [key(1)]);
      await sql(first, "UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(1)]);
      const done = await recoverRevisionOwner(second, { ...recovery(), observedControlVersion: 0 });
      expect(done).toMatchObject({ recovered: true, replayed: false, generation: 2 });
      expect(await admission(first)).toEqual({ generation: 2, identity: key(2) });
      expect(await ledger(first)).toEqual([{ generation: 1, identity: key(1), predecessor: null }, { generation: 2, identity: key(2), predecessor: key(1) }]);
      expect([await phaseOf(first, 1), await phaseOf(first, 2)]).toEqual(["revoked", "active"]);
      expect((await sql(first, "SELECT state FROM studio_admission_tickets WHERE request_id = 'request-dead'")).rows[0]?.state).toBe("cancelled");
      expect((await sql(first, "SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0]?.runtime_identity).toBe(key(2));
      expect((await sql(first, "SELECT revision_digest FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0]?.revision_digest).toBe("sha256:abc");
      expect((await sql(first, "SELECT owner_runtime FROM studio_runs WHERE id = 'run-2'")).rows[0]?.owner_runtime).toBe(key(2));
    });

    it("recovering a dead draining owner never steals fresh admission (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned();
      await activate(second, 2, 1);
      await register(second, 3);
      const done = await recoverRevisionOwner(second, { ...recovery({ kind: "drain", replacementRuntime: runtime(3), expectedGeneration: 2, resultingGeneration: 3 }), observedControlVersion: 0 });
      expect(done).toMatchObject({ recovered: true, generation: 2 });
      expect(await admission(first)).toEqual({ generation: 2, identity: key(2) });
      expect(await ledger(first)).toHaveLength(2);
      expect([await phaseOf(first, 1), await phaseOf(first, 2), await phaseOf(first, 3)]).toEqual(["revoked", "active", "draining"]);
      expect((await sql(first, "SELECT runtime_identity FROM studio_revision_work WHERE run_id = 'run-1'")).rows[0]?.runtime_identity).toBe(key(3));
    });

    it("recovery retry never increments generation twice (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned();
      const input = { ...recovery(), observedControlVersion: 0 };
      expect(await recoverRevisionOwner(second, input)).toMatchObject({ recovered: true, replayed: false, generation: 2 });
      expect(await recoverRevisionOwner(second, input)).toMatchObject({ recovered: true, replayed: true, generation: 2 });
      expect(await admission(first)).toEqual({ generation: 2, identity: key(2) });
      expect(await ledger(first)).toHaveLength(2);
    });

    it("a changed deployment control since it was observed refuses the recovery and moves nothing (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned();
      const before = await snapshot(first);
      expect(await recoverRevisionOwner(second, { ...recovery(), observedControlVersion: 5 })).toMatchObject({ recovered: false, reason: "control" });
      expect(await admission(first)).toEqual({ generation: 1, identity: key(1) });
      expect(await snapshot(first)).toEqual(before);
      expect(Number((await sql(first, "SELECT COUNT(*) AS n FROM studio_revision_recoveries")).rows[0]?.n)).toBe(0);
    });

    it("an unsafe recovery leaves admission and the old lease alone and an unresolved obligation (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned({ digest: "sha256:other" });
      expect(await recoverRevisionOwner(second, { ...recovery(), observedControlVersion: 0 })).toMatchObject({ recovered: false, reason: "unsafe" });
      expect(await admission(first)).toEqual({ generation: 1, identity: key(1) });
      expect([await phaseOf(first, 1), await phaseOf(first, 2)]).toEqual(["active", "prepared"]);
      expect(await pendingTransfer(first)).toHaveLength(1);
    });

    it("on by default; =0 turns it off and moves nothing (the recovery is refused) (postgres)", async () => {
      const recoverRevisionOwner = P("recoverRevisionOwner");
      const { first, second } = await owned();
      const before = await snapshot(first);
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      await expect(recoverRevisionOwner(second, { ...recovery(), observedControlVersion: 0 })).rejects.toThrow("Revision overlap is not enabled");
      expect(await snapshot(first)).toEqual(before);
      expect(await admission(first)).toEqual({ generation: 1, identity: key(1) });
    });
  });
});
