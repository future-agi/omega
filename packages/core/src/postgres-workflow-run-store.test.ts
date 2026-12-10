import { describe, expect, it } from "vitest";
import { AgentWorkflowRunner, EchoModelProvider, OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "./index.js";
import { PostgresWorkflowRunStore, PostgresWorkflowRunStoreError, type PostgresQueryable } from "./postgres-workflow-run-store.js";
import { workflowRunRecord, type WorkflowRunCreate } from "./workflow-runs.js";

const table = '"public"."omega_workflow_runs"';
const earlier = "2026-01-01T00:00:00.000Z";
const later = "2026-01-02T00:00:00.000Z";
const workflow: AgentWorkflow = {
  id: "postgres-workflow", name: "Postgres Workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};

async function fixture(id = "run-a", status: WorkflowRunCreate["run"]["status"] = "waiting", createdAt = earlier): Promise<WorkflowRunCreate> {
  const input = { input: "persisted payload", signal: new AbortController().signal };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
  return { workflow, input, run: { ...run, id, traceId: `trace-${id}`, status, startedAt: createdAt, endedAt: createdAt }, createdAt };
}

type StoredRow = { id: string; status: string; createdAt: string; record: unknown };
type Call = { text: string; values: unknown[] };
class FakeQuery implements PostgresQueryable {
  readonly calls: Call[] = [];
  private snapshot: Map<string, StoredRow> | undefined;
  failNext: string | undefined;
  readonly failure = new Error("query failed");
  releases = 0;
  constructor(readonly tableName = table, readonly rows = new Map<string, StoredRow>()) {}
  release(): void { this.releases++; }
  async query(text: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, values });
    if (this.failNext !== undefined && text.startsWith(this.failNext)) {
      this.failNext = undefined;
      throw this.failure;
    }
    if (text.startsWith(`CREATE TABLE IF NOT EXISTS ${this.tableName} (`)) return { rows: [] };
    if (text.startsWith('CREATE INDEX IF NOT EXISTS "') && text.endsWith(` ON ${this.tableName} (status, created_at)`)) return { rows: [] };
    if (text === "BEGIN") {
      if (this.snapshot !== undefined) throw new Error("overlapping transactions");
      this.snapshot = new Map(this.rows);
      return { rows: [] };
    }
    if (text === "COMMIT" || text === "ROLLBACK") {
      if (this.snapshot === undefined) throw new Error("no transaction");
      if (text === "ROLLBACK") {
        this.rows.clear();
        for (const [id, row] of this.snapshot) this.rows.set(id, row);
      }
      this.snapshot = undefined;
      return { rows: [] };
    }
    if (text === "SELECT pg_advisory_xact_lock(hashtext($1))") {
      expect(this.snapshot).toBeDefined();
      expect(values).toEqual([expect.any(String)]);
      return { rows: [] };
    }
    if (text.startsWith(`INSERT INTO ${this.tableName} (id, status, created_at, record) VALUES (`)) {
      expect(text).toContain("ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, created_at = EXCLUDED.created_at, record = EXCLUDED.record");
      const [id, status, createdAt, json] = values;
      if (values.length !== 4 || typeof id !== "string" || typeof status !== "string" || typeof createdAt !== "string" || typeof json !== "string") throw new Error("unbound record");
      const record: unknown = JSON.parse(json);
      this.rows.set(id, { id, status, createdAt, record });
      return { rows: [] };
    }
    if (text === `SELECT record FROM ${this.tableName} WHERE id = $1`) {
      const row = this.rows.get(String(values[0]));
      return { rows: row === undefined ? [] : [{ record: row.record }] };
    }
    const filtered = text === `SELECT record FROM ${this.tableName} WHERE status = $1 ORDER BY created_at, id`;
    if (filtered || text === `SELECT record FROM ${this.tableName} ORDER BY created_at, id`) {
      const rows = [...this.rows.values()].filter((row) => !filtered || row.status === values[0]);
      rows.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      return { rows: rows.map((row) => ({ record: row.record })) };
    }
    throw new Error(`Unexpected SQL: ${text}`);
  }
}

function transactionCalls(client: FakeQuery): string[] {
  return client.calls.filter(({ text }) => !text.startsWith("CREATE ")).map(({ text }) => text.split(" ")[0]!);
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

const sentinel = "PRIVATE_WORKFLOW_DIAGNOSTIC_SENTINEL";
function privateFailure(error = new Error()): Error {
  return Object.assign(error, {
    message: sentinel, detail: sentinel, where: sentinel, parameters: [sentinel], stack: sentinel, code: "22P02"
  });
}

async function expectDatabaseFailure(action: () => Promise<unknown>, operation: string, sqlState: string | undefined): Promise<void> {
  const error: unknown = await action().then(() => undefined, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(PostgresWorkflowRunStoreError);
  if (!(error instanceof PostgresWorkflowRunStoreError)) throw new Error("Expected a sanitized database error");
  expect(error.name).toBe("PostgresWorkflowRunStoreError");
  expect(error.message).toBe(`Workflow run store ${operation} failed.`);
  expect(error.code).toBe("database_error");
  expect(error.sqlState).toBe(sqlState);
  for (const text of [String(error), error.message, JSON.stringify(error), error.stack]) expect(text).not.toContain(sentinel);
  expect(error).not.toHaveProperty("cause");
  expect(error).not.toHaveProperty("detail");
  expect(error).not.toHaveProperty("where");
  expect(error).not.toHaveProperty("parameters");
}

describe("PostgresWorkflowRunStore", () => {
  it("creates the table once and quotes identifiers", async () => {
    const client = new FakeQuery('"RunSchema"."RunTable"');
    const store = new PostgresWorkflowRunStore({ client, schema: "RunSchema", table: "RunTable" });
    expect(client.calls).toEqual([]);
    await Promise.all([store.list(), store.get("missing"), store.list()]);
    const creates = client.calls.filter(({ text }) => text.startsWith("CREATE "));
    expect(creates).toHaveLength(2);
    expect(creates[0]?.text).toBe('CREATE TABLE IF NOT EXISTS "RunSchema"."RunTable" (id text PRIMARY KEY, status text NOT NULL, created_at text NOT NULL, record jsonb NOT NULL)');
    expect(creates[1]?.text).toMatch(/^CREATE INDEX IF NOT EXISTS "[A-Za-z_][A-Za-z0-9_]{0,62}" ON "RunSchema"\."RunTable" \(status, created_at\)$/);
    expect(creates.every(({ values }) => values.length === 0)).toBe(true);
  });

  it("rejects unsafe schema or table names before any query", () => {
    const client = new FakeQuery();
    for (const name of ["", "9runs", "a.b", 'a"b', "a;DROP TABLE runs", "a-b", "a".repeat(64)]) {
      expect(() => new PostgresWorkflowRunStore({ client, schema: name })).toThrow(RangeError);
      expect(() => new PostgresWorkflowRunStore({ client, table: name })).toThrow(RangeError);
    }
    expect(client.calls).toEqual([]);
  });

  it("binds every value as a parameter (no record text inside the SQL)", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const id = "run'; DROP TABLE runs; --";
    const input = { ...await fixture(id), metadata: { note: "private 'quoted' payload" } };
    const saved = await store.save(input);
    await store.get(id);
    await store.list("waiting");
    await store.saveIf(id, () => undefined);
    const insert = client.calls.find(({ text }) => text.startsWith("INSERT "))!;
    expect(insert.text).toContain("VALUES ($1, $2, $3, $4");
    expect(insert.values).toEqual([id, "waiting", earlier, JSON.stringify(saved)]);
    expect(client.calls.find(({ text }) => text.includes("WHERE id"))?.values).toEqual([id]);
    expect(client.calls.find(({ text }) => text.includes("WHERE status"))?.values).toEqual(["waiting"]);
    const lock = client.calls.find(({ text }) => text.includes("pg_advisory_xact_lock"))!;
    expect(lock.values[0]).not.toBe(id);
    expect(lock.values[0]).toEqual(expect.stringContaining(id));
    for (const { text } of client.calls) {
      expect(text).not.toContain(id);
      expect(text).not.toContain("private 'quoted' payload");
      expect(text).not.toContain(earlier);
      expect(text).not.toContain("'waiting'");
    }
    expect(saved.input).not.toHaveProperty("signal");
  });

  it("saves, gets and lists runs oldest first, filtered by status", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    await store.save(await fixture("new", "succeeded", later));
    await store.save(await fixture("old-b"));
    const saved = await store.save(await fixture("old-a"));
    expect(await store.get("old-a")).toEqual(saved);
    expect(await store.get("absent")).toBeUndefined();
    expect((await store.list()).map(({ id }) => id)).toEqual(["old-a", "old-b", "new"]);
    expect((await store.list("waiting")).map(({ id }) => id)).toEqual(["old-a", "old-b"]);
    const replacement = await store.save(await fixture("old-a", "failed", later));
    expect(await store.get("old-a")).toEqual(replacement);
    expect((await store.list("failed")).map(({ id }) => id)).toEqual(["old-a"]);
    expect(await store.list()).toHaveLength(3);
  });

  it("saveIf runs build inside BEGIN/lock/COMMIT and stores its record", async () => {
    const client = new FakeQuery();
    const connection = new FakeQuery();
    const input = await fixture();
    const store = new PostgresWorkflowRunStore({ client, connect: async () => connection });
    const saved = await store.saveIf(input.run.id, (current) => {
      expect(current).toBeUndefined();
      expect(transactionCalls(connection)).toEqual(["BEGIN", "SELECT", "SELECT"]);
      return input;
    });
    expect(saved?.id).toBe(input.run.id);
    expect(connection.rows.get(input.run.id)?.record).toEqual(saved);
    expect(transactionCalls(connection)).toEqual(["BEGIN", "SELECT", "SELECT", "INSERT", "COMMIT"]);
    expect(connection.releases).toBe(1);
    expect(transactionCalls(client)).toEqual([]);
  });

  it("saveIf saves nothing and commits when build returns undefined", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const saved = await store.save(await fixture());
    client.calls.length = 0;
    expect(await store.saveIf(saved.id, (current) => {
      expect(current).toEqual(saved);
      return undefined;
    })).toBeUndefined();
    expect(transactionCalls(client)).toEqual(["BEGIN", "SELECT", "SELECT", "COMMIT"]);
    expect(client.rows.get(saved.id)?.record).toEqual(saved);
    expect(client.releases).toBe(0);
  });

  it("saveIf rolls back and rethrows when build throws, and releases the connection", async () => {
    const client = new FakeQuery();
    const connection = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client, connect: async () => connection });
    const failure = new Error("builder failed");
    await expect(store.saveIf("run-a", () => { throw failure; })).rejects.toBe(failure);
    expect(transactionCalls(connection)).toEqual(["BEGIN", "SELECT", "SELECT", "ROLLBACK"]);
    expect(connection.rows.size).toBe(0);
    expect(connection.releases).toBe(1);
  });

  it("saveIf refuses a record for another run id", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const other = await fixture("other");
    await expect(store.saveIf("run-a", () => other)).rejects.toThrow("saveIf for run run-a was given a record for run other.");
    expect(transactionCalls(client)).toEqual(["BEGIN", "SELECT", "SELECT", "ROLLBACK"]);
    expect(client.rows.size).toBe(0);
  });

  it("retries initialization after a failed index creation", async () => {
    const client = new FakeQuery();
    client.failNext = "CREATE INDEX";
    const store = new PostgresWorkflowRunStore({ client });
    await expectDatabaseFailure(() => store.list(), "initialize", undefined);
    expect(await store.list()).toEqual([]);
    await store.list();
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE INDEX"))).toHaveLength(2);
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE TABLE"))).toHaveLength(2);
  });

  it("skips DDL when createTable is false", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client, createTable: false });
    const saved = await store.save(await fixture());
    expect(await store.get(saved.id)).toEqual(saved);
    expect(client.calls.some(({ text }) => text.startsWith("CREATE "))).toBe(false);
  });

  it("uses distinct bounded index names for long table identifiers", async () => {
    const prefix = "t".repeat(62);
    const names: string[] = [];
    for (const suffix of ["a", "b"]) {
      const client = new FakeQuery(`"public"."${prefix}${suffix}"`);
      await new PostgresWorkflowRunStore({ client, table: prefix + suffix }).list();
      const sql = client.calls.find(({ text }) => text.startsWith("CREATE INDEX"))!.text;
      const name = /^CREATE INDEX IF NOT EXISTS "([^"]+)"/.exec(sql)![1]!;
      expect(name.length).toBeLessThanOrEqual(63);
      names.push(name);
    }
    expect(names[0]).not.toBe(names[1]);
  });

  it("filters malformed rows and normalizes legacy records on reads", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const saved = await store.save(await fixture());
    client.rows.set(saved.id, { id: saved.id, status: saved.status, createdAt: saved.createdAt, record: {
      ...saved, input: { ...saved.input, signal: {} }, streamEvents: [null, "drop", { kind: "kept" }]
    } });
    client.rows.set("bad", { id: "bad", status: "waiting", createdAt: earlier, record: { id: "bad" } });
    const loaded = await store.get(saved.id);
    expect(loaded?.input).not.toHaveProperty("signal");
    expect(loaded?.streamEvents).toEqual([{ kind: "kept" }]);
    expect(await store.get("bad")).toBeUndefined();
    expect(await store.list()).toEqual([loaded]);
    await store.saveIf(saved.id, (current) => {
      expect(current).toEqual(loaded);
      return undefined;
    });
  });

  it("delegates ordered candidate queries without listing all rows", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const saved = await store.save(await fixture());
    client.calls.length = 0;
    expect(await store.listOrdered({ runIds: [saved.id, saved.id, "absent"], statuses: ["waiting"] }))
      .toEqual([{ id: saved.id, status: saved.status, updatedAt: saved.updatedAt }]);
    expect(client.calls.map(({ text }) => text)).toEqual([
      `SELECT record FROM ${table} WHERE id = $1`, `SELECT record FROM ${table} WHERE id = $1`
    ]);
    await expect(store.listOrdered({ runIds: [saved.id], limit: 0 })).rejects.toThrow(RangeError);
  });

  it("rolls back an upsert failure and allows a later transaction", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const input = await fixture();
    client.failNext = "INSERT";
    await expectDatabaseFailure(() => store.saveIf(input.run.id, () => input), "saveIf", undefined);
    expect(client.calls.at(-1)?.text).toBe("ROLLBACK");
    expect(client.rows.size).toBe(0);
    expect((await store.saveIf(input.run.id, () => input))?.id).toBe(input.run.id);
  });

  it("save takes the per-id transaction lock like saveIf", async () => {
    const client = new FakeQuery(), connection = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client, connect: async () => connection });
    const input = await fixture();
    const saved = await store.save(input);
    expect(transactionCalls(client)).toEqual([]);
    expect(transactionCalls(connection)).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(connection.calls[1]).toEqual({
      text: "SELECT pg_advisory_xact_lock(hashtext($1))", values: [`omega:workflow-run:${input.run.id}`]
    });
    expect(connection.rows.get(input.run.id)?.record).toEqual(saved);
    expect(connection.releases).toBe(1);
  });

  it("a save cannot interleave between saveIf's read and write", async () => {
    const input = await fixture();
    const initial = workflowRunRecord({ ...input, metadata: { count: 0 } });
    const rows = new Map<string, StoredRow>([[initial.id, {
      id: initial.id, status: initial.status, createdAt: initial.createdAt, record: initial
    }]]);
    const locks = new Map<string, ReturnType<typeof gate>>();
    const building = gate(), resumeBuild = gate(), saveAttempted = gate();
    const events: string[] = [];
    const leased: FakeQuery[] = [];
    const connection = (name: string): PostgresQueryable & { release(): void } => {
      const raw = new FakeQuery(table, rows);
      if (name !== "pool") leased.push(raw);
      let unlock: (() => void) | undefined;
      return {
        release: () => raw.release(),
        query: async (text, values = []) => {
          if (name !== "conditional" && (text.includes("pg_advisory_xact_lock") || text.startsWith("INSERT "))) saveAttempted.open();
          if (text === "SELECT pg_advisory_xact_lock(hashtext($1))") {
            const key = String(values[0]);
            while (locks.has(key)) await locks.get(key)!.promise;
            const held = gate();
            locks.set(key, held);
            unlock = () => { locks.delete(key); held.open(); };
            events.push(`${name}:locked`);
          }
          const result = await raw.query(text, values);
          if (text === "COMMIT" || text === "ROLLBACK") {
            events.push(`${name}:${text}`);
            unlock?.();
          }
          return result;
        }
      };
    };
    const store = new PostgresWorkflowRunStore({
      client: connection("pool"), createTable: false,
      connect: async () => connection(leased.length === 0 ? "conditional" : "save")
    });
    const conditional = store.saveIf(input.run.id, async (current) => {
      building.open();
      await resumeBuild.promise;
      expect(current?.metadata?.count).toBe(0);
      return { ...input, metadata: { count: 1 } };
    }).then((record) => ({ record }), (error: unknown) => ({ error }));
    await building.promise;
    const ordinary = store.save({ ...input, metadata: { count: 99 } });
    await saveAttempted.promise;
    resumeBuild.open();
    const [conditionalResult, saved] = await Promise.all([conditional, ordinary]);
    expect(conditionalResult).toMatchObject({ record: { metadata: { count: 1 } } });
    expect(events).toEqual(["conditional:locked", "conditional:COMMIT", "save:locked", "save:COMMIT"]);
    expect(await store.get(input.run.id)).toEqual(saved);
    expect(saved.metadata?.count).toBe(99);
    expect(leased.map((client) => client.releases)).toEqual([1, 1]);
    expect(locks.size).toBe(0);
  });

  it("database errors are replaced by a fixed message without private data", async () => {
    const input = await fixture();
    for (const operation of ["save", "get", "list", "saveIf"] as const) {
      const client = new FakeQuery();
      privateFailure(client.failure);
      client.failNext = operation === "save" || operation === "saveIf" ? "INSERT" : "SELECT record";
      const store = new PostgresWorkflowRunStore({ client, createTable: false });
      const action = () => operation === "save" ? store.save(input) : operation === "get" ? store.get(input.run.id)
        : operation === "list" ? store.list() : store.saveIf(input.run.id, () => input);
      await expectDatabaseFailure(action, operation, "22P02");
    }
  });

  it("a build exception is rethrown unchanged after rollback", async () => {
    for (const cleanupFails of [false, true]) {
      const client = new FakeQuery();
      const failure = privateFailure();
      const store = new PostgresWorkflowRunStore({ client, createTable: false, connect: async () => ({
        query: (text, values) => client.query(text, values),
        release: () => { client.release(); if (cleanupFails) throw privateFailure(); }
      }) });
      await expect(store.saveIf("run-a", async () => {
        if (cleanupFails) client.failNext = "ROLLBACK";
        throw failure;
      })).rejects.toBe(failure);
      expect(transactionCalls(client)).toEqual(["BEGIN", "SELECT", "SELECT", "ROLLBACK"]);
      expect(client.releases).toBe(1);
    }
  });

  it("redacts initialization, connection and transaction lifecycle failures", async () => {
    const input = await fixture();
    for (const phase of ["CREATE TABLE", "CREATE INDEX"]) {
      const client = new FakeQuery();
      privateFailure(client.failure);
      client.failNext = phase;
      const store = new PostgresWorkflowRunStore({ client });
      await expectDatabaseFailure(() => store.get(input.run.id), "initialize", "22P02");
      expect(await store.list()).toEqual([]);
      expect(client.calls.filter(({ text }) => text.startsWith(phase))).toHaveLength(2);
    }
    for (const operation of ["save", "saveIf"] as const) {
      for (const phase of ["BEGIN", "SELECT pg_advisory", "SELECT record", "INSERT", "COMMIT", "connect", "release"]) {
        if (operation === "save" && phase === "SELECT record") continue;
        const client = new FakeQuery(), leased = new FakeQuery();
        privateFailure(leased.failure);
        leased.failNext = phase;
        const store = new PostgresWorkflowRunStore({ client, createTable: false, connect: async () => {
          if (phase === "connect") throw privateFailure();
          return {
            query: (text, values) => leased.query(text, values),
            release: () => { leased.release(); if (phase === "release") throw privateFailure(); }
          };
        } });
        await expectDatabaseFailure(() => operation === "save" ? store.save(input) : store.saveIf(input.run.id, () => input), operation, "22P02");
        expect(leased.releases).toBe(phase === "connect" ? 0 : 1);
        if (phase !== "connect" && phase !== "release") expect(leased.calls.at(-1)?.text).toBe("ROLLBACK");
      }
    }
  });

  it("copies only an own five-character uppercase SQLSTATE", async () => {
    const inherited: unknown = Object.create({ code: "22P02" });
    const cases: [unknown, string | undefined][] = [
      [{ code: "23505" }, "23505"], [{ code: "22p02" }, undefined], [{ code: "123456" }, undefined],
      [{ code: "2200" }, undefined], [{ code: sentinel }, undefined], [{ code: 22000 }, undefined],
      [inherited, undefined], [null, undefined], [sentinel, undefined],
      [Object.defineProperty({}, "code", { get: () => { throw new Error(sentinel); } }), undefined]
    ];
    for (const [failure, sqlState] of cases) {
      const store = new PostgresWorkflowRunStore({ client: { query: async () => { throw failure; } }, createTable: false });
      await expectDatabaseFailure(() => store.get("run-a"), "get", sqlState);
    }
  });

  it("serializes concurrent conditional updates on a dedicated client", async () => {
    const client = new FakeQuery();
    const store = new PostgresWorkflowRunStore({ client });
    const input = await fixture();
    await store.save({ ...input, metadata: { count: 0 } });
    const seen: number[] = [];
    const update = () => store.saveIf(input.run.id, (current) => {
      const count = current?.metadata?.count;
      if (typeof count !== "number") throw new Error("missing counter");
      seen.push(count);
      return { ...input, metadata: { count: count + 1 } };
    });
    await Promise.all([update(), update()]);
    expect(seen).toEqual([0, 1]);
    expect((await store.get(input.run.id))?.metadata?.count).toBe(2);
  });
});

interface EmbeddedDatabase extends PostgresQueryable { close(): Promise<void>; }
function isDatabase(value: unknown): value is EmbeddedDatabase {
  return typeof value === "object" && value !== null && "query" in value && typeof value.query === "function"
    && "close" in value && typeof value.close === "function";
}
async function withDatabase(run: (client: PostgresQueryable) => Promise<void>): Promise<void> {
  const module: unknown = await import(process.env.OMEGA_TEST_PGLITE!);
  if (typeof module !== "object" || module === null || !("PGlite" in module) || typeof module.PGlite !== "function") {
    throw new Error("OMEGA_TEST_PGLITE must export a PGlite constructor");
  }
  const PGlite = module.PGlite as new () => unknown;
  const db = new PGlite();
  if (!isDatabase(db)) throw new Error("PGlite must expose query and close");
  try { await run({ query: (text, values) => db.query(text, values) }); }
  finally { await db.close(); }
}

describe.skipIf(!process.env.OMEGA_TEST_PGLITE)("against real PostgreSQL (PGlite)", () => {
  it("round trips save/get/list with a status filter", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      await store.save(await fixture("new", "succeeded", later));
      await store.save(await fixture("old-b"));
      const saved = await store.save(await fixture("old-a"));
      const reader = new PostgresWorkflowRunStore({ client, createTable: false });
      expect(await reader.get(saved.id)).toEqual(saved);
      expect((await reader.list()).map(({ id }) => id)).toEqual(["old-a", "old-b", "new"]);
      expect((await reader.list("waiting")).map(({ id }) => id)).toEqual(["old-a", "old-b"]);
      expect(await reader.get("absent")).toBeUndefined();
    });
  });

  it("conditionally updates an existing run with saveIf", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      const input = await fixture();
      const saved = await store.save(input);
      const updated = await store.saveIf(saved.id, (current) => {
        expect(current).toEqual(saved);
        return { ...input, run: { ...input.run, status: "succeeded" }, metadata: { approved: true } };
      });
      expect(updated?.status).toBe("succeeded");
      expect(await store.get(saved.id)).toEqual(updated);
      expect(await store.list("waiting")).toEqual([]);
      expect(await store.saveIf(saved.id, () => undefined)).toBeUndefined();
      expect(await store.get(saved.id)).toEqual(updated);
    });
  });

  it("makes the second concurrent saveIf see the first record", async () => {
    await withDatabase(async (client) => {
      const store = new PostgresWorkflowRunStore({ client });
      const input = await fixture();
      await store.save({ ...input, metadata: { count: 0 } });
      const seen: number[] = [];
      const update = () => store.saveIf(input.run.id, (current) => {
        const count = current?.metadata?.count;
        if (typeof count !== "number") throw new Error("missing counter");
        seen.push(count);
        return { ...input, metadata: { count: count + 1 } };
      });
      const results = await Promise.all([update(), update()]);
      expect(seen).toEqual([0, 1]);
      expect(results.map((record) => record?.metadata?.count)).toEqual([1, 2]);
      expect((await store.get(input.run.id))?.metadata?.count).toBe(2);
    });
  });
});
