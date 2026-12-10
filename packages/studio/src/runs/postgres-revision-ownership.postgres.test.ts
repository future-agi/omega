// Revision ownership on the Postgres run store: durable leases, the admission CAS with its append-only ledger, the floor
// envelope and the admission/attempt write gates, against a real database. Two pools on one schema per case stand where
// the SQLite cases use two connections on one file. It runs only when OMEGA_TEST_POSTGRES_URL names a database; without
// it the suite is reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunOwner } from "./run-index.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { NOW_MS, openPostgresPool, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const loaded: Record<string, unknown> = await import("./postgres-revision-ownership.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function P(name: string): any {
  if (!Object.hasOwn(loaded, name)) throw new Error(`postgres-revision-ownership does not export ${name}`);
  return loaded[name];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ownership = any;

let cases = 0;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const at = "2026-11-15T00:00:00.000Z";
const DEPLOYMENT = "lease-deployment";
const runtime = (revision: number, incarnation = `boot-${revision}`) => ({
  deploymentId: DEPLOYMENT, revision, runtimeId: `runtime-${revision}`, incarnation
});
const owner = (revision: number): StudioRunOwner & { runtime: ReturnType<typeof runtime> } => ({
  pid: process.pid, server: `server-${revision}`, attempt: `attempt-${revision}`, runtime: runtime(revision)
});
const keyOf = (identity: RuntimeIdentity) => JSON.stringify(identity);
const anchorAt = (floor: number, epoch = 4) => ({ deploymentId: DEPLOYMENT, root: "/var/lib/docker", allocation: `volume-${epoch}`, incarnation: `alloc-${epoch}`, epoch, floor });

async function pool(schema: string): Promise<PostgresPool> {
  const opened = await openPostgresPool(url!, schema, 4);
  await migratePostgresRunStore(opened, schema);
  return opened;
}
/** A fresh schema with two pools on it (two replicas of one store), each with its ownership gates. */
async function pair() {
  const Ownership = P("PostgresRevisionOwnership");
  const schema = `omega_revision_ownership_${process.pid}_${String(cases += 1)}`;
  const pools: PostgresPool[] = [];
  cleanups.push(async () => {
    for (const opened of pools) await opened.end().catch(() => undefined);
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });
  const open = async () => {
    const opened = await pool(schema);
    pools.push(opened);
    return { pool: opened, ownership: new Ownership(opened) as Ownership };
  };
  const first = await open(), second = await open();
  return { schema, open, first, second };
}
/** A run row as the run store writes it, owned by `by` (or unowned). */
async function insertRun(sql: Transact | PostgresPool, id: string, by: StudioRunOwner | undefined, status = "running"): Promise<void> {
  const text = `INSERT INTO studio_runs (id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, trace_id, created_at, started_at,
    updated_at, workflow_json, input_json, steps_json, checkpoints_json, owner_runtime) VALUES ($1, 'lease-flow', $2, $3, $4, $5, 1,
    '4bf92f3577b34da6a3ce929d0e0e4736', $6, $6, $6, '{}', '{}', '[]', '[]', $7)`;
  const values = [id, status, by?.pid ?? null, by?.server ?? null, by?.attempt ?? null, at, by?.runtime === undefined ? null : keyOf(by.runtime)];
  if (typeof sql === "function") await sql(text, values);
  else await sql.query(text, values);
}
const runRow = async (db: PostgresPool, id: string) => (await db.query("SELECT status, owner_attempt, owner_runtime FROM studio_runs WHERE id = $1", [id])).rows[0];
const settle = (id: string) => (sql: Transact) => sql("UPDATE studio_runs SET status = 'succeeded' WHERE id = $1", [id]).then(() => undefined);
const count = async (db: PostgresPool, table: string) => Number((await db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0]!.n);
const ledgerRows = async (db: PostgresPool) => (await db.query(
  "SELECT generation, operation_id, identity, expected_identity, ticket FROM studio_admission_ledger ORDER BY generation")).rows;
const admissionRow = async (db: PostgresPool) => (await db.query("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [DEPLOYMENT])).rows[0];
const expire = (db: PostgresPool) => db.query("UPDATE studio_runtime_leases SET expires_at = 0");
/** Fixture: an observed pre-ledger admission (base row and its unledgered admission), as a migrated SQLite store holds. */
async function observedLegacy(db: PostgresPool, generation: number, identity: RuntimeIdentity): Promise<void> {
  await transaction(db, "write a legacy admission fixture", async (sql) => {
    await sql("ALTER TABLE studio_admission DISABLE TRIGGER studio_admission_ledgered");
    await sql("INSERT INTO studio_admission_base VALUES ($1, $2, $3)", [DEPLOYMENT, generation, keyOf(identity)]);
    await sql("INSERT INTO studio_admission VALUES ($1, $2, $3)", [DEPLOYMENT, generation, keyOf(identity)]);
    await sql("ALTER TABLE studio_admission ENABLE TRIGGER studio_admission_ledgered");
  });
}
/** Settles whether `promise` is still pending after a short wait, without consuming its outcome. */
async function pending(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  return !done;
}

describe.skipIf(url === undefined || url === "")("revision ownership on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  describe("persisted runtime key bytes", () => {
    it("keeps runtimeKey byte-identical to JSON.stringify of the identity, so stored lease and owner keys still match (postgres)", async () => {
      const { first } = await pair();
      const identities: RuntimeIdentity[] = [
        { deploymentId: "deployment-a", revision: 1, runtimeId: "runtime-a", incarnation: "incarnation-a" },
        { deploymentId: "déplöy-日本-\u{1f680}", revision: 42, runtimeId: "line sep para", incarnation: "tab\tnl\nnul-free" },
        { deploymentId: "quote\"inside", revision: Number.MAX_SAFE_INTEGER - 1, runtimeId: "back\\slash\\\\", incarnation: "{\"key\":\"value\"}" },
        { deploymentId: "plain", revision: 7, runtimeId: "__proto__", incarnation: "x".repeat(256) }
      ];
      for (const identity of identities) {
        const { deploymentId, revision, runtimeId, incarnation } = identity;
        expect(await first.ownership.register(identity, 60_000)).toBe(1);
        const stored = (await first.pool.query("SELECT identity FROM studio_runtime_leases WHERE deployment_id = $1", [deploymentId])).rows[0];
        expect(stored?.identity).toBe(JSON.stringify({ deploymentId, revision, runtimeId, incarnation }));
      }
    });
  });

  describe("durable revision lease and admission gates", () => {
    it("persists registration, sequence CAS and revocation across connections and reopen (postgres)", async () => {
      const { open, first, second } = await pair();
      const identity = runtime(1);
      expect(await first.ownership.register(identity, 60_000)).toBe(1);
      await expect(second.ownership.register(identity, 60_000)).rejects.toThrow();
      expect(await second.ownership.renew(identity, 1, 60_000)).toBe(2);
      await expect(first.ownership.renew(identity, 1, 60_000)).rejects.toThrow();
      await first.pool.end();
      await second.pool.end();
      const reopened = (await open()).ownership;
      await expect(reopened.activate(identity, 0, 1)).rejects.toThrow();
      expect(await reopened.revoke(identity, 2)).toBe(3);
      await expect(reopened.renew(identity, 3, 60_000)).rejects.toThrow();
      await expect(reopened.revoke(identity, 3)).rejects.toThrow();
      await expect(reopened.activate(identity, 0, 3)).rejects.toThrow();
      await expect(reopened.register(identity, 60_000)).rejects.toThrow();
      expect(await reopened.register(runtime(1, "fresh-boot"), 60_000)).toBe(1);
    });

    it("uses a SQLite clock and refuses invalid identities, sequences and lease bounds (postgres)", async () => {
      const { first } = await pair();
      for (const identity of [runtime(NaN), runtime(Infinity), runtime(0), { ...runtime(1), incarnation: "" },
        { ...runtime(1), runtimeId: "x".repeat(257) }]) {
        await expect(first.ownership.register(identity, 60_000)).rejects.toThrow();
      }
      for (const duration of [NaN, Infinity, 0, -1, 999, 300_001, 1_000.5]) {
        await expect(first.ownership.register(runtime(1), duration)).rejects.toThrow();
      }
      expect(await count(first.pool, "studio_runtime_leases")).toBe(0);
      const clock = vi.spyOn(Date, "now").mockReturnValue(0);
      try {
        await first.ownership.register(runtime(1), 60_000);
        const row = (await first.pool.query(`SELECT expires_at - ${NOW_MS} AS remaining FROM studio_runtime_leases`)).rows[0]!;
        expect(Number(row.remaining)).toBeGreaterThan(50_000);
        expect(Number(row.remaining)).toBeLessThanOrEqual(60_000);
      } finally { clock.mockRestore(); }
      for (const sequence of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
        await expect(first.ownership.renew(runtime(1), sequence, 60_000)).rejects.toThrow();
        await expect(first.ownership.activate(runtime(1), sequence, 1)).rejects.toThrow();
      }
    });

    it("CASes generations through A to B to A while old live attempts finish with their notices (postgres)", async () => {
      const { first, second } = await pair();
      const a = owner(1), b = owner(2);
      await first.ownership.register(a.runtime, 60_000);
      await second.ownership.register(b.runtime, 60_000);
      expect(await first.ownership.activate(a.runtime, 0, 1)).toBe(1);
      await first.ownership.withAdmission(a.runtime, 1, (sql: Transact) => insertRun(sql, "old", a));
      expect(await second.ownership.activate(b.runtime, 1, 1)).toBe(2);
      await expect(first.ownership.activate(a.runtime, 1, 1)).rejects.toThrow();
      const denied = vi.fn();
      await expect(first.ownership.withAdmission(a.runtime, 1, denied)).rejects.toThrow();
      await expect(second.ownership.withAdmission(b.runtime, 1, denied)).rejects.toThrow();
      expect(denied).not.toHaveBeenCalled();
      await second.ownership.withAdmission(b.runtime, 2, (sql: Transact) => insertRun(sql, "new", b));
      await first.ownership.withAttempt("old", a, settle("old"));
      expect((await runRow(second.pool, "old"))?.status).toBe("succeeded");
      expect(await first.ownership.activate(a.runtime, 2, 1)).toBe(3);
      await expect(second.ownership.withAdmission(b.runtime, 2, denied)).rejects.toThrow();
      await second.ownership.withAttempt("new", b, settle("new"));
      expect((await runRow(first.pool, "new"))?.status).toBe("succeeded");
      expect(denied).not.toHaveBeenCalled();
    });

    it("rejects stale identity, incarnation and attempt even when the PID and token match (postgres)", async () => {
      const { first, second } = await pair();
      const a = owner(1);
      await first.ownership.register(a.runtime, 60_000);
      await first.ownership.activate(a.runtime, 0, 1);
      await first.ownership.withAdmission(a.runtime, 1, (sql: Transact) => insertRun(sql, "run", a));
      await second.ownership.register(runtime(2), 60_000);
      await second.ownership.activate(runtime(2), 1, 1);
      for (const forged of [
        { ...a, runtime: runtime(2) },
        { ...a, runtime: { ...a.runtime, incarnation: "another-boot" } },
        { ...a, runtime: { ...a.runtime, deploymentId: "another-deployment" } },
        { ...a, runtime: { ...a.runtime, revision: 2 } },
        { ...a, runtime: { ...a.runtime, runtimeId: "another-runtime" } },
        { ...a, attempt: "another-attempt" },
        { pid: a.pid, server: a.server, attempt: a.attempt }
      ]) {
        const write = vi.fn();
        await expect(second.ownership.withAttempt("run", forged, write)).rejects.toThrow();
        expect(write).not.toHaveBeenCalled();
      }
      expect(await runRow(first.pool, "run")).toEqual({ status: "running", owner_attempt: a.attempt, owner_runtime: keyOf(a.runtime) });
    });

    it("refuses expired leases without resurrection and revokes only the selected incarnation (postgres)", async () => {
      const { first, second } = await pair();
      const a = owner(1);
      await first.ownership.register(a.runtime, 60_000);
      await first.ownership.activate(a.runtime, 0, 1);
      await first.ownership.withAdmission(a.runtime, 1, (sql: Transact) => insertRun(sql, "run", a));
      await expire(first.pool);
      const write = vi.fn();
      await expect(second.ownership.withAdmission(a.runtime, 1, write)).rejects.toThrow();
      await expect(second.ownership.withAttempt("run", a, write)).rejects.toThrow();
      await expect(second.ownership.renew(a.runtime, 1, 60_000)).rejects.toThrow();
      await expect(second.ownership.register(a.runtime, 60_000)).rejects.toThrow();
      await expect(second.ownership.activate(a.runtime, 1, 1)).rejects.toThrow();
      expect(await second.ownership.revoke(a.runtime, 1)).toBe(2);
      const b = owner(2);
      await second.ownership.register(b.runtime, 60_000);
      expect(await second.ownership.activate(b.runtime, 1, 1)).toBe(2);
      await second.ownership.withAdmission(b.runtime, 2, (sql: Transact) => insertRun(sql, "live", b));
      await second.ownership.withAttempt("live", b, (sql: Transact) => sql("UPDATE studio_runs SET last_checkpoint_id = 'c1' WHERE id = 'live'"));
      expect(write).not.toHaveBeenCalled();
    });

    it("holds the write lock throughout authority checks and callback, and rolls back callback failure (postgres)", async () => {
      const { first, second } = await pair();
      const a = owner(1);
      await first.ownership.register(a.runtime, 60_000);
      await first.ownership.activate(a.runtime, 0, 1);
      let revoke: Promise<number> | undefined;
      await expect(first.ownership.withAdmission(a.runtime, 1, async (sql: Transact) => {
        await insertRun(sql, "rolled-back", a);
        expect(await runRow(second.pool, "rolled-back")).toBeUndefined();
        revoke = second.ownership.revoke(a.runtime, 1);
        expect(await pending(revoke!)).toBe(true); // waits on the gate: the authority it checked cannot move under it
        throw new Error("callback failure");
      })).rejects.toThrow("callback failure");
      expect(await runRow(second.pool, "rolled-back")).toBeUndefined();
      expect(await revoke).toBe(2); // it ran only after the gate rolled back
      const b = owner(2);
      await second.ownership.register(b.runtime, 60_000);
      await second.ownership.activate(b.runtime, 1, 1);
      await second.ownership.withAdmission(b.runtime, 2, (sql: Transact) => insertRun(sql, "run", b));
      await expect(second.ownership.withAttempt("run", b, async (sql: Transact) => {
        await settle("run")(sql);
        revoke = first.ownership.revoke(b.runtime, 1);
        expect(await pending(revoke!)).toBe(true);
        throw new Error("attempt failure");
      })).rejects.toThrow("attempt failure");
      expect((await runRow(first.pool, "run"))?.status).toBe("running");
      expect(await revoke).toBe(2);
    });

    it("fails closed for nested gate entry without committing or rolling back the caller transaction (postgres)", async () => {
      const { first, second } = await pair();
      const a = owner(1);
      await first.ownership.register(a.runtime, 60_000);
      await first.ownership.activate(a.runtime, 0, 1);
      const nested = vi.fn();
      await expect(first.ownership.withAdmission(a.runtime, 1, async (sql: Transact) => {
        await insertRun(sql, "outer", undefined);
        await expect(first.ownership.withAdmission(a.runtime, 1, nested)).rejects.toThrow();
        expect(await (await sql("SELECT 1 FROM studio_runs WHERE id = 'outer'")).rows).toHaveLength(1);
        expect(await runRow(second.pool, "outer")).toBeUndefined();
        throw new Error("outer rollback");
      })).rejects.toThrow("outer rollback");
      expect(nested).not.toHaveBeenCalled();
      expect(await runRow(second.pool, "outer")).toBeUndefined();
    });

    it("does not authorize prepared runtimes before generation activation (postgres)", async () => {
      const { first } = await pair();
      const a = owner(1);
      await first.ownership.register(a.runtime, 60_000);
      await insertRun(first.pool, "run", a);
      const write = vi.fn();
      await expect(first.ownership.withAdmission(a.runtime, 1, write)).rejects.toThrow();
      await expect(first.ownership.withAttempt("run", a, write)).rejects.toThrow();
      expect(write).not.toHaveBeenCalled();
      expect(await first.ownership.activate(a.runtime, 0, 1)).toBe(1);
      await first.ownership.withAttempt("run", a, write);
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  describe("row41 R03 atomic receipt evidence and floor fence", () => {
    it("Real SQLite transaction persists receipt/parent with admission or neither (postgres)", async () => {
      const { first, second, open } = await pair();
      const a = runtime(1), b = runtime(2);
      await first.ownership.register(a, 60_000);
      expect(await first.ownership.activate(a, 0, 1, undefined, { operationId: "k-a", expectedOwner: null })).toBe(1);
      await second.ownership.register(b, 60_000);
      await expect(second.ownership.activate(b, 1, 1, undefined, { operationId: "k-a", expectedOwner: a })).rejects.toThrow();
      await expect(second.ownership.activate(b, 0, 1, undefined, { operationId: "k-b", expectedOwner: a })).rejects.toThrow();
      await expect(second.ownership.activate(b, 1, 1, undefined, { operationId: "k-b", expectedOwner: runtime(9) })).rejects.toThrow();
      expect(await admissionRow(second.pool)).toEqual({ generation: 1, identity: keyOf(a) });
      expect(await ledgerRows(second.pool)).toHaveLength(1);
      expect((await second.pool.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [keyOf(b)])).rows[0]?.phase).toBe("prepared");
      expect(await second.ownership.activate(b, 1, 1, undefined, { operationId: "k-b", expectedOwner: a, binding: "container-b" })).toBe(2);
      const reader = (await open()).pool;
      expect((await reader.query("SELECT generation, operation_id, identity, expected_identity, ticket, binding FROM studio_admission_ledger ORDER BY generation")).rows).toEqual([
        { generation: 1, operation_id: "k-a", identity: keyOf(a), expected_identity: null, ticket: null, binding: null },
        { generation: 2, operation_id: "k-b", identity: keyOf(b), expected_identity: keyOf(a), ticket: null, binding: "container-b" }]);
      expect((await reader.query("SELECT generation, identity FROM studio_admission")).rows[0]).toEqual({ generation: 2, identity: keyOf(b) });
      await expect(first.pool.query("UPDATE studio_admission_ledger SET identity = 'forged'")).rejects.toThrow(/append-only/);
      await expect(first.pool.query("DELETE FROM studio_admission_ledger")).rejects.toThrow(/append-only/);
      expect(await ledgerRows(first.pool)).toHaveLength(2);
    });

    it("Fresh volume with retained tombstone bootstraps only at carried floor+1; nonempty/mismatched volume rejects (postgres)", async () => {
      const { first } = await pair();
      const anchor = anchorAt(7), q = runtime(2);
      await first.ownership.installFloor(anchor, "ticket-a");
      await first.ownership.register(q, 60_000);
      const request = { operationId: "k-floor", expectedOwner: null, anchor, ticket: "ticket-a" };
      for (const [generation, election] of [[0, request], [6, request], [7, { ...request, ticket: undefined, anchor: undefined }],
        [7, { ...request, ticket: "ticket-other" }], [7, { ...request, anchor: { ...anchor, epoch: 5 } }], [7, { ...request, expectedOwner: runtime(1) }]] as const) {
        await expect(first.ownership.activate(q, generation, 1, undefined, election)).rejects.toThrow();
      }
      expect(await admissionRow(first.pool)).toBeUndefined();
      expect(await first.ownership.activate(q, 7, 1, undefined, request)).toBe(8);
      expect(await ledgerRows(first.pool)).toEqual([{ generation: 8, operation_id: "k-floor", identity: keyOf(q), expected_identity: null, ticket: "ticket-a" }]);
      await expect(first.ownership.installFloor({ ...anchor, allocation: "volume-other" }, "ticket-a")).rejects.toThrow();
      const other = await pair();
      await other.first.ownership.register(runtime(1), 60_000);
      await other.first.ownership.activate(runtime(1), 0, 1);
      await expect(other.first.ownership.installFloor(anchor, "ticket-a")).rejects.toThrow(/initialized/);
      expect(await count(other.first.pool, "studio_admission_floor")).toBe(0);
    });

    it("Full R-bound floor envelope exists before initialization; fresh marker+no admission, crash-replay, wrong epoch/foreign initialized store controls (postgres)", async () => {
      const readRevisionEvidence = P("readRevisionEvidence");
      const { first, second } = await pair();
      const anchor = anchorAt(7);
      const partial = [...Object.keys(anchor).map((field) => Object.fromEntries(Object.entries(anchor).filter(([key]) => key !== field))),
        { ...anchor, epoch: 0 }, { ...anchor, floor: -1 }, { ...anchor, floor: 1.5 }, { ...anchor, root: "" }, Object.create(anchor)];
      for (const envelope of partial) await expect(first.ownership.installFloor(envelope as typeof anchor, "ticket-a")).rejects.toThrow();
      await expect(first.ownership.installFloor(anchor, "")).rejects.toThrow();
      expect(await count(first.pool, "studio_admission_floor")).toBe(0);
      await first.ownership.installFloor(anchor, "ticket-a");
      expect(await readRevisionEvidence(second.pool, DEPLOYMENT)).toMatchObject({ ownership: "ledger", admission: null, observed: null,
        floor: { floor: 7, ticket: "ticket-a" }, ledger: [] });
      await second.ownership.installFloor(anchor, "ticket-a");
      for (const [envelope, ticket] of [[anchor, "ticket-b"], [{ ...anchor, epoch: 5 }, "ticket-a"], [{ ...anchor, floor: 8 }, "ticket-a"]] as const) {
        await expect(second.ownership.installFloor(envelope, ticket)).rejects.toThrow();
      }
      expect(await count(first.pool, "studio_admission_floor")).toBe(1);
      // Foreign initialized store: observed legacy admission for this deployment refuses initialization.
      const legacy = await pair();
      await observedLegacy(legacy.first.pool, 1, runtime(1));
      await expect(legacy.second.ownership.installFloor(anchor, "ticket-a")).rejects.toThrow(/initialized/);
    });

    it("dev-store ownership setup/schema-version migration and SQLite transaction rollback retain atomic request/receipt/admission (postgres)", async () => {
      const readRevisionEvidence = P("readRevisionEvidence");
      const { first: migrated } = await pair();
      const a = runtime(1), b = runtime(2), c = runtime(3);
      await observedLegacy(migrated.pool, 2, b);
      expect(await readRevisionEvidence(migrated.pool, DEPLOYMENT)).toMatchObject({ ownership: "ledger", admission: { generation: 2, owner: keyOf(b) },
        observed: { generation: 2, owner: keyOf(b) }, ledger: [] });
      await migrated.ownership.register(c, 60_000);
      await migrated.ownership.register(a, 60_000);
      await expect(transaction(migrated.pool, "a caller transaction", async (sql) => {
        await insertRun(sql, "caller-write", undefined);
        await expect(migrated.ownership.assertCurrentAdmission(sql, c)).rejects.toThrow();
        throw new Error("caller rollback");
      })).rejects.toThrow("caller rollback");
      expect(await runRow(migrated.pool, "caller-write")).toBeUndefined();
      await expect(migrated.ownership.activate(c, 2, 1, undefined, { operationId: "k-c", expectedOwner: a })).rejects.toThrow();
      expect(await admissionRow(migrated.pool)).toEqual({ generation: 2, identity: keyOf(b) });
      expect(await ledgerRows(migrated.pool)).toEqual([]);
      expect(await migrated.ownership.activate(c, 2, 1, undefined, { operationId: "k-c", expectedOwner: b })).toBe(3);
      expect(await ledgerRows(migrated.pool)).toEqual([{ generation: 3, operation_id: "k-c", identity: keyOf(c), expected_identity: keyOf(b), ticket: null }]);
      // An unledgered admission jump (a pre-ledger writer) is refused at the store, and never built upon.
      await expect(migrated.pool.query("UPDATE studio_admission SET generation = 4, identity = $1 WHERE deployment_id = $2", [keyOf(a), DEPLOYMENT])).rejects.toThrow(/unledgered/);
      // A raw writer that drops the store guard still gets an unexplained jump nobody builds upon.
      await migrated.pool.query("ALTER TABLE studio_admission DISABLE TRIGGER studio_admission_ledgered");
      await migrated.pool.query("UPDATE studio_admission SET generation = 4, identity = $1 WHERE deployment_id = $2", [keyOf(a), DEPLOYMENT]);
      await migrated.pool.query("ALTER TABLE studio_admission ENABLE TRIGGER studio_admission_ledgered");
      const d = runtime(4);
      await migrated.ownership.register(d, 60_000);
      await expect(migrated.ownership.activate(d, 4, 1)).rejects.toThrow();
      expect(await ledgerRows(migrated.pool)).toHaveLength(1);
      await expect(readRevisionEvidence(migrated.pool, DEPLOYMENT)).rejects.toThrow("Unexplained revision admission");
    });

    it("FLOOR-DEATH/KEEP/COMMIT for floor0 and7: atomic A+ticket init, absent-admission exact old->new ticket CAS incl crash on either side, exact election schema transaction/ledger, stale target and competing ticket negative cases. (postgres)", async () => {
      const readRevisionEvidence = P("readRevisionEvidence");
      for (const floor of [0, 7]) {
        const anchor = anchorAt(floor), a = runtime(1, `a-${floor}`), b = runtime(1, `b-${floor}`);
        const elect = (ticket: string, operationId: string) => ({ operationId, expectedOwner: null, anchor, ticket });
        const death = await pair();
        await death.first.ownership.installFloor(anchor, "ticket-a");
        expect((await readRevisionEvidence(death.second.pool, DEPLOYMENT)).floor).toMatchObject({ floor, ticket: "ticket-a" });
        await death.first.ownership.installFloor(anchor, "ticket-a");
        await expect(death.first.ownership.replaceTicket({ ...anchor, epoch: 5 }, "ticket-a", "ticket-b")).rejects.toThrow();
        await death.second.ownership.replaceTicket(anchor, "ticket-a", "ticket-b");
        await death.first.ownership.replaceTicket(anchor, "ticket-a", "ticket-b");
        await expect(death.first.ownership.replaceTicket(anchor, "ticket-a", "ticket-c")).rejects.toThrow();
        await expect(death.first.ownership.installFloor(anchor, "ticket-a")).rejects.toThrow();
        expect(await readRevisionEvidence(death.second.pool, DEPLOYMENT)).toMatchObject({ admission: null, floor: { floor, ticket: "ticket-b" }, ledger: [] });
        await death.first.ownership.register(a, 60_000);
        await death.second.ownership.register(b, 60_000);
        await expect(death.first.ownership.activate(a, floor, 1, undefined, elect("ticket-a", "k-a"))).rejects.toThrow();
        await expect(death.second.ownership.activate(b, floor, 2, undefined, elect("ticket-b", "k-b"))).rejects.toThrow();
        expect(await readRevisionEvidence(death.first.pool, DEPLOYMENT)).toMatchObject({ admission: null, floor: { ticket: "ticket-b" }, ledger: [] });
        expect(await death.second.ownership.activate(b, floor, 1, undefined, elect("ticket-b", "k-b"))).toBe(floor + 1);
        expect(await ledgerRows(death.first.pool)).toEqual([{ generation: floor + 1, operation_id: "k-b", identity: keyOf(b), expected_identity: null, ticket: "ticket-b" }]);
        await expect(death.first.ownership.replaceTicket(anchor, "ticket-b", "ticket-c")).rejects.toThrow();
        const commit = await pair();
        await commit.first.ownership.installFloor(anchor, "ticket-a");
        await commit.first.ownership.register(a, 60_000);
        await commit.second.ownership.register(b, 60_000);
        expect(await commit.first.ownership.activate(a, floor, 1, undefined, elect("ticket-a", "k-a"))).toBe(floor + 1);
        await expect(commit.second.ownership.replaceTicket(anchor, "ticket-a", "ticket-b")).rejects.toThrow();
        await expect(commit.second.ownership.activate(b, floor, 1, undefined, elect("ticket-a", "k-b"))).rejects.toThrow();
        const evidence = await readRevisionEvidence(commit.second.pool, DEPLOYMENT);
        expect(evidence.ledger).toEqual([{ generation: floor + 1, operationId: "k-a", owner: keyOf(a), expectedOwner: null, ticket: "ticket-a", binding: null }]);
        await expect(commit.second.ownership.activate(b, floor + 1, 1, undefined, { operationId: "k-b", expectedOwner: a, anchor, ticket: "ticket-a" })).rejects.toThrow();
        expect(await commit.second.ownership.activate(b, floor + 1, 1, undefined, { operationId: "k-b", expectedOwner: a })).toBe(floor + 2);
        expect((await ledgerRows(commit.first.pool)).map((row) => row.generation)).toEqual([floor + 1, floor + 2]);
      }
    });
  });

  describe("row41 R03b store-level repairs", () => {
    /** The pre-ledger admission SQL, run raw on the schema. */
    const baseActivate = (db: PostgresPool, identity: RuntimeIdentity, generation: number) => transaction(db, "run the pre-ledger admission", async (sql) => {
      const key = keyOf(identity);
      await sql(`INSERT INTO studio_runtime_leases VALUES ($1, $2, 1, ${NOW_MS} + 60000, 'prepared')`, [key, identity.deploymentId]);
      const inserted = (await sql("INSERT INTO studio_admission SELECT $1::text, 1, $2::text WHERE $3::integer = 0 ON CONFLICT (deployment_id) DO NOTHING",
        [identity.deploymentId, key, generation])).rowCount;
      if (inserted !== 1 && (await sql("UPDATE studio_admission SET generation = generation + 1, identity = $1 WHERE deployment_id = $2 AND generation = $3",
        [key, identity.deploymentId, generation])).rowCount !== 1) throw new Error("Revision ownership lost");
    });

    it("Pre-R03 admission SQL on a migrated store is refused at the store, and R03 activate then still works (postgres)", async () => {
      const { first } = await pair();
      const a = runtime(1), b = runtime(2), c = runtime(3);
      await first.ownership.register(a, 60_000);
      expect(await first.ownership.activate(a, 0, 1, undefined, { operationId: "k-a", expectedOwner: null })).toBe(1);
      await expect(baseActivate(first.pool, b, 1)).rejects.toThrow();
      await expect(baseActivate(first.pool, b, 0)).rejects.toThrow();
      const fresh = await pair();
      await expect(baseActivate(fresh.first.pool, b, 0)).rejects.toThrow();
      expect(await admissionRow(first.pool)).toEqual({ generation: 1, identity: keyOf(a) });
      expect(await first.ownership.activeRuntime(DEPLOYMENT, 1)).toEqual(a);
      await first.ownership.register(c, 60_000);
      expect(await first.ownership.activate(c, 1, 1, undefined, { operationId: "k-c", expectedOwner: a })).toBe(2);
      expect((await ledgerRows(first.pool)).map((row) => row.operation_id)).toEqual(["k-a", "k-c"]);
    });

    it("Bootstrap election refuses a deployment with observed base or ledger history but no admission row (postgres)", async () => {
      const legacy = await pair();
      await observedLegacy(legacy.first.pool, 1, runtime(1));
      await legacy.first.pool.query("DELETE FROM studio_admission");
      await legacy.first.ownership.register(runtime(2), 60_000);
      await expect(legacy.first.ownership.activate(runtime(2), 0, 1, undefined, { operationId: "z" })).rejects.toThrow();
      expect(await admissionRow(legacy.first.pool)).toBeUndefined();
      expect(await ledgerRows(legacy.first.pool)).toEqual([]);
      const ledgered = await pair();
      await ledgered.first.ownership.register(runtime(1), 60_000);
      await ledgered.first.ownership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
      await ledgered.first.pool.query("DELETE FROM studio_admission");
      await ledgered.first.ownership.register(runtime(2), 60_000);
      await expect(ledgered.first.ownership.activate(runtime(2), 0, 1, undefined, { operationId: "k-2" })).rejects.toThrow();
      expect(await ledgerRows(ledgered.first.pool)).toHaveLength(1);
      const clean = await pair();
      await clean.first.ownership.register(runtime(1), 60_000);
      expect(await clean.first.ownership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" })).toBe(1);
    });

    it("INSERT OR REPLACE cannot rewrite an existing ledger generation or operation (postgres)", async () => {
      const { first } = await pair();
      await first.ownership.register(runtime(1), 60_000);
      await first.ownership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
      const before = await ledgerRows(first.pool);
      await expect(first.pool.query(`INSERT INTO studio_admission_ledger VALUES ($1, 1, 'k-forged', 'forged', NULL, NULL, NULL)
        ON CONFLICT (deployment_id, generation) DO UPDATE SET identity = excluded.identity`, [DEPLOYMENT])).rejects.toThrow(/append-only/);
      await expect(first.pool.query(`INSERT INTO studio_admission_ledger VALUES ($1, 2, 'k-1', 'forged', NULL, NULL, NULL)
        ON CONFLICT (deployment_id, operation_id) DO UPDATE SET identity = excluded.identity`, [DEPLOYMENT])).rejects.toThrow(/append-only/);
      expect(await ledgerRows(first.pool)).toEqual(before);
    });
  });
});
