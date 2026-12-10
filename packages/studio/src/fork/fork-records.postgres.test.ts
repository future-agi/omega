// The Postgres run store's run graphs, lineage and fork records, on its real store (never a stand-in): a run's graph and
// lineage are read through a second handle on the same schema, a fork's link, lineage and graph commit in one
// transaction, and a managed revision's fork commits under its revision gate. Runs only when OMEGA_TEST_POSTGRES_URL names
// a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioRunLineage } from "@omega/studio-protocol";
import { started } from "../../fixtures/run-store-contract-support.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, type PostgresPool } from "../runs/postgres-connection.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "../runs/postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const runtime: RuntimeIdentity = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const key = runtimeKey(runtime)!;
const AT = "2026-11-20T00:00:00.000Z";
const lineage = (parentRunId: string, rootRunId = parentRunId): StudioRunLineage => ({
  relation: "fork", parentRunId, parentCheckpointId: "cp-1", parentStep: 2, rootRunId, editedNodeIds: ["route"], inheritedNodeIds: ["input"], reason: "try", createdAt: AT
});
const graph = (runId: string) => ({ runId, entryId: "greet", generation: 3, hostEpoch: "epoch-1", fingerprints: { entry: "entry-fp", nodes: { input: "a", final: "b" } }, recordedAt: AT });
const link = (runId: string) => ({ runId, threadId: "thread-1", entryId: "greet", createdAt: AT });

describe.skipIf(url === undefined || url === "")("run graphs, lineage and fork records on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string, admitted = false) {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const schema = `omega_fork_records_${label}_${String(process.pid)}`;
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
    const store: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 3 });
    cleanups.push(() => store.close());
    const other: PostgresStudioRunStore = await createPostgresStudioRunStore(url!, { schema, max: 2 });
    cleanups.push(() => other.close());
    const pool: PostgresPool = await openPostgresPool(url!, schema, 3);
    cleanups.push(() => pool.end());
    if (admitted) {
      await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase)
        VALUES ($1, 'dep-1', 1, (extract(epoch from clock_timestamp()) * 1000)::bigint + 60000, 'active')`, [key]);
      await pool.query("INSERT INTO studio_admission_ledger VALUES ('dep-1', 1, NULL, $1, NULL, NULL, NULL)", [key]);
      await pool.query("INSERT INTO studio_admission VALUES ('dep-1', 1, $1)", [key]);
    }
    return { store, other, pool };
  }
  const count = async (pool: PostgresPool, table: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n);

  it("a run's graph and lineage recorded through one handle are read through another, and a run keeps the first it recorded", async () => {
    const { store, other } = await open("roundtrip");
    await store.graphs.record(graph("run-1"));
    await store.graphs.record({ ...graph("run-1"), generation: 9 });
    expect(await other.graphs.get("run-1")).toEqual(graph("run-1"));
    expect(await other.graphs.get("run-2")).toBeUndefined();
    await store.lineage.record("run-2", lineage("run-1"));
    await store.lineage.record("run-2", { ...lineage("run-1"), reason: "again" });
    await store.lineage.record("run-3", lineage("run-2", "run-1"));
    expect(await other.lineage.get("run-2")).toEqual(lineage("run-1"));
    expect(await other.lineage.rootOf("run-3")).toBe("run-1");
    expect(await other.lineage.rootOf("run-1")).toBe("run-1");
    expect([...(await other.lineage.all()).keys()].sort()).toEqual(["run-2", "run-3"]);
  });

  it("a fork's link, lineage and graph commit together; a write that fails leaves none of them", async () => {
    const { store, other, pool } = await open("atomic");
    await store.forks.recordFork({ link: link("run-2"), lineage: lineage("run-1"), graph: graph("run-2") });
    expect(await other.threads.linkOf("run-2")).toMatchObject({ runId: "run-2", threadId: "thread-1", entryId: "greet" });
    expect(await other.lineage.get("run-2")).toEqual(lineage("run-1"));
    expect(await other.graphs.get("run-2")).toEqual(graph("run-2"));
    // The same run again: its link is taken, so the graph and lineage it brought are not written either.
    await expect(store.forks.recordFork({ link: link("run-2"), lineage: lineage("run-0"), graph: { ...graph("run-2"), generation: 8 } })).rejects.toThrow();
    expect((await other.lineage.get("run-2"))?.parentRunId).toBe("run-1");
    // A lineage the table refuses undoes the link written before it.
    await pool.query(`CREATE FUNCTION refuse_lineage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await pool.query("CREATE TRIGGER refuse_lineage BEFORE INSERT ON studio_run_lineage FOR EACH ROW EXECUTE FUNCTION refuse_lineage()");
    await expect(store.forks.recordFork({ link: link("run-3"), lineage: lineage("run-1"), graph: graph("run-3") })).rejects.toThrow();
    expect(await other.threads.linkOf("run-3")).toBeUndefined();
    expect(await other.graphs.get("run-3")).toBeUndefined();
    expect(await count(pool, "studio_run_links")).toBe(1);
  });

  it("copies checkpoint seed provenance without inheriting execution policy", async () => {
    const { store, other } = await open("seed_copy");
    await store.index.start(started("source"), undefined);
    await store.index.start(started("ordinary"), undefined);
    await store.policies.set({ runId: "source", createdAt: AT, threadStateSeeded: true, onDisconnect: "cancel" });
    await store.policies.set({ runId: "ordinary", createdAt: AT, onDisconnect: "cancel" });
    await store.forks.copyThread({
      thread: { id: "copied", entryId: "greet", name: "Copy", metadata: {}, createdAt: AT, updatedAt: AT },
      originalThreadId: "thread-1", runs: [{ from: "source", to: "seed-copy" }, { from: "ordinary", to: "ordinary-copy" }],
      rewrite: json => json, rewriteMetadata: metadata => metadata, lineageOf: from => ({ ...lineage(from), relation: "copy" }), entryId: "greet", at: AT
    });
    expect(await other.policies.get("seed-copy")).toEqual({ runId: "seed-copy", createdAt: AT, threadStateSeeded: true });
    expect(await other.policies.get("ordinary-copy")).toBeUndefined();
  });

  it("a fork names its Idempotency-Key's run in the transaction that links it", async () => {
    const { store, other, pool } = await open("keyed");
    expect(await store.idempotency.begin("fork-key", "fingerprint")).toEqual({ kind: "new" });
    await store.forks.recordFork({ link: link("run-2"), lineage: lineage("run-1"), idempotencyKey: "fork-key" });
    expect(await other.idempotency.begin("fork-key", "fingerprint")).toMatchObject({ kind: "replay", resource: "run", resourceId: "run-2" });
    // A fork that fails leaves the key unnamed.
    expect(await store.idempotency.begin("second-key", "fingerprint")).toEqual({ kind: "new" });
    await expect(store.forks.recordFork({ link: link("run-2"), lineage: lineage("run-1"), idempotencyKey: "second-key" })).rejects.toThrow();
    expect((await pool.query("SELECT resource_id FROM studio_idempotency WHERE key = 'second-key'")).rows).toEqual([{ resource_id: null }]);
  });

  it("a managed revision's fork commits under its revision gate; with its lease gone it writes nothing", async () => {
    const { store, other, pool } = await open("gated", true);
    await store.forks.recordFork({ link: link("run-2"), lineage: lineage("run-1"), graph: graph("run-2"), runtime });
    expect(await other.threads.linkOf("run-2")).toMatchObject({ runId: "run-2", threadId: "thread-1" });
    expect(await other.lineage.get("run-2")).toEqual(lineage("run-1"));
    expect(await other.graphs.get("run-2")).toEqual(graph("run-2"));
    // A runtime that is not the current admission is refused, and nothing is left behind.
    const stranger: RuntimeIdentity = { ...runtime, revision: 2, runtimeId: "runtime-2", incarnation: "boot-2" };
    await expect(store.forks.recordFork({ link: link("run-3"), lineage: lineage("run-1"), runtime: stranger })).rejects.toThrow("Revision ownership lost");
    // The admitted runtime's lease ends: the gate refuses it too.
    await pool.query("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = $1", [key]);
    await expect(store.forks.recordFork({ link: link("run-4"), lineage: lineage("run-1"), graph: graph("run-4"), runtime })).rejects.toThrow("Revision ownership lost");
    expect(await other.threads.linkOf("run-3")).toBeUndefined();
    expect(await other.threads.linkOf("run-4")).toBeUndefined();
    expect(await other.lineage.get("run-4")).toBeUndefined();
    expect(await other.graphs.get("run-4")).toBeUndefined();
    expect(await count(pool, "studio_run_links")).toBe(1);
    expect(await count(pool, "studio_run_lineage")).toBe(1);
  });
});
