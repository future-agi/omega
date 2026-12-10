// What only the Postgres run store has, beside its contract (run-store-contract.postgres.test.ts): migrations applied once
// under concurrent opens, a newer schema refused, and a connection string that never reaches an error. Database cases
// run only when OMEGA_TEST_POSTGRES_URL names a database; without it they are reported skipped.
import { afterAll, describe, expect, it } from "vitest";
import { AT, owner, started } from "../../fixtures/run-store-contract-support.js";
import { transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { PostgresRunEndings } from "./postgres-run-endings.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema, POSTGRES_RUN_STORE_SCHEMA_VERSION } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const schemas: string[] = [];
const fresh = (label: string) => { const schema = `omega_run_store_${label}_${process.pid}`; schemas.push(schema); return schema; };

interface AdminClient {
  connect(): Promise<void>; query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void>;
}

/** An admin connection for these tests. This test loads pg by a computed specifier; the store itself imports pg statically. */
async function adminClient(): Promise<AdminClient> {
  const specifier = "pg";
  const { default: pg } = await import(specifier) as { default: { Client: new (config: { connectionString: string }) => AdminClient } };
  const client = new pg.Client({ connectionString: url! });
  await client.connect();
  return client;
}

/** One statement on a fresh admin connection; its rows. */
async function admin(text: string): Promise<Record<string, unknown>[]> {
  const client = await adminClient();
  try { return (await client.query(text)).rows; } finally { await client.end(); }
}

describe("postgres run store: options", () => {
  it("refuses a schema name that is not a plain lower-case identifier, before connecting", async () => {
    for (const schema of ["Studio", "a-b", "1abc", "a\"; DROP SCHEMA public; --", ""]) {
      await expect(createPostgresStudioRunStore("postgres://user:secret@127.0.0.1:1/db", { schema })).rejects.toThrow(/lower-case identifier/);
    }
    await expect(createPostgresStudioRunStore("")).rejects.toThrow(/database URL/);
  });
  it("a transaction pins READ COMMITTED whatever the session default", async () => {
    const seen: string[] = [];
    const client = { query: (text: string) => { seen.push(text); return Promise.resolve({ rows: [], rowCount: 0 }); }, release: () => undefined, on: () => undefined, off: () => undefined };
    const pool = { query: client.query, connect: () => Promise.resolve(client), end: () => Promise.resolve() } as unknown as PostgresPool;
    await transaction(pool, "pin the isolation level", async (sql) => { await sql("SELECT 1"); });
    expect(seen).toEqual(["BEGIN ISOLATION LEVEL READ COMMITTED", "SELECT 1", "COMMIT"]);
  });
  it("with revision overlap on, managed-revision recovery returns before any statement (no proof of death)", async () => {
    // A pool that fails on any use shows that the fence comes before the first read or write.
    const unused = () => { throw new Error("the fence must not reach the database"); };
    const pool: PostgresPool = { query: unused, connect: unused, end: unused, on: unused };
    const runtimeOwner = { pid: 1, server: "overlap-server", attempt: "attempt-1",
      runtime: { deploymentId: "overlap-deployment", revision: 1, runtimeId: "overlap-runtime", incarnation: "boot-1" } };
    await expect(new PostgresRunEndings(pool, true).endExpiredRevision("run", runtimeOwner, "2026-11-18T00:00:00.000Z")).resolves.toBeUndefined();
    await expect(new PostgresRunEndings(pool).endExpiredRevision("run", runtimeOwner, "2026-11-18T00:00:00.000Z")).rejects.toThrow(/fence must not reach/);
  });
});

describe.skipIf(url === undefined || url === "")("postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  afterAll(async () => { for (const schema of schemas) await dropPostgresStudioRunStoreSchema(url!, schema); });

  it("applies its migrations once when several replicas open a fresh schema at the same time", async () => {
    const schema = fresh("concurrent");
    const stores = await Promise.all(Array.from({ length: 5 }, () => createPostgresStudioRunStore(url!, { schema, max: 2 })));
    try {
      await stores[0]!.index.queue({ id: "q", workflowId: "flow", createdAt: "2026-11-18T00:00:00.000Z", workflow: { id: "flow", name: "Flow", nodes: [], edges: [] }, input: { input: {} } });
      for (const store of stores) expect((await store.index.get("q"))?.status).toBe("queued");
      // Reopening applies nothing again.
      const again = await createPostgresStudioRunStore(url!, { schema });
      await again.close();
    } finally {
      for (const store of stores) await store.close();
    }
    const applied = await admin(`SELECT version FROM "${schema}".studio_schema_migrations ORDER BY version`);
    expect(applied.map((row) => Number(row.version))).toEqual(Array.from({ length: POSTGRES_RUN_STORE_SCHEMA_VERSION }, (_, index) => index + 1));
  });

  it("the store's trigger functions run with their search_path pinned to the store's schema, never the caller's", async () => {
    const schema = fresh("searchpath");
    const store = await createPostgresStudioRunStore(url!, { schema });
    await store.close();
    const functions = await admin(`SELECT p.proname, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = '${schema}' AND p.proname IN ('studio_cron_run_evidence', 'studio_admission_ledger_append_only', 'studio_admission_ledgered')
      ORDER BY p.proname`);
    expect(functions.map((row) => row.proname)).toEqual(["studio_admission_ledger_append_only", "studio_admission_ledgered", "studio_cron_run_evidence"]);
    for (const row of functions) expect(row.proconfig, String(row.proname)).toEqual([`search_path=${schema}, pg_temp`]);
  });

  it("refuses a schema migrated by a newer release", async () => {
    const schema = fresh("newer");
    const store = await createPostgresStudioRunStore(url!, { schema });
    await store.close();
    await admin(`INSERT INTO "${schema}".studio_schema_migrations (version) VALUES (${String(POSTGRES_RUN_STORE_SCHEMA_VERSION + 1)})`);
    await expect(createPostgresStudioRunStore(url!, { schema })).rejects.toThrow(/newer than this release supports/);
  });

  it("a connection the server drops mid-transaction rejects that call and leaves the process and the store usable", async () => {
    const schema = fresh("dropped");
    const store = await createPostgresStudioRunStore(url!, { schema, max: 2 });
    const holder = await adminClient();
    try {
      await store.index.start(started("held"), owner("held-1"));
      // The holder locks the run's row, so the store's append transaction waits on it; that waiting backend is then killed.
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM "${schema}".studio_runs WHERE id = 'held' FOR UPDATE`);
      const call = store.events.append("held", "held-1", { kind: "workflow.event" });
      let waiting: unknown[] = [];
      for (let tries = 0; tries < 100 && waiting.length === 0; tries += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        // Only the backends this holder blocks: other test files share the database and may wait on locks of their own.
        waiting = (await holder.query("SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND datname = current_database()")).rows;
      }
      expect(waiting).toHaveLength(1);
      await holder.query("SELECT pg_terminate_backend($1)", [(waiting[0] as { pid: number }).pid]);
      await expect(call).rejects.toThrow();
      await holder.query("ROLLBACK");
      // The process is still here (no unhandled 'error' event) and the store's pool serves the next call.
      expect(await store.events.append("held", "held-1", { kind: "workflow.event" })).toBe(1);
      expect((await store.index.get("held"))?.status).toBe("running");
    } finally {
      await holder.end().catch(() => undefined);
      await store.close();
    }
  });

  it("lists due notices of its own environment only, and finds none without one", async () => {
    const schema = fresh("notices");
    const prod = await createPostgresStudioRunStore(url!, { schema, environment: "prod" });
    const plain = await createPostgresStudioRunStore(url!, { schema });
    try {
      await prod.index.start(started("n"), owner("n-1"));
      const base = { kind: "end" as const, body: "{}", at: "2026-11-18T00:00:00.000Z" };
      await prod.notices.enqueue("n", owner("n-1"), { ...base, noticeId: "n-prod", attempt: 1, environment: "prod" });
      await prod.index.start(started("m"), owner("m-1"));
      await prod.notices.enqueue("m", owner("m-1"), { ...base, noticeId: "n-dev", attempt: 1, environment: "dev" });
      expect((await prod.notices.due("2026-11-18T00:00:00.000Z", 10)).map((row) => row.noticeId)).toEqual(["n-prod"]);
      expect(await prod.notices.due("2026-11-17T00:00:00.000Z", 10)).toEqual([]);
      expect(await prod.notices.pendingCount()).toBe(1);
      expect(await plain.notices.due("2026-11-18T00:00:00.000Z", 10)).toEqual([]);
      expect(await plain.notices.pendingCount()).toBe(2);
    } finally {
      await prod.close();
      await plain.close();
    }
  });

  it("many replicas racing one Idempotency-Key and one write key each get exactly one new", async () => {
    const schema = fresh("keys");
    const stores = await Promise.all(Array.from({ length: 6 }, () => createPostgresStudioRunStore(url!, { schema, max: 3 })));
    try {
      for (let round = 0; round < 10; round += 1) {
        const key = `race-${String(round)}`;
        const settled = await Promise.allSettled(stores.flatMap((store) => [store.idempotency.begin(key, "f"), store.writeKeys.begin(key, "f")]));
        const fresh = (parity: number) => settled.filter((result, index) => index % 2 === parity && result.status === "fulfilled").length;
        expect([fresh(0), fresh(1)]).toEqual([1, 1]);
        expect(settled.filter((result) => result.status === "rejected")).toHaveLength(10);
      }
    } finally {
      for (const store of stores) await store.close();
    }
  });

  it("a thread delete whose deleted-id record fails leaves the thread in place", async () => {
    const schema = fresh("threaddelete");
    const store = await createPostgresStudioRunStore(url!, { schema });
    try {
      await store.threads.create({ id: "t", entryId: null, name: "T", metadata: {}, model: null, createdAt: AT, updatedAt: AT });
      await admin(`CREATE FUNCTION "${schema}".refuse() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'refused'; END$$;
        CREATE TRIGGER refuse BEFORE INSERT ON "${schema}".studio_deleted_thread_ids FOR EACH ROW EXECUTE FUNCTION "${schema}".refuse()`);
      await expect(store.threads.delete("t", AT)).rejects.toThrow();
      expect(await store.threads.get("t")).toBeDefined();
      expect(await store.threads.deletedId("t")).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("a transaction runs READ COMMITTED on a session whose default isolation is serializable", async () => {
    const specifier = "pg";
    const { default: pg } = await import(specifier) as { default: { Pool: new (config: { connectionString: string; max: number; options: string }) => PostgresPool } };
    const pool = new pg.Pool({ connectionString: url!, max: 1, options: "-c default_transaction_isolation=serializable" });
    try {
      expect((await pool.query("SHOW default_transaction_isolation")).rows[0]?.default_transaction_isolation).toBe("serializable");
      expect(await transaction(pool, "read the isolation level", async (sql) =>
        (await sql("SELECT current_setting('transaction_isolation') AS level")).rows[0]?.level)).toBe("read committed");
    } finally {
      await pool.end();
    }
  });

  it("a keyed write and its stored answer commit together, or not at all", async () => {
    const schema = fresh("atomic");
    const [a, b] = [await createPostgresStudioRunStore(url!, { schema }), await createPostgresStudioRunStore(url!, { schema })];
    // The keyed write here is a deleted-id record: a row of this store that the other store can read.
    const record = (id: string, fail = false) => async (sql: Transact) => {
      await sql("INSERT INTO studio_deleted_thread_ids (thread_id, deleted_at) VALUES ($1, $2)", [id, AT]);
      if (fail) throw new Error("boom");
      return { id };
    };
    try {
      expect(await a.writeKeys.atomic("k1", "f", 201, record("t1"))).toEqual({ status: 201, body: { id: "t1" }, replayed: false });
      expect(await b.writeKeys.begin("k1", "f")).toEqual({ kind: "replay", status: 201, body: { id: "t1" }, receiptId: null });
      expect(await b.writeKeys.atomic("k1", "f", 201, () => Promise.reject(new Error("a replay runs nothing")))).toEqual({ status: 201, body: { id: "t1" }, replayed: true });
      await expect(a.writeKeys.atomic("k2", "f", 201, record("t2", true))).rejects.toThrow("boom");
      expect(await b.threads.deletedId("t2")).toBe(false);
      expect(await b.writeKeys.begin("k2", "f")).toMatchObject({ kind: "new" }); // Not left in flight.
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("never puts the connection string, its password or its user in an error", async () => {
    const parsed = new URL(url!);
    parsed.password = "wrong-synthetic-password-7c1d";
    parsed.username = "omega_no_such_user_5b2e";
    const failure = await createPostgresStudioRunStore(parsed.toString(), { schema: fresh("redaction") }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const text = `${String((failure as Error).message)} ${String((failure as Error).stack)} ${JSON.stringify(failure)}`;
    for (const secret of ["wrong-synthetic-password-7c1d", "omega_no_such_user_5b2e", parsed.toString()]) expect(text).not.toContain(secret);
    expect((failure as Error).name).toBe("PostgresStudioRunStoreError");
    expect((failure as Error).message).toMatch(/SQLSTATE 28/); // invalid_authorization_specification or invalid_password
  });
});
