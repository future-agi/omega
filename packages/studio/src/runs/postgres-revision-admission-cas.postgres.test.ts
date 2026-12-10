// The admission CAS with control and owner preconditions, and the read-only Core capability/eligibility port, on the
// Postgres run store. Two pools on one schema per case, with revision overlap on. A cutover (an election that moves
// admission to another revision) commits only while the deployment runs, no other switch's barrier is held and no
// admission ticket is pending, all in the CAS's own gate. The port reports, read-only, whether a switch could commit now.
// It runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the suite is reported skipped, never green.
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const ownershipModule: Record<string, unknown> = await import("./postgres-revision-ownership.js").catch(() => ({}));
const eligibilityModule: Record<string, unknown> = await import("./postgres-revision-eligibility.js").catch(() => ({}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function P(name: string): any {
  for (const [file, loaded] of [["postgres-revision-ownership", ownershipModule], ["postgres-revision-eligibility", eligibilityModule]] as const) {
    if (name === "PostgresRevisionOwnership" ? file === "postgres-revision-ownership" : file === "postgres-revision-eligibility") {
      if (!Object.hasOwn(loaded, name)) throw new Error(`${file} does not export ${name}`);
      return loaded[name];
    }
  }
  throw new Error(`unknown export ${name}`);
}

let cases = 0;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const runtime = (revision: number, suffix = "") => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}${suffix}`, incarnation: `boot-${revision}${suffix}` });
const key = (revision: number, suffix = "") => JSON.stringify(runtime(revision, suffix));
const ADDRESS = { host: "127.0.0.1", port: 55432, database: "omega_test" };

/** Revision 1 holds admission generation 1; `second` is another pool on the same schema. */
async function admitted() {
  const Ownership = P("PostgresRevisionOwnership");
  const schema = `omega_revision_cas_${process.pid}_${String(cases += 1)}`;
  const pools: PostgresPool[] = [];
  cleanups.push(async () => {
    for (const opened of pools) await opened.end().catch(() => undefined);
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });
  const open = async () => {
    const pool = await openPostgresPool(url!, schema, 4);
    await migratePostgresRunStore(pool, schema);
    pools.push(pool);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { pool, revisionOwnership: new Ownership(pool) as any };
  };
  const first = await open(), second = await open();
  await first.revisionOwnership.register(runtime(1), 60_000);
  await first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { schema, first, second };
}
type Store = Awaited<ReturnType<typeof admitted>>["first"];
const admission = async (store: Store) => (await store.pool.query("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
/** The deployment's control row at `version` (the control writer's row, written directly). */
const stop = (store: Store, mode: "stopped" | "running", version: number) => store.pool.query(`INSERT INTO studio_deployment_control VALUES ('dep-1', $1, $2, 'operator', NULL, 0)
  ON CONFLICT (deployment_id) DO UPDATE SET version = excluded.version, mode = excluded.mode`, [version, mode]);
/** A candidate of `revision` registers and asks for the cutover from generation 1. */
const cutover = (store: Store, revision = 2, suffix = ""): Promise<number> => store.revisionOwnership.activate(runtime(revision, suffix), 1, 1, 60_000);
const port = (store: Store, address = ADDRESS) => P("revisionCorePort")({ pool: store.pool, ...address });

describe.skipIf(url === undefined || url === "")("admission CAS and Core port on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  describe("admission CAS with control and owner preconditions", () => {
    it("two candidates racing one generation admit only one (postgres)", async () => {
      const { first, second } = await admitted();
      const outcomes = await Promise.all([first, second].map((store, index) =>
        cutover(store, 2, index === 0 ? "a" : "b").catch((error: Error) => error.message)));
      expect(outcomes.filter((outcome) => outcome === 2)).toHaveLength(1);
      const winner = outcomes[0] === 2 ? "a" : "b", loser = winner === "a" ? "b" : "a";
      expect(await admission(second)).toEqual({ generation: 2, identity: key(2, winner) });
      expect((await second.pool.query("SELECT generation FROM studio_admission_ledger WHERE deployment_id = 'dep-1' ORDER BY generation")).rows).toEqual([{ generation: 1 }, { generation: 2 }]);
      expect((await second.pool.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [key(2, loser)])).rows[0]).toBeUndefined(); // its registration rolled back
    });

    it("stop racing cutover cannot be bypassed (postgres)", async () => {
      const { first, second } = await admitted();
      await stop(first, "stopped", 1);
      await expect(cutover(second)).rejects.toThrow(/stopped/);
      expect(await admission(second)).toEqual({ generation: 1, identity: key(1) });
      expect((await second.pool.query("SELECT 1 FROM studio_runtime_leases WHERE identity = $1", [key(2)])).rows[0]).toBeUndefined();
      await stop(first, "running", 2);
      expect(await cutover(second)).toBe(2);
    });

    it("a held barrier of another switch refuses the cutover; the barrier's own switch passes (postgres)", async () => {
      const { first, second } = await admitted();
      await first.pool.query("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'other-switch', 7, $1, 'holding', 0)", [key(1)]);
      await expect(cutover(second)).rejects.toThrow(/generation/);
      await first.pool.query("UPDATE studio_revision_barrier SET expected_generation = 1");
      expect(await cutover(second)).toBe(2);
    });

    it("a pending admission ticket refuses the cutover until it is settled (postgres)", async () => {
      const { first, second } = await admitted();
      await first.pool.query("INSERT INTO studio_admission_tickets VALUES ('dep-1', 'req-1', 1, $1, 'pending', 0, 30000, NULL)", [key(1)]);
      await expect(cutover(second)).rejects.toThrow(/tickets/);
      await first.pool.query("UPDATE studio_admission_tickets SET state = 'cancelled' WHERE request_id = 'req-1'");
      expect(await cutover(second)).toBe(2);
    });

    it("(control) a restart of the same revision while stopped still re-elects (postgres)", async () => {
      const { first, second } = await admitted();
      await stop(first, "stopped", 1);
      expect(await cutover(second, 1, "restart")).toBe(2);
    });

    it("(control) =0: a stopped deployment's cutover elects as today (postgres)", async () => {
      const { first, second } = await admitted();
      await stop(first, "stopped", 1);
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      expect(await cutover(second)).toBe(2);
    });
  });

  describe("Core capability and eligibility port", () => {
    it("capability is present with the flag on (slice 17) and names the store by a value-free id, never its path (postgres)", async () => {
      const { first, second, schema } = await admitted();
      const capability = await port(first).capability();
      expect(capability).toEqual({ present: true, store: { kind: "postgres", id: expect.stringMatching(/^[0-9a-f]{16}$/) } });
      expect(JSON.stringify(capability)).not.toContain(ADDRESS.host);
      expect(JSON.stringify(capability)).not.toContain(ADDRESS.database);
      expect(JSON.stringify(capability)).not.toContain(schema);
      expect((await port(second).capability()).store).toEqual(capability.store); // the same database from another pool
      const other = await admitted();
      expect((await port(other.first, { ...ADDRESS, database: "omega_other" }).capability()).store?.id).not.toBe(capability.store?.id);
    });

    it("a postgres store id is a value-free digest of host:port/db, never the URL or password (postgres)", async () => {
      const { first } = await admitted();
      const { revisionStoreId } = await import("../store/revision-eligibility.js");
      expect((await port(first).capability()).store).toEqual({ kind: "postgres", id: revisionStoreId({ kind: "postgres", ...ADDRESS }) });
      expect(JSON.stringify(await port(first).capability())).not.toContain("synthetic");
    });

    it("eligibility(true) returns the authoritative committed generation the CAS reads (postgres)", async () => {
      const { first, second } = await admitted();
      expect(await port(first).eligibility("dep-1")).toEqual({ eligible: true, generation: 1 });
      expect(await cutover(second)).toBe(2);
      const eligible = await port(first).eligibility("dep-1");
      expect(eligible).toEqual({ eligible: true, generation: 2 });
      expect(await second.revisionOwnership.activate(runtime(3), (eligible as { generation: number }).generation, 1, 60_000)).toBe(3);
    });

    it("eligibility reason stopped (postgres)", async () => {
      const { first, second } = await admitted();
      await stop(first, "stopped", 1);
      expect(await port(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "stopped" });
    });

    it("eligibility reason ownership-lost (postgres)", async () => {
      const { first, second } = await admitted();
      await first.pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key(1)]);
      expect(await port(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "ownership-lost" });
    });

    it("eligibility reason generation (postgres)", async () => {
      const { first } = await admitted();
      expect(await port(first).eligibility("dep-never-admitted")).toEqual({ eligible: false, reason: "generation" });
      await first.pool.query("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'stale-switch', 7, $1, 'holding', 0)", [key(1)]);
      expect(await port(first).eligibility("dep-1")).toEqual({ eligible: false, reason: "generation" });
    });

    it("eligibility reason draining (postgres)", async () => {
      const { first, second } = await admitted();
      await first.pool.query("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = $1", [key(1)]);
      expect(await port(second).eligibility("dep-1")).toEqual({ eligible: false, reason: "draining" });
    });

    it("eligibility reason unsupported-capability (=0), and capability then names no store (postgres)", async () => {
      const { first } = await admitted();
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      expect(await port(first).eligibility("dep-1")).toEqual({ eligible: false, reason: "unsupported-capability" });
      expect(await port(first).capability()).toEqual({ present: false });
    });
  });
});
