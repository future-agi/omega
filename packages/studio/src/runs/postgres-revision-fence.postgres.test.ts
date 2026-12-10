// One fence for the run store and the managed-revision ledger on Postgres: both write the same studio_runtime_leases rows,
// so a lease the ledger revokes stops the runtime's owned run writes, and a lease the run store revokes (a revoked lease
// or an expired revision's recovery) stops the ledger's next gate. Two pools share one schema per case, as two replicas do.
// Cases run only when OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped.
//
// The ledger module (runs/postgres-revision-ownership.ts) is expected to export PostgresRevisionOwnership, the SQLite
// RevisionOwnership (store/revision-ownership.ts) made async over a pool on the store's schema. The cases use only:
//   register(identity, milliseconds): Promise<number>           first lease sequence
//   activate(identity, generation, sequence): Promise<number>   elects the identity, returns the new generation
//   revoke(identity, sequence): Promise<number>                 ends the lease
//   withAdmission(identity, generation, write): Promise<T>      the gate: refuses "Revision ownership lost" unless the
//                                                               identity holds that generation and a live lease
import { afterEach, describe, expect, it, vi } from "vitest";
import { AT, checkpoint, owner, started } from "../../fixtures/run-store-contract-support.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";
import { StudioRunOwnershipLost } from "./run-index.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;

interface Ledger {
  register(identity: RuntimeIdentity, milliseconds: number): Promise<number>;
  activate(identity: RuntimeIdentity, generation: number, sequence: number): Promise<number>;
  revoke(identity: RuntimeIdentity, sequence: number): Promise<number>;
  withAdmission<T>(identity: RuntimeIdentity, generation: number, write: () => Promise<T>): Promise<T>;
}

/** The ledger module as it is today: reading an export it does not have throws, so a case fails there by name. */
async function ledgerModule(): Promise<{ readonly exports: { PostgresRevisionOwnership: new (pool: PostgresPool) => Ledger } }> {
  const loaded = await import("./postgres-revision-ownership.js").catch(() => ({})) as Record<string, unknown>;
  const exports = new Proxy(loaded, { get: (target, name) => {
    if (typeof name === "string" && !Object.hasOwn(target, name)) throw new Error(`postgres-revision-ownership does not export ${name}`);
    return Reflect.get(target, name) as unknown;
  } }) as { PostgresRevisionOwnership: new (pool: PostgresPool) => Ledger };
  return { exports }; // wrapped so awaiting it never reads `then` from the proxy
}

const runtime: RuntimeIdentity = { deploymentId: "fence-deployment", revision: 1, runtimeId: "fence-runtime", incarnation: "boot-1" };
const runtimeOwner = { ...owner("a1", "fence-server"), runtime };
const progress = { steps: [], checkpoints: [checkpoint("c1"), checkpoint("c2")], at: AT };

describe.skipIf(url === undefined || url === "")("revision ledger and run store fence (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A run store handle and a ledger on its own pool, one schema; revision 1 is admitted and owns a running run. */
  async function open(label: string, leaseMs = 60_000) {
    const schema = `omega_revision_fence_${label}_${process.pid}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 2 });
    cleanups.push(() => store.close());
    const pool = await openPostgresPool(url!, schema, 2);
    cleanups.push(() => pool.end());
    const { PostgresRevisionOwnership } = (await ledgerModule()).exports;
    const ledger = new PostgresRevisionOwnership(pool);
    expect(await ledger.register(runtime, leaseMs)).toBe(1);
    expect(await ledger.activate(runtime, 0, 1)).toBe(1);
    await store.index.start(started("run-1"), runtimeOwner);
    return { store, ledger };
  }

  it("a lease the ledger revoked fails the runtime's next checkpoint with StudioRunOwnershipLost", async () => {
    const { store, ledger } = await open("checkpoint");
    await store.index.checkpoint("run-1", runtimeOwner, progress);
    await ledger.revoke(runtime, 1);
    await expect(store.index.checkpoint("run-1", runtimeOwner, progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
  });

  it("a lease the ledger revoked fails the runtime's next settle with StudioRunOwnershipLost", async () => {
    const { store, ledger } = await open("settle");
    await ledger.revoke(runtime, 1);
    await expect(store.index.settle("run-1", runtimeOwner, "succeeded", progress)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
    expect((await store.index.get("run-1"))?.status).toBe("running");
  });

  it("a lease the run store revoked refuses the ledger's next gate for that runtime", async () => {
    const { store, ledger } = await open("revoked");
    await expect(ledger.withAdmission(runtime, 1, () => Promise.resolve("held"))).resolves.toBe("held");
    await store.index.leases.expire(runtime, 1);
    await expect(ledger.withAdmission(runtime, 1, () => Promise.resolve("held"))).rejects.toThrow("Revision ownership lost");
  });

  it("an expired revision's recovery refuses the ledger's next gate for that runtime", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    const { store, ledger } = await open("expired", 1_000);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(await store.index.endExpiredRevision("run-1", runtimeOwner, AT)).toBe("interrupted");
    await expect(ledger.withAdmission(runtime, 1, () => Promise.resolve("held"))).rejects.toThrow("Revision ownership lost");
  });
});
