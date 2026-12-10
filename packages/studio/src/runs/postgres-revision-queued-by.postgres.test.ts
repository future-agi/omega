// The owner of queued work on the Postgres run store is the work row's runtime_identity, written in the adoption gate.
// A queued run's `queuedBy` lives in the SQLite policy file, which no Postgres transaction covers: the caller writes it
// after the adoption commits, as advice. A process that dies between the two leaves the work owned by the adopter and the
// policy naming the old owner. The work must stay adoptable from the row alone: no live adopter blocks another runtime,
// and once the adopter's lease ends, another runtime adopts it. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { openPostgresPool, transaction, type PostgresPool } from "./postgres-connection.js";
import { recordQueuedRevisionWork, readRevisionWork } from "./postgres-revision-work.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, type PostgresStudioRunStore } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const runtime = (revision: number): RuntimeIdentity => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const key = (revision: number) => runtimeKey(runtime(revision))!;
const DIGEST = "sha256:abc";

describe.skipIf(url === undefined || url === "")("queued work ownership without the queuedBy write (OMEGA_TEST_POSTGRES_URL)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function open(label: string) {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const schema = `omega_queued_by_${label}_${String(process.pid)}`;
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

  it("a crash after the work row moved leaves it owned by the adopter and adoptable by the next runtime from the row alone (postgres)", async () => {
    const { store, pool } = await open("crash");
    await admit(pool, 1, 0);
    await pool.query(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
      VALUES ('q-1', 'wf', 'queued', 0, '', 'now', 'now', 'now', '{}', '{}', '[]', '[]')`);
    await transaction(pool, "queue", (sql) => recordQueuedRevisionWork(sql, runtime(1), DIGEST, { runId: "q-1", threadId: null, request: { input: "q-1" }, createdAt: "t", afterThread: false }));
    await admit(pool, 2, 1);
    await end(pool, 1);

    // Runtime 2 adopts: the work row moves in the gate. The process dies before it writes queuedBy, so nothing else records the move.
    const adopted = await store.index.adoptRevisionQueue(runtime(2), DIGEST, { pid: 2, server: "server-2" });
    expect(adopted.map((work) => work.runId)).toEqual(["q-1"]);
    expect((await readRevisionWork(pool, "q-1"))?.runtimeIdentity).toBe(key(2));

    // Runtime 3 starts while runtime 2's lease is live: the work is runtime 2's, so nothing is taken.
    await admit(pool, 3, 2);
    expect(await store.index.adoptRevisionQueue(runtime(3), DIGEST, { pid: 3, server: "server-3" })).toEqual([]);
    expect((await readRevisionWork(pool, "q-1"))?.runtimeIdentity).toBe(key(2));

    // Runtime 2's lease ends: the row alone makes the work runtime 3's.
    await end(pool, 2);
    expect((await store.index.adoptRevisionQueue(runtime(3), DIGEST, { pid: 3, server: "server-3" })).map((work) => work.runId)).toEqual(["q-1"]);
    expect((await readRevisionWork(pool, "q-1"))?.runtimeIdentity).toBe(key(3));
  });
});
