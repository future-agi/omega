import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { PostgresQueryable } from "./postgres-workflow-run-store.js";
import { InMemoryRecordManager, indexDocuments, type RecordManager } from "./vector-indexing.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

// Resolve inside each named test so a missing implementation fails assertions, not collection.
const modulePath = "./postgres-record-manager.js";
const load = () => import(modulePath) as Promise<typeof import("./postgres-record-manager.js")>;

interface Row { id: number; scope: string; key: string; group: string; updated: number; position: number | null }
interface Call { text: string; values: unknown[] }

/**
 * A fake PostgreSQL that executes the record manager's own statements against in-memory tables, keyed by the qualified
 * table name so several managers on one database share rows. It understands only the statement shapes the module sends
 * and fails on any other statement, so a new query shape must be taught here.
 */
class FakePostgres {
  readonly tables = new Map<string, Row[]>();
  readonly calls: Call[] = [];
  readonly created: string[] = [];
  serverNow = 1_000;
  failOn: ((call: Call) => boolean) | undefined;
  private nextId = 1;
  private snapshot: Map<string, Row[]> | undefined;
  private depth = 0;
  maxDepth = 0;

  client(): PostgresQueryable & { release(): void } {
    return { query: (text, values) => this.query(text, values), release: () => undefined };
  }

  rows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) { rows = []; this.tables.set(table, rows); }
    return rows;
  }

  async query(text: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, values });
    this.depth += 1;
    this.maxDepth = Math.max(this.maxDepth, this.depth);
    try {
      await Promise.resolve();
      if (this.failOn?.({ text, values })) throw Object.assign(new Error("private-driver-detail"), { code: "23505" });
      return this.run(text, values);
    } finally { this.depth -= 1; }
  }

  private run(text: string, values: unknown[]): { rows: Record<string, unknown>[] } {
    const table = /(?:FROM|INTO|EXISTS|DELETE FROM)\s+("[^"]+"\."[^"]+")/.exec(text)?.[1] ?? "";
    if (text === "BEGIN") {
      if (this.snapshot) throw new Error("overlapping transactions on one connection");
      this.snapshot = new Map([...this.tables].map(([name, rows]) => [name, rows.map((row) => ({ ...row }))]));
      return { rows: [] };
    }
    if (text === "COMMIT" || text === "ROLLBACK") {
      if (!this.snapshot) throw new Error("no transaction");
      if (text === "ROLLBACK") { this.tables.clear(); for (const [name, rows] of this.snapshot) this.tables.set(name, rows); }
      this.snapshot = undefined;
      return { rows: [] };
    }
    if (text.startsWith("SELECT pg_advisory_xact_lock")) { if (!this.snapshot) throw new Error("advisory lock outside a transaction"); return { rows: [] }; }
    if (text.startsWith("CREATE TABLE IF NOT EXISTS")) { this.created.push(table); this.rows(table); return { rows: [] }; }
    if (text.startsWith("CREATE INDEX IF NOT EXISTS")) return { rows: [] };
    if (text.includes("clock_timestamp()")) return { rows: [{ now: this.serverNow }] };
    if (!this.tables.has(table)) throw Object.assign(new Error(`relation ${table} does not exist`), { code: "42P01" });
    const rows = this.rows(table);
    if (text.startsWith("INSERT INTO")) {
      const [scope, key, group, updated] = values as [string, string, string, number];
      const existing = rows.find((row) => row.scope === scope && row.key === key && row.group === group);
      if (existing) { existing.updated = updated; return { rows: [] }; }
      const sibling = rows.find((row) => row.scope === scope && row.key === key);
      const id = this.nextId++;
      rows.push({ id, scope, key, group, updated, position: sibling ? (sibling.position ?? sibling.id) : null });
      return { rows: [] };
    }
    const scope = values[0] as string;
    const filter = this.filter(text, values);
    if (text.startsWith("DELETE FROM")) {
      const keys = new Set(values[1] as string[]);
      this.tables.set(table, rows.filter((row) => !(row.scope === scope && keys.has(row.key) && filter(row))));
      return { rows: [] };
    }
    if (text.includes("SELECT DISTINCT key")) {
      const keys = new Set(values[1] as string[]);
      return { rows: [...new Set(rows.filter((row) => row.scope === scope && keys.has(row.key)).map((row) => row.key))].map((key) => ({ key })) };
    }
    if (text.includes("GROUP BY key")) {
      const all = text.includes("bool_and");
      const byKey = new Map<string, Row[]>();
      for (const row of rows.filter((item) => item.scope === scope)) byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);
      const picked = [...byKey].filter(([, members]) => (all ? members.every(filter) : members.some(filter)));
      const order = (members: Row[]) => Math.min(...members.map((row) => row.position ?? row.id));
      return { rows: picked.sort((a, b) => order(a[1]) - order(b[1])).map(([key]) => ({ key })) };
    }
    throw new Error(`unhandled statement: ${text}`);
  }

  private filter(text: string, values: unknown[]): (row: Row) => boolean {
    const before = /updated < \$(\d+)/.exec(text);
    const groups = /group_id = ANY\(\$(\d+)::text\[\]\)/.exec(text);
    const limit = before ? values[Number(before[1]) - 1] as number : undefined;
    const allowed = groups ? new Set(values[Number(groups[1]) - 1] as string[]) : undefined;
    return (row) => (limit === undefined || row.updated < limit) && (allowed === undefined || allowed.has(row.group));
  }
}

const namespace = "collection";
const backends = [
  { name: "InMemoryRecordManager", open: (now: () => number) => new InMemoryRecordManager({ namespace, clock: now }) },
  { name: "PostgresRecordManager", open: async (now: () => number) => {
    const { PostgresRecordManager } = await load();
    return new PostgresRecordManager({ client: new FakePostgres().client(), namespace, now });
  } }
];

describe.each(backends)("$name conformance", ({ open }) => {
  it("preserves duplicate existence flags and independently timestamps each group", async () => {
    let time = 10.25;
    const clock = vi.fn(() => time);
    const manager: RecordManager = await open(clock);
    expect(manager.namespace).toBe(namespace);
    expect(await manager.now()).toBe(time);
    clock.mockClear();
    await manager.update(["shared", "other", "shared", "shared"], { groupIds: [null, "B", "B", null], timeAtLeast: time });
    expect(clock).toHaveBeenCalledOnce();
    expect(await manager.exists(["other", "absent", "shared", "other"])).toEqual([true, false, true, true]);
    time = 20.5;
    await manager.update(["shared"], { groupIds: ["B"] });
    expect(await manager.listKeys({ before: 10.25 })).toEqual([]);
    expect(await manager.listKeys({ before: time, groupIds: ["B"] })).toEqual(["other"]);
    expect(await manager.listKeys({ before: time, groupIds: [null] })).toEqual(["shared"]);
    expect(await manager.listKeys({ before: time, allMemberships: true })).toEqual(["other"]);
    expect(await manager.listKeys({ groupIds: ["B"], allMemberships: true })).toEqual(["other"]);
    expect(await manager.listKeys({ groupIds: [null, "B"], allMemberships: true })).toEqual(["shared", "other"]);
    expect(await manager.listKeys({ groupIds: [] })).toEqual([]);
    await manager.deleteKeys(["shared", "other"], { groupIds: [] });
    await manager.deleteKeys(["shared", "other", "missing", "other"], { before: time, groupIds: ["B"] });
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(["shared"]);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["shared"]);
    expect(await manager.exists(["other", "shared"])).toEqual([false, true]);
  });

  it("keeps key insertion order after partial deletion; reinserts a fully deleted key last", async () => {
    const manager = await open(() => 10);
    await manager.update(["z", "a", "z"], { groupIds: ["first", "keep", "keep"] });
    expect(await manager.listKeys({ groupIds: ["keep"] })).toEqual(["z", "a"]);
    await manager.deleteKeys(["z"], { groupIds: ["first"] });
    expect(await manager.listKeys({})).toEqual(["z", "a"]);
    await manager.deleteKeys(["z", "z", "missing"]);
    await manager.update(["z"], { groupIds: ["keep"] });
    expect(await manager.listKeys({})).toEqual(["a", "z"]);
  });

  it("round-trips distinct JavaScript keys and groups, including NULs and lone surrogates", async () => {
    const manager = await open(() => 10);
    const strings = ["k", "k\0x", "k\0y", "k\uD800", "k\uD801", "k\uDC00", "k�", "null"];
    await manager.update(strings, { groupIds: [...strings] });
    await manager.update(["null-group"], { groupIds: [null] });
    expect(await manager.listKeys({})).toEqual([...strings, "null-group"]);
    for (const group of strings) expect(await manager.listKeys({ groupIds: [group] })).toEqual([group]);
    expect(await manager.listKeys({ groupIds: [null] })).toEqual(["null-group"]);
    await manager.deleteKeys(["k\uD800", "k\0x"]);
    expect(await manager.exists(strings)).toEqual([true, false, true, false, true, true, true, true]);
  });

  it("snapshots mutable inputs before yielding and returns detached key lists", async () => {
    const manager = await open(() => 10);
    const keys = ["first"], groupIds = ["source"];
    const pending = manager.update(keys, { groupIds });
    keys[0] = groupIds[0] = "changed";
    await pending;
    const listed = await manager.listKeys({ groupIds: ["source"] });
    expect(listed).toEqual(["first"]);
    listed.push("changed");
    expect(await manager.listKeys({})).toEqual(["first"]);
  });

  it("validates the whole batch, clock floor and finite timestamps before writing", async () => {
    let time = 10;
    const manager = await open(() => time);
    await expect(manager.update(["a"], { groupIds: [] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a", ""], { groupIds: [null, null] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a", "b"], { groupIds: [null, ""] })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: [null], timeAtLeast: 11 })).rejects.toThrow();
    await expect(manager.update(["a"], { groupIds: [null], timeAtLeast: NaN })).rejects.toThrow(TypeError);
    for (time of [NaN, Infinity, -Infinity]) {
      await expect(manager.now()).rejects.toThrow(TypeError);
      await expect(manager.update(["a"], { groupIds: [null] })).rejects.toThrow(TypeError);
    }
    expect(await manager.listKeys({})).toEqual([]);
  });

  it("ignores inherited options, rejects sparse inputs and leaves invalid deletes unapplied", async () => {
    const manager = await open(() => 10);
    const inherited = new Array<string>(1);
    Object.setPrototypeOf(inherited, { 0: "a" });
    await expect(manager.exists(inherited)).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], { groupIds: new Array<string>(1) })).rejects.toThrow(TypeError);
    await expect(manager.update(["a"], Object.create({ groupIds: [null] }) as { groupIds: null[] })).rejects.toThrow(TypeError);
    await manager.update(["a"], { groupIds: [null] });
    await expect(manager.deleteKeys(["a", ""])).rejects.toThrow(TypeError);
    await expect(manager.deleteKeys(["a"], { before: NaN })).rejects.toThrow(TypeError);
    await expect(manager.deleteKeys(["a"], { groupIds: [null, ""] })).rejects.toThrow(TypeError);
    await expect(manager.listKeys({ allMemberships: "yes" as unknown as boolean })).rejects.toThrow(TypeError);
    expect(await manager.listKeys(Object.create({ before: 0 }) as { before: number })).toEqual(["a"]);
  });
});

describe("PostgresRecordManager storage", () => {
  it("is exported from the package entry point", async () => {
    const barrel = await import("./index.js") as Record<string, unknown>;
    expect(barrel.PostgresRecordManager).toBeTypeOf("function");
    expect(barrel.PostgresRecordManagerError).toBeTypeOf("function");
  }, 60_000); // The entry point is large; loading it cold takes a few seconds.

  it("shares keys and per-group timestamps between managers on one database, as ingestion workers do", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    let time = 1;
    const first = new PostgresRecordManager({ client: db.client(), namespace, now: () => time });
    await first.update(["z", "a"], { groupIds: [null, "A"] });
    time = 2;
    await first.update(["z"], { groupIds: ["B"] });
    const second = new PostgresRecordManager({ client: db.client(), namespace, createTable: false });
    expect(await second.listKeys({})).toEqual(["z", "a"]);
    expect(await second.listKeys({ before: 2, groupIds: [null] })).toEqual(["z"]);
    expect(await second.listKeys({ before: 2, groupIds: ["B"] })).toEqual([]);
    expect(await second.listKeys({ groupIds: ["B"] })).toEqual(["z"]);
  });

  it("isolates equal keys across distinct namespaces in one table", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    const managers = ["n\uD800", "n\uD801", "n\0a", "n\0b"].map((ns) => new PostgresRecordManager({ client: db.client(), namespace: ns }));
    for (const manager of managers) {
      expect(await manager.exists(["shared"])).toEqual([false]);
      await manager.update(["shared"], { groupIds: [null] });
    }
    await managers[0]!.deleteKeys(["shared"]);
    expect(await managers[0]!.listKeys({})).toEqual([]);
    for (const manager of managers.slice(1)) expect(await manager.listKeys({})).toEqual(["shared"]);
  });

  it("reads the timestamp from the database clock in milliseconds unless a clock is given", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    db.serverNow = 5_000;
    const manager = new PostgresRecordManager({ client: db.client(), namespace });
    expect(await manager.now()).toBe(5_000);
    await manager.update(["a"], { groupIds: [null] });
    db.serverNow = 6_000;
    await manager.update(["b"], { groupIds: [null] });
    expect(await manager.listKeys({ before: 5_500 })).toEqual(["a"]);
  });

  it("rejects invalid schema and table names and a non-boolean createTable before any query", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    for (const table of ["", "9start", "two.names", "records\n", 'x"; DROP TABLE y; --', "x".repeat(64)]) {
      expect(() => new PostgresRecordManager({ client: db.client(), namespace, table })).toThrow();
    }
    expect(() => new PostgresRecordManager({ client: db.client(), namespace, schema: "bad schema" })).toThrow();
    expect(() => new PostgresRecordManager({ client: db.client(), namespace, createTable: "false" as unknown as boolean })).toThrow(TypeError);
    expect(() => new PostgresRecordManager({ client: db.client(), namespace: "" })).toThrow(TypeError);
    expect(db.calls).toEqual([]);
  });

  it("creates the default or a custom schema-qualified table once, and createSchema() creates it on demand", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    const defaults = new PostgresRecordManager({ client: db.client(), namespace });
    await defaults.update(["a"], { groupIds: [null] });
    await defaults.update(["b"], { groupIds: [null] });
    expect(db.created).toEqual(['"public"."omega_index_records"']);
    const custom = new PostgresRecordManager({ client: db.client(), namespace, schema: "Tenant_A", table: "Custom_records1" });
    await custom.createSchema();
    await custom.createSchema();
    expect(db.created).toEqual(['"public"."omega_index_records"', '"Tenant_A"."Custom_records1"']);
    expect(await custom.listKeys({})).toEqual([]);
    expect(await defaults.listKeys({})).toEqual(["a", "b"]);
  });

  it("with createTable: false never creates the table, and an operation on a missing table fails payload-free", async () => {
    const { PostgresRecordManager, PostgresRecordManagerError } = await load();
    const db = new FakePostgres();
    const manager = new PostgresRecordManager({ client: db.client(), namespace, createTable: false });
    const failure: unknown = await manager.update(["a"], { groupIds: [null] }).then(() => undefined, (reason: unknown) => reason);
    expect(failure).toBeInstanceOf(PostgresRecordManagerError);
    expect(failure).toMatchObject({ operation: "update", code: "database_error", sqlState: "42P01" });
    expect(db.created).toEqual([]);
    expect(db.calls.some((call) => call.text.startsWith("CREATE"))).toBe(false);
  });

  it.each(["update", "deleteKeys"] as const)("rolls back a mid-batch %s failure and exposes no payload", async (operation) => {
    const { PostgresRecordManager, PostgresRecordManagerError } = await load();
    const db = new FakePostgres();
    const key = "private-record-key", group = "private-record-group", ns = "private-namespace";
    const manager = new PostgresRecordManager({ client: db.client(), namespace: ns, now: () => 10 });
    const batch = [key, "second"];
    const previous = operation === "update" ? ["prior"] : ["prior", ...batch];
    await manager.update(previous, { groupIds: previous.map(() => group) });
    let writes = 0;
    db.failOn = (call) => {
      if (!(operation === "update" ? call.text.startsWith("INSERT INTO") : call.text.startsWith("DELETE FROM"))) return false;
      writes += 1;
      return operation === "update" ? writes === 2 : writes === 1;
    };
    const mutate = () => operation === "update" ? manager.update(batch, { groupIds: [group, group] }) : manager.deleteKeys(batch);
    const failure: unknown = await mutate().then(() => undefined, (reason: unknown) => reason);
    expect(failure).toBeInstanceOf(PostgresRecordManagerError);
    expect(failure).toMatchObject({ operation, code: "database_error", sqlState: "23505" });
    expect(failure).not.toHaveProperty("cause");
    for (const value of [String(failure), JSON.stringify(failure), inspect(failure, { showHidden: true })]) {
      for (const secret of [key, group, ns, "private-driver-detail"]) expect(value).not.toContain(secret);
    }
    db.failOn = undefined;
    expect(await manager.listKeys({ groupIds: [group] })).toEqual(previous);
    await mutate();
    expect(await manager.listKeys({})).toEqual(operation === "update" ? ["prior", ...batch] : ["prior"]);
  });

  it("serializes overlapping calls on one client so transactions never overlap", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    const manager = new PostgresRecordManager({ client: db.client(), namespace, now: () => 10 });
    await Promise.all(["a", "b", "c", "d"].map((key) => manager.update([key], { groupIds: [null] })));
    expect(db.maxDepth).toBe(1);
    expect(await manager.listKeys({})).toEqual(["a", "b", "c", "d"]);
  });

  it("takes a connection per write from connect() and releases it, even when the write fails", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    let released = 0, opened = 0;
    const connect = async () => { opened += 1; return { ...db.client(), release: () => { released += 1; } }; };
    const manager = new PostgresRecordManager({ client: db.client(), connect, namespace, now: () => 10 });
    await manager.update(["a"], { groupIds: [null] });
    db.failOn = (call) => call.text.startsWith("INSERT INTO");
    await expect(manager.update(["b"], { groupIds: [null] })).rejects.toThrow();
    db.failOn = undefined;
    await manager.deleteKeys(["a"]);
    expect(opened).toBeGreaterThanOrEqual(3);
    expect(released).toBe(opened);
    expect(await manager.listKeys({})).toEqual([]);
  });

  it("builds from a pool the way the ingestion guide shows: a client, connect() and createSchema()", async () => {
    const { PostgresRecordManager } = await load();
    const db = new FakePostgres();
    const pool = { ...db.client(), connect: async () => db.client() };
    const recordManager = new PostgresRecordManager({ client: pool, connect: () => pool.connect(), namespace: "help-centre" });
    await recordManager.createSchema();
    expect(db.created).toEqual(['"public"."omega_index_records"']);
    await recordManager.update(["a"], { groupIds: [null] });
    expect(await recordManager.exists(["a"])).toEqual([true]);
  });

  it("incrementally cleans touched sources, deleting the shared vector only after its last owner leaves", async () => {
    const { PostgresRecordManager } = await load();
    let time = 10;
    const manager = new PostgresRecordManager({ client: new FakePostgres().client(), namespace, now: () => time });
    const store = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts) => texts.map(() => [1, 0]) } });
    const doc = (id: string, pageContent: string): Doc => ({ id, pageContent, metadata: {} });
    const options = { cleanup: "incremental" as const, sourceIdKey: (item: Doc) => item.id! };
    const run = (docs: Doc[]) => indexDocuments(docs, manager, store, options);
    const contents = async () => (await store.similaritySearch("query", 10)).map((item) => item.pageContent).sort();
    expect(await run([doc("A", "shared"), doc("B", "shared"), doc("A", "old"), doc("C", "untouched")]))
      .toEqual({ numAdded: 3, numUpdated: 0, numSkipped: 0, numDeleted: 0 });
    const shared = await manager.listKeys({ groupIds: ["B"] });
    expect(shared).toHaveLength(1);
    time++;
    expect(await run([doc("A", "new")])).toEqual({ numAdded: 1, numUpdated: 0, numSkipped: 0, numDeleted: 1 });
    expect(await contents()).toEqual(["new", "shared", "untouched"]);
    expect(await manager.listKeys({ groupIds: ["B"] })).toEqual(shared);
    time++;
    expect(await run([doc("B", "new")])).toEqual({ numAdded: 0, numUpdated: 0, numSkipped: 1, numDeleted: 1 });
    expect(await contents()).toEqual(["new", "untouched"]);
    expect(await manager.exists(shared)).toEqual([false]);
  });
});

interface EmbeddedDatabase extends PostgresQueryable { close(): Promise<void>; }
function isDatabase(value: unknown): value is EmbeddedDatabase {
  return typeof value === "object" && value !== null && "query" in value && typeof value.query === "function"
    && "close" in value && typeof value.close === "function";
}
async function withDatabase(run: (client: PostgresQueryable, calls: Call[]) => Promise<void>): Promise<void> {
  const module: unknown = await import(process.env.OMEGA_TEST_PGLITE!);
  if (typeof module !== "object" || module === null || !("PGlite" in module) || typeof module.PGlite !== "function") {
    throw new Error("OMEGA_TEST_PGLITE must export a PGlite constructor");
  }
  const PGlite = module.PGlite as new () => unknown;
  const db = new PGlite();
  if (!isDatabase(db)) throw new Error("PGlite must expose query and close");
  const calls: Call[] = [];
  try { await run({ query: (text, values) => { calls.push({ text, values: values ?? [] }); return db.query(text, values); } }, calls); }
  finally { await db.close(); }
}

describe.skipIf(!process.env.OMEGA_TEST_PGLITE)("PostgresRecordManager against real PostgreSQL (PGlite)", () => {
  it("runs its SQL: updates, existence, insertion order, group filters and deletes", async () => {
    await withDatabase(async (client) => {
      const { PostgresRecordManager } = await load();
      const manager = new PostgresRecordManager({ client, namespace: "docs", now: () => 100 });
      await manager.createSchema();
      await manager.createSchema();
      await manager.update(["b", "a", "b"], { groupIds: ["g1", "g1", "g2"] });
      expect(await manager.exists(["a", "z", "b", "a"])).toEqual([true, false, true, true]);
      expect(await manager.listKeys()).toEqual(["b", "a"]);
      expect(await manager.listKeys({ groupIds: ["g2"] })).toEqual(["b"]);
      expect(await manager.listKeys({ groupIds: ["g2"], allMemberships: true })).toEqual([]);
      expect(await manager.listKeys({ before: 101 })).toEqual(["b", "a"]);
      expect(await manager.listKeys({ before: 100 })).toEqual([]);
      await manager.deleteKeys(["b"], { groupIds: ["g1"] });
      expect(await manager.listKeys()).toEqual(["b", "a"]);
      await manager.deleteKeys(["b"], { groupIds: ["g2"] });
      expect(await manager.exists(["b"])).toEqual([false]);
      expect(await manager.listKeys()).toEqual(["a"]);
    });
  });

  it("keeps namespaces apart and lets a second manager on the same database see the first one's records", async () => {
    await withDatabase(async (client) => {
      const { PostgresRecordManager } = await load();
      const first = new PostgresRecordManager({ client, namespace: "one", now: () => 5 });
      const second = new PostgresRecordManager({ client, namespace: "one", now: () => 6 });
      const other = new PostgresRecordManager({ client, namespace: "two", now: () => 5 });
      await first.update(["k"], { groupIds: [null] });
      expect(await second.exists(["k"])).toEqual([true]);
      expect(await other.exists(["k"])).toEqual([false]);
      expect(await second.listKeys({ groupIds: [null] })).toEqual(["k"]);
    });
  });

  it("serves a database clock in milliseconds", async () => {
    await withDatabase(async (client) => {
      const { PostgresRecordManager } = await load();
      const stamp = await new PostgresRecordManager({ client, namespace: "clock" }).now();
      expect(Math.abs(stamp - Date.now())).toBeLessThan(60_000);
      expect(Number.isInteger(stamp)).toBe(true);
    });
  });

  it("takes a per-namespace advisory lock inside each write transaction", async () => {
    await withDatabase(async (client, calls) => {
      const { PostgresRecordManager } = await load();
      const a = new PostgresRecordManager({ client, namespace: "alpha", now: () => 1 });
      const b = new PostgresRecordManager({ client, namespace: "beta", now: () => 1 });
      await a.createSchema();
      calls.length = 0;
      await a.update(["k"], { groupIds: ["g"] });
      await b.deleteKeys(["k"]);
      const texts = calls.map((call) => call.text.trim().split(/\s+/).slice(0, 3).join(" "));
      expect(texts[0]).toBe("BEGIN");
      expect(calls[1]?.text).toContain("pg_advisory_xact_lock");
      expect(texts).toContain("COMMIT");
      const locks = calls.filter((call) => call.text.includes("pg_advisory_xact_lock")).map((call) => String(call.values[0])).filter((key) => !key.includes("schema"));
      expect(locks).toHaveLength(2);
      expect(locks[0]).toContain("alpha");
      expect(locks[1]).toContain("beta");
      expect(locks[0]).not.toBe(locks[1]);
    });
  });
});
