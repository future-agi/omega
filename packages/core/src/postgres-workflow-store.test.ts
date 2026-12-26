import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindWorkflowStore, InMemoryWorkflowStore } from "./workflow-store.js";
import type { JsonObject } from "./types.js";

// Local structural types and a runtime import by variable path keep this file collectible before
// the module exists, so every case fails by name on the tests-only commit.
type Namespace = readonly string[];
type Item = { namespace: string[]; key: string; value: JsonObject; createdAt: string; updatedAt: string };
type Search = { filter?: JsonObject; limit?: number; offset?: number };
type Listing = { prefix?: Namespace; suffix?: Namespace; maxDepth?: number; limit?: number; offset?: number };
type PutOptions = { ttlSeconds?: number | null };
interface Store {
  put(namespace: Namespace, key: string, value: JsonObject, options?: PutOptions): Promise<void>;
  get(namespace: Namespace, key: string): Promise<Item | undefined>;
  delete(namespace: Namespace, key: string): Promise<void>;
  search(prefix: Namespace, options?: Search): Promise<Item[]>;
  listNamespaces(options?: Listing): Promise<string[][]>;
  sweep?(): Promise<number>;
}
type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
type Pooled = Queryable & { release(): void };
type Options = {
  client: Queryable; connect?: () => Promise<Pooled>; schema?: string; table?: string; createTable?: boolean;
  defaultTtlSeconds?: number; now?: () => number;
};
type ErrorShape = Error & { code: string; sqlState?: string };

const modulePath = "./postgres-workflow-store.js";
const loaded = await import(modulePath).catch(() => ({})) as {
  PostgresWorkflowStore?: new (options: Options) => Store;
  PostgresWorkflowStoreError?: new (...args: never[]) => ErrorShape;
};
function create(options: Options): Store {
  if (loaded.PostgresWorkflowStore === undefined) throw new Error("PostgresWorkflowStore is not implemented");
  return new loaded.PostgresWorkflowStore(options);
}

const defaultTable = '"public"."omega_workflow_store"';
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
type Row = { namespace: string[]; key: string; value: unknown; created_at: unknown; updated_at: unknown; expires_at: number | null };
type Call = { text: string; values: unknown[] };

// The statements the store sends, pinned whole: values only ever appear as $n.
const putSql = (table: string) => `INSERT INTO ${table} AS existing (namespace, key, value, created_at, updated_at, expires_at) VALUES ($1::text[], $2, $3::jsonb, $4, $4, $5::double precision) ON CONFLICT (namespace, key) DO UPDATE SET value = EXCLUDED.value, created_at = CASE WHEN existing.expires_at IS NOT NULL AND existing.expires_at <= $6::double precision THEN EXCLUDED.created_at ELSE existing.created_at END, updated_at = EXCLUDED.updated_at, expires_at = EXCLUDED.expires_at`;
const getSql = (table: string) => `SELECT namespace, key, value, created_at, updated_at FROM ${table} WHERE namespace = $1::text[] AND key = $2 AND (expires_at IS NULL OR expires_at > $3::double precision)`;
const deleteSql = (table: string) => `DELETE FROM ${table} WHERE namespace = $1::text[] AND key = $2`;
const sweepSql = (table: string) => `WITH swept AS (DELETE FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= $1::double precision RETURNING 1) SELECT count(*)::int AS count FROM swept`;
const seedSql = (table: string) => `SELECT max(updated_at) AS at FROM ${table}`;
const tableSql = (table: string) => `CREATE TABLE IF NOT EXISTS ${table} (namespace text[] NOT NULL, key text NOT NULL, value jsonb NOT NULL, created_at text NOT NULL, updated_at text NOT NULL, expires_at double precision, PRIMARY KEY (namespace, key))`;

function compare(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return left.length - right.length;
}
/** jsonb equality ignores object key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, canonical(item)]));
}
function same(left: unknown, right: unknown): boolean { return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right)); }
function ident(text: string): string { return JSON.stringify(text); }

/** Answers the store's SQL from an in-test map, reading each parameter by the $n the statement names. */
class FakeQuery implements Queryable {
  readonly calls: Call[] = [];
  readonly rows = new Map<string, Row>();
  failNext: string | undefined;
  failure: Error = new Error("query failed");
  active = 0;
  overlapped = false;
  releases = 0;
  constructor(readonly tableName = defaultTable) {}
  release(): void { this.releases++; }
  seed(row: Omit<Row, "expires_at"> & { expires_at?: number | null }): void {
    this.rows.set(JSON.stringify([row.namespace, row.key]), { ...row, expires_at: row.expires_at ?? null });
  }

  async query(text: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, values });
    this.active++;
    if (this.active > 1) this.overlapped = true;
    try {
      await Promise.resolve();
      if (this.failNext !== undefined && text.startsWith(this.failNext)) {
        this.failNext = undefined;
        throw this.failure;
      }
      return { rows: this.answer(text, values) };
    } finally {
      this.active--;
    }
  }

  private answer(text: string, values: unknown[]): Record<string, unknown>[] {
    const table = this.tableName;
    if (text === tableSql(table)) return [];
    if (text.startsWith('CREATE INDEX IF NOT EXISTS "') && text.includes(` ON ${table} (`)) return [];
    if (text === seedSql(table)) {
      const stamps = [...this.rows.values()].map((row) => row.updated_at).filter((at): at is string => typeof at === "string").sort();
      return [{ at: stamps.at(-1) ?? null }];
    }
    if (text === putSql(table)) {
      const [namespace, key, json, at, expires, now] = values;
      if (values.length !== 6 || !Array.isArray(namespace) || typeof key !== "string" || typeof json !== "string" || typeof at !== "string"
        || !(expires === null || (typeof expires === "number" && Number.isFinite(expires))) || typeof now !== "number" || !Number.isFinite(now)) {
        throw new Error("unbound item");
      }
      const id = JSON.stringify([namespace, key]);
      const existing = this.rows.get(id);
      const expired = existing !== undefined && existing.expires_at !== null && existing.expires_at <= now;
      this.rows.set(id, {
        namespace: namespace as string[], key, value: JSON.parse(json), created_at: existing === undefined || expired ? at : existing.created_at,
        updated_at: at, expires_at: expires as number | null
      });
      return [];
    }
    if (text === getSql(table)) {
      const row = this.rows.get(JSON.stringify([values[0], values[1]]));
      return row === undefined || !this.alive(row, values[2]) ? [] : [this.out(row)];
    }
    if (text === deleteSql(table)) {
      this.rows.delete(JSON.stringify([values[0], values[1]]));
      return [];
    }
    if (text === sweepSql(table)) {
      let count = 0;
      for (const [id, row] of this.rows) {
        if (row.expires_at !== null && row.expires_at <= (values[0] as number)) { this.rows.delete(id); count++; }
      }
      return [{ count }];
    }
    if (text.startsWith(`SELECT namespace, key, value, created_at, updated_at FROM ${table} WHERE `)) return this.search(text, values);
    if (text.startsWith("SELECT DISTINCT ")) return this.list(text, values);
    throw new Error(`Unexpected SQL: ${text}`);
  }

  private alive(row: Row, now: unknown): boolean {
    if (typeof now !== "number") throw new Error("unbound clock");
    return row.expires_at === null || row.expires_at > now;
  }

  private out(row: Row): Record<string, unknown> {
    const { expires_at: _expires, ...rest } = structuredClone(row);
    return rest;
  }

  private matches(text: string, values: unknown[]): Row[] {
    const at = (index: string | undefined) => values[Number(index) - 1];
    const liveness = /\(expires_at IS NULL OR expires_at > \$(\d+)::double precision\)/.exec(text);
    if (liveness === null) throw new Error("missing expiry condition");
    const prefixed = /cardinality\(namespace\) >= \$(\d+)::int AND namespace\[1:\$\1::int\] = \$(\d+)::text\[\]/.exec(text);
    const prefix = prefixed === null ? [] : at(prefixed[2]) as string[];
    if (prefixed !== null) expect(at(prefixed[1])).toBe(prefix.length);
    const filters = [...text.matchAll(/value -> \$(\d+)::text = \$(\d+)::jsonb/g)]
      .map((found) => [at(found[1]) as string, JSON.parse(at(found[2]) as string)] as const);
    return [...this.rows.values()].filter((row) => this.alive(row, at(liveness[1]))
      && prefix.every((component, index) => row.namespace[index] === component)
      && filters.every(([field, expected]) => Object.hasOwn(row.value as object, field) && same((row.value as Record<string, unknown>)[field], expected)));
  }

  private paging(text: string, values: unknown[]): [number, number] {
    const paging = /LIMIT \$(\d+) OFFSET \$(\d+)$/.exec(text);
    if (paging === null) throw new Error("Missing paging");
    return [values[Number(paging[1]) - 1] as number, values[Number(paging[2]) - 1] as number];
  }

  private search(text: string, values: unknown[]): Record<string, unknown>[] {
    expect(text).toContain(' ORDER BY updated_at DESC, namespace COLLATE "C", key COLLATE "C" LIMIT $');
    const [limit, offset] = this.paging(text, values);
    return this.matches(text, values)
      .sort((a, b) => (a.updated_at === b.updated_at ? compare([...a.namespace, a.key], [...b.namespace, b.key])
        : String(a.updated_at) < String(b.updated_at) ? 1 : -1))
      .slice(offset, offset + limit).map((row) => this.out(row));
  }

  private list(text: string, values: unknown[]): Record<string, unknown>[] {
    expect(text).toMatch(/^SELECT DISTINCT (namespace|namespace\[1:\$\d+::int\]) COLLATE "C" AS ns FROM /);
    expect(text).toContain(" ORDER BY ns LIMIT $");
    const [limit, offset] = this.paging(text, values);
    const depth = /^SELECT DISTINCT namespace\[1:\$(\d+)::int\]/.exec(text);
    const maxDepth = depth === null ? undefined : values[Number(depth[1]) - 1] as number;
    const suffixed = /cardinality\(namespace\) >= \$(\d+)::int AND namespace\[cardinality\(namespace\) - \$\1::int \+ 1:cardinality\(namespace\)\] = \$(\d+)::text\[\]/.exec(text);
    const suffix = suffixed === null ? [] : values[Number(suffixed[2]) - 1] as string[];
    const distinct = new Map<string, string[]>();
    for (const row of this.matches(text, values)) {
      if (suffix.length > row.namespace.length || !suffix.every((component, index) => row.namespace[row.namespace.length - suffix.length + index] === component)) continue;
      const truncated = row.namespace.slice(0, maxDepth);
      distinct.set(JSON.stringify(truncated), truncated);
    }
    return [...distinct.values()].sort(compare).slice(offset, offset + limit).map((ns) => ({ ns }));
  }
}

function makeStore(client = new FakeQuery(), options: Partial<Options> = {}): { client: FakeQuery; store: Store } {
  return { client, store: create({ client, now: () => T0, ...options }) };
}
function setup(text: string, table = defaultTable): boolean { return text.startsWith("CREATE ") || text === seedSql(table); }
function dataCalls(client: FakeQuery): Call[] { return client.calls.filter(({ text }) => !setup(text, client.tableName)); }

const sentinel = "PRIVATE_STORE_DIAGNOSTIC_SENTINEL";
function privateFailure(): Error {
  return Object.assign(new Error(), { message: sentinel, detail: sentinel, where: sentinel, parameters: [sentinel], stack: sentinel, code: "22P02" });
}
async function failure(action: () => Promise<unknown>): Promise<unknown> {
  return action().then(() => undefined, (error: unknown) => error);
}
function thrown(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  return undefined;
}
function expectSameError(actual: unknown, expected: unknown, name: string): void {
  expect(expected, name).toBeInstanceOf(Error);
  expect(actual, name).toBeInstanceOf((expected as Error).constructor);
  expect((actual as Error).message, name).toBe((expected as Error).message);
}
function expectStoreError(error: unknown, message: string, code: string, sqlState?: string): void {
  expect(loaded.PostgresWorkflowStoreError).toBeDefined();
  expect(error).toBeInstanceOf(loaded.PostgresWorkflowStoreError);
  const typed = error as ErrorShape;
  expect(typed.name).toBe("PostgresWorkflowStoreError");
  expect(typed.message).toBe(message);
  expect(typed.code).toBe(code);
  expect(typed.sqlState).toBe(sqlState);
  for (const text of [String(typed), typed.message, JSON.stringify(typed), typed.stack ?? ""]) expect(text).not.toContain(sentinel);
  for (const name of ["cause", "detail", "where", "parameters"]) expect(typed).not.toHaveProperty(name);
}
const view = (items: Item[]) => items.map((item) => [item.namespace, item.key, item.value]);

describe("PostgresWorkflowStore", () => {
  it("creates the table and index once and quotes identifiers", async () => {
    const { client, store } = makeStore(new FakeQuery('"StoreSchema"."StoreTable"'), { schema: "StoreSchema", table: "StoreTable" });
    expect(client.calls).toEqual([]);
    await Promise.all([store.get(["a"], "k"), store.search([]), store.get(["a"], "k")]);
    const creates = client.calls.filter(({ text }) => text.startsWith("CREATE "));
    expect(creates).toHaveLength(3);
    expect(creates[0]!.text).toBe(tableSql('"StoreSchema"."StoreTable"'));
    expect(creates[0]!.text).toContain("expires_at double precision");
    expect(creates[1]!.text).toMatch(/^CREATE INDEX IF NOT EXISTS "StoreTable_[0-9a-f]{16}_updated_idx" ON "StoreSchema"."StoreTable" \(updated_at\)$/);
    expect(creates[2]!.text).toMatch(/^CREATE INDEX IF NOT EXISTS "StoreTable_[0-9a-f]{16}_expires_idx" ON "StoreSchema"."StoreTable" \(expires_at\) WHERE expires_at IS NOT NULL$/);
    expect(client.calls.filter(({ text }) => text === seedSql('"StoreSchema"."StoreTable"'))).toHaveLength(1);
    const long = "t".repeat(63);
    const hashed = makeStore(new FakeQuery(`"public".${ident(long)}`), { table: long });
    await hashed.store.get(["a"], "k");
    const indexes = hashed.client.calls.filter(({ text }) => text.startsWith("CREATE INDEX"));
    expect(indexes).toHaveLength(2);
    for (const { text } of indexes) {
      const indexName = /CREATE INDEX IF NOT EXISTS "([^"]+)"/.exec(text)![1]!;
      expect(Buffer.byteLength(indexName)).toBeLessThanOrEqual(63);
    }
  });

  it("rejects unsafe schema or table names before any query", async () => {
    for (const bad of ['a"b', "", "a b", "1x", "x".repeat(64), "a;drop table t", "naïve", "a-b", 5 as unknown as string]) {
      for (const field of ["schema", "table"] as const) {
        const client = new FakeQuery();
        expect(() => create({ client, [field]: bad }), `${field} ${String(bad)}`).toThrow(RangeError);
        expect(client.calls).toEqual([]);
      }
    }
    for (const good of ["_a1", "A".repeat(63), "x"]) {
      const client = new FakeQuery(`"public".${ident(good)}`);
      await create({ client, table: good, now: () => T0 }).get(["a"], "k");
      expect(client.calls[0]!.text).toBe(tableSql(`"public".${ident(good)}`));
    }
  });

  it("binds every namespace, key and value as a parameter", async () => {
    const { client, store } = makeStore();
    const hostile = "x'); DROP TABLE t;--";
    await store.put([hostile, "n"], hostile, { field: hostile }, { ttlSeconds: 60 });
    await store.get([hostile, "n"], hostile);
    await store.search([hostile], { filter: { [hostile]: hostile } });
    await store.listNamespaces({ prefix: [hostile], suffix: [hostile] });
    await store.delete([hostile], hostile);
    await store.sweep!();
    const calls = dataCalls(client);
    expect(calls).toHaveLength(6);
    for (const { text } of calls) {
      expect(text).not.toContain("DROP");
      expect(text).not.toContain(hostile);
      expect(text).not.toContain(String(T0));
      expect(text.replace(/"[A-Za-z_0-9]+"\."[A-Za-z_0-9]+"/g, "")).not.toMatch(/'/);
    }
    for (const { values } of calls.slice(0, 5)) expect(JSON.stringify(values)).toContain("DROP TABLE");
    expect(calls[0]!.values).toEqual([[hostile, "n"], hostile, JSON.stringify({ field: hostile }), "2026-01-01T00:00:00.000Z", T0 + 60_000, T0]);
    expect(calls[1]!.values).toEqual([[hostile, "n"], hostile, T0]);
    expect(calls[5]!.values).toEqual([T0]);
  });

  it("upserts by namespace and key, preserves createdAt and advances updatedAt", async () => {
    const { client, store } = makeStore();
    await store.put(["a", "b"], "k", { n: 1 });
    const first = await store.get(["a", "b"], "k");
    expect(first).toEqual({ namespace: ["a", "b"], key: "k", value: { n: 1 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    await store.put(["a", "b"], "k", { n: 2 });
    await store.put(["a", "b"], "other", { n: 3 });
    const second = await store.get(["a", "b"], "k");
    expect(second).toEqual({ namespace: ["a", "b"], key: "k", value: { n: 2 }, createdAt: first!.createdAt, updatedAt: "2026-01-01T00:00:00.001Z" });
    expect((await store.get(["a", "b"], "other"))!.updatedAt).toBe("2026-01-01T00:00:00.002Z");
    expect(client.rows.size).toBe(2);
    const inserts = dataCalls(client).filter(({ text }) => text.startsWith("INSERT"));
    expect(inserts).toHaveLength(3);
    for (const { text, values } of inserts) {
      expect(text).toBe(putSql(defaultTable));
      // createdAt is replaced only when the stored item had already expired.
      expect(text).toContain("created_at = CASE WHEN existing.expires_at IS NOT NULL AND existing.expires_at <= $6::double precision THEN EXCLUDED.created_at ELSE existing.created_at END");
      expect(values[4]).toBeNull();
    }
    expect(await store.get(["a"], "k")).toBeUndefined();
  });

  it("deletes only the requested item and tolerates a missing key", async () => {
    const { store } = makeStore();
    await store.put(["a"], "one", { n: 1 });
    await store.put(["a"], "two", { n: 2 });
    await store.put(["a", "b"], "one", { n: 3 });
    await store.delete(["a"], "one");
    await store.delete(["a"], "missing");
    await store.delete(["nothing"], "one");
    expect(await store.get(["a"], "one")).toBeUndefined();
    expect((await store.get(["a"], "two"))!.value).toEqual({ n: 2 });
    expect((await store.get(["a", "b"], "one"))!.value).toEqual({ n: 3 });
  });

  it("searches tuple prefixes with exact top-level filters newest-updated first", async () => {
    const { client, store } = makeStore();
    await store.put(["a", "b"], "old", { kind: "x", tags: [1, 2], nested: { p: 1, q: 2 }, none: null });
    await store.put(["a"], "mid", { kind: "y" });
    await store.put(["a", "b", "c"], "new", { kind: "x", tags: [2, 1] });
    await store.put(["z"], "outside", { kind: "x" });
    const keys = async (prefix: Namespace, options?: Search) => (await store.search(prefix, options)).map((item) => item.key);
    expect(await keys(["a"])).toEqual(["new", "mid", "old"]);
    expect(await keys([])).toEqual(["outside", "new", "mid", "old"]);
    expect(await keys(["a", "b"])).toEqual(["new", "old"]);
    expect(await keys(["a"], { filter: { kind: "x" } })).toEqual(["new", "old"]);
    expect(await keys(["a"], { filter: { tags: [1, 2] } })).toEqual(["old"]);
    expect(await keys(["a"], { filter: { nested: { p: 1 } } })).toEqual([]);
    expect(await keys(["a"], { filter: { nested: { q: 2, p: 1 } } })).toEqual(["old"]);
    expect(await keys(["a"], { filter: { none: null } })).toEqual(["old"]);
    expect(await keys(["a"], { filter: { kind: "x", tags: [2, 1] } })).toEqual(["new"]);
    expect(await keys(["a"], { limit: 2, offset: 1 })).toEqual(["mid", "old"]);
    const before = client.calls.length;
    expect(await keys(["a"], { limit: 0 })).toEqual([]);
    expect(client.calls).toHaveLength(before);
    const text = dataCalls(client).find(({ text: sql }) => sql.includes("value -> "))!.text;
    expect(text).not.toContain("@>");
  });

  it("lists distinct namespaces with prefix, suffix, depth and pagination", async () => {
    const { store } = makeStore();
    for (const [namespace, key] of [[["a", "b"], "1"], [["a", "b"], "2"], [["a", "b", "c"], "1"], [["a", "x"], "1"], [["c", "d", "e"], "1"], [["b"], "1"]] as const) {
      await store.put(namespace, key, { n: 1 });
    }
    expect(await store.listNamespaces()).toEqual([["a", "b"], ["a", "b", "c"], ["a", "x"], ["b"], ["c", "d", "e"]]);
    expect(await store.listNamespaces({ prefix: ["a"] })).toEqual([["a", "b"], ["a", "b", "c"], ["a", "x"]]);
    expect(await store.listNamespaces({ suffix: ["b"] })).toEqual([["a", "b"], ["b"]]);
    expect(await store.listNamespaces({ suffix: ["d", "e"] })).toEqual([["c", "d", "e"]]);
    expect(await store.listNamespaces({ prefix: ["a"], suffix: ["c"], maxDepth: 2 })).toEqual([["a", "b"]]);
    expect(await store.listNamespaces({ maxDepth: 1 })).toEqual([["a"], ["b"], ["c"]]);
    expect(await store.listNamespaces({ maxDepth: 0 })).toEqual([[]]);
    expect(await store.listNamespaces({ suffix: ["nothing"], maxDepth: 0 })).toEqual([]);
    expect(await store.listNamespaces({ limit: 2, offset: 1 })).toEqual([["a", "b", "c"], ["a", "x"]]);
    expect(await store.listNamespaces({ limit: 0 })).toEqual([]);
  });

  it("validates namespaces, keys, values and paging exactly like the in-memory store before any query", async () => {
    const { client, store } = makeStore();
    const memory = new InMemoryWorkflowStore() as Store;
    let deep: JsonObject = { leaf: 1 };
    for (let level = 0; level < 65; level++) deep = { next: deep };
    const sparse = new Array<string>(2);
    const cases: [string, (target: Store) => Promise<unknown>][] = [
      ["namespace not a tuple", (s) => s.get("a" as unknown as string[], "k")],
      ["namespace too long", (s) => s.put(Array.from({ length: 65 }, () => "p"), "k", {})],
      ["empty part", (s) => s.put([""], "k", {})],
      ["NUL part", (s) => s.put(["a\0"], "k", {})],
      ["hole", (s) => s.delete(sparse, "k")],
      ["empty key", (s) => s.get(["a"], "")],
      ["long key", (s) => s.put(["a"], "k".repeat(257), {})],
      ["multibyte key", (s) => s.put(["a"], "é".repeat(129), {})],
      ["array value", (s) => s.put(["a"], "k", [] as unknown as JsonObject)],
      ["oversized value", (s) => s.put(["a"], "k", { text: "x".repeat(70_000) })],
      ["deep value", (s) => s.put(["a"], "k", deep)],
      ["non-finite number", (s) => s.put(["a"], "k", { n: Number.NaN })],
      ["ttl zero", (s) => s.put(["a"], "k", {}, { ttlSeconds: 0 })],
      ["ttl negative", (s) => s.put(["a"], "k", {}, { ttlSeconds: -1 })],
      ["ttl infinite", (s) => s.put(["a"], "k", {}, { ttlSeconds: Infinity })],
      ["ttl text", (s) => s.put(["a"], "k", {}, { ttlSeconds: "5" as unknown as number })],
      ["put options not an object", (s) => s.put(["a"], "k", {}, 5 as unknown as PutOptions)],
      ["put options null", (s) => s.put(["a"], "k", {}, null as unknown as PutOptions)],
      ["bad limit", (s) => s.search(["a"], { limit: 1001 })],
      ["bad offset", (s) => s.search(["a"], { offset: -1 })],
      ["bad filter", (s) => s.search(["a"], { filter: [] as unknown as JsonObject })],
      ["bad list limit", (s) => s.listNamespaces({ limit: 1.5 })],
      ["bad depth", (s) => s.listNamespaces({ maxDepth: 65 })],
      ["bad prefix", (s) => s.listNamespaces({ prefix: [1 as unknown as string] })]
    ];
    for (const [name, run] of cases) {
      expectSameError(await failure(() => run(store)), await failure(() => run(memory)), name);
    }
    expect(client.calls).toEqual([]);
  });

  it("rejects NUL characters in values before any query, and replaces a lone surrogate in a value", async () => {
    const { client, store } = makeStore();
    for (const value of [{ text: "a\0b" }, { "bad\0key": 1 }, { list: [{ deep: ["x\0"] }] }]) {
      const error = await failure(() => store.put(["a"], "k", value));
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/NUL/);
    }
    const filtered = await failure(() => store.search(["a"], { filter: { text: "a\0" } }));
    expect(filtered).toBeInstanceOf(TypeError);
    expect((filtered as Error).message).toMatch(/NUL/);
    for (const refused of [() => store.put(["a"], "k\ud800", {}), () => store.put(["a\ud800"], "k", {})]) {
      const lone = await failure(refused);
      expect(lone).toBeInstanceOf(TypeError);
      expect((lone as Error).message).toMatch(/surrogate/);
    }
    expect(client.calls).toEqual([]);
    await store.put(["a"], "half", { text: "a\ud800b" });
    expect((await store.get(["a"], "half"))!.value).toEqual({ text: "a\ufffdb" });
    await store.put(["a"], "k", { text: "literal \\u0000 text" });
    expect((await store.get(["a"], "k"))!.value).toEqual({ text: "literal \\u0000 text" });
  });

  it("wraps driver failures in a payload-free error with only the SQLSTATE", async () => {
    const operations: [string, string, (s: Store) => Promise<unknown>][] = [
      ["INSERT", "put", (s) => s.put(["a"], "k", {})],
      ["SELECT namespace, key", "get", (s) => s.get(["a"], "k")],
      ["DELETE", "delete", (s) => s.delete(["a"], "k")],
      ["SELECT namespace, key", "search", (s) => s.search(["a"])],
      ["SELECT DISTINCT", "listNamespaces", (s) => s.listNamespaces()],
      ["WITH swept", "sweep", (s) => s.sweep!()]
    ];
    for (const [prefix, name, run] of operations) {
      const { client, store } = makeStore();
      await store.put(["warm"], "up", {});
      client.failure = privateFailure();
      client.failNext = prefix;
      expectStoreError(await failure(() => run(store)), `Workflow store ${name} failed.`, "database_error", "22P02");
    }
    const { client, store } = makeStore();
    client.failure = Object.assign(new Error(sentinel), { code: "not a sqlstate" });
    client.failNext = "CREATE TABLE";
    expectStoreError(await failure(() => store.get(["a"], "k")), "Workflow store initialize failed.", "database_error", undefined);
    const odd = makeStore();
    odd.client.query = async (text) => ({ rows: text.startsWith("WITH swept") ? [{ count: sentinel }] : [] });
    expectStoreError(await failure(() => odd.store.sweep!()), "Workflow store sweep failed.", "database_error", undefined);
  });

  it("throws corrupt_item for malformed rows without echoing row content", async () => {
    const good = { namespace: ["a"], key: "k", value: { n: 1 }, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
    const bad: Record<string, Partial<Row>> = {
      "array value": { value: [sentinel] },
      "string value": { value: sentinel },
      "empty key": { key: "" },
      "bad namespace part": { namespace: [sentinel, ""] },
      "bad created": { created_at: sentinel },
      "numeric updated": { updated_at: 5 },
      "non-canonical timestamp": { updated_at: "2026-01-01" }
    };
    for (const [name, patch] of Object.entries(bad)) {
      const { client, store } = makeStore();
      client.seed({ ...good, ...patch });
      expectStoreError(await failure(() => store.search([])), "Workflow store search found a corrupt item.", "corrupt_item");
      if (patch.namespace === undefined && patch.key === undefined) {
        expectStoreError(await failure(() => store.get(["a"], "k")), "Workflow store get found a corrupt item.", "corrupt_item");
      }
      expect(name).toBeTruthy();
    }
    const listing = makeStore();
    listing.client.query = async (text) => ({ rows: text.startsWith("SELECT DISTINCT") ? [{ ns: [sentinel, 7] }] : [] });
    expectStoreError(await failure(() => listing.store.listNamespaces()), "Workflow store listNamespaces found a corrupt item.", "corrupt_item");
  });

  it("retries initialization after a failed DDL and skips DDL when createTable is false", async () => {
    const { client, store } = makeStore();
    client.failNext = "CREATE INDEX";
    expectStoreError(await failure(() => store.get(["a"], "k")), "Workflow store initialize failed.", "database_error");
    await store.put(["a"], "k", { n: 1 });
    expect((await store.get(["a"], "k"))!.value).toEqual({ n: 1 });
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE TABLE"))).toHaveLength(2);
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE INDEX"))).toHaveLength(3);
    await store.get(["a"], "k");
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE "))).toHaveLength(5);
    expect(client.calls.filter(({ text }) => text === seedSql(defaultTable))).toHaveLength(1);

    const manual = makeStore(new FakeQuery(), { createTable: false });
    await manual.store.put(["a"], "k", { n: 1 });
    await manual.store.search([]);
    expect(manual.client.calls.some(({ text }) => text.startsWith("CREATE "))).toBe(false);
    expect(manual.client.calls[0]!.text).toBe(seedSql(defaultTable));
  });

  it("serializes operations on a single client and uses connect when given", async () => {
    const single = makeStore();
    await Promise.all([
      ...Array.from({ length: 6 }, (_, index) => single.store.put(["a"], `k${index}`, { index })),
      single.store.search([]), single.store.listNamespaces(), single.store.delete(["a"], "k0"), single.store.sweep!()
    ]);
    expect(single.client.overlapped).toBe(false);
    expect(single.client.rows.size).toBe(5);

    const base = new FakeQuery();
    const pooled = new FakeQuery();
    let connects = 0;
    const store = create({ client: base, now: () => T0, connect: async () => { connects++; return pooled; } });
    await Promise.all([store.put(["a"], "k", { n: 1 }), store.get(["a"], "k"), store.search([]), store.delete(["a"], "k"), store.listNamespaces(), store.sweep!()]);
    expect(connects).toBe(6);
    expect(pooled.releases).toBe(6);
    expect(base.calls.every(({ text }) => setup(text))).toBe(true);
    expect(pooled.calls.some(({ text }) => setup(text))).toBe(false);
    pooled.failure = privateFailure();
    pooled.failNext = "DELETE";
    expectStoreError(await failure(() => store.delete(["a"], "k")), "Workflow store delete failed.", "database_error", "22P02");
    expect(pooled.releases).toBe(7);
  });

  it("works under bindWorkflowStore, including the full-depth namespace paging path", async () => {
    const { client, store } = makeStore();
    const tenant = { orgId: "org-a", workspaceId: "workspace-a" };
    const bound = bindWorkflowStore(store, tenant);
    const other = bindWorkflowStore(store, { orgId: "org-b", workspaceId: "workspace-a" });
    await bound.put(["notes", "a"], "k", { n: 1 });
    await other.put(["notes", "a"], "k", { n: 2 });
    await bound.put(["notes"], "j", { n: 3 }, { ttlSeconds: 30 });
    expect(dataCalls(client).at(-1)!.values[4]).toBe(T0 + 30_000);
    expect((await bound.get(["notes", "a"], "k"))!.value).toEqual({ n: 1 });
    expect((await other.get(["notes", "a"], "k"))!.value).toEqual({ n: 2 });
    expect((await bound.search(["notes"])).map((item) => [item.namespace, item.key])).toEqual([[["notes"], "j"], [["notes", "a"], "k"]]);
    expect(await bound.listNamespaces({ maxDepth: 1 })).toEqual([["notes"]]);
    expect(await bound.listNamespaces({ suffix: ["a"] })).toEqual([["notes", "a"]]);
    const partition = `omega-run-${createHash("sha256").update(JSON.stringify([tenant.orgId, tenant.workspaceId])).digest("hex")}`;
    // A suffix that starts with the hidden partition forces ordered full-depth backend pages of 1000.
    const before = client.calls.length;
    expect(await bound.listNamespaces({ suffix: [partition, "notes"] })).toEqual([]);
    const paged = client.calls.slice(before).filter(({ text }) => text.startsWith("SELECT DISTINCT"));
    expect(paged).toHaveLength(1);
    expect(paged[0]!.values).toEqual(expect.arrayContaining([1000, 0, [partition], [partition, "notes"]]));
    expect(paged[0]!.text).not.toMatch(/namespace\[1:\$\d+::int\] COLLATE/);
  });

  it("hides expired items from get, search and listNamespaces, as the in-memory store does", async () => {
    let now = 1_000_000;
    const { client, store } = makeStore(new FakeQuery(), { now: () => now });
    const memory = new InMemoryWorkflowStore({ now: () => now }) as Store;
    for (const target of [store, memory]) {
      await target.put(["a"], "short", { n: 1 }, { ttlSeconds: 10 });
      await target.put(["b"], "long", { n: 2 }, { ttlSeconds: 100 });
      await target.put(["c"], "kept", { n: 3 });
    }
    const same = async () => {
      expect(await store.get(["a"], "short")).toEqual(await memory.get(["a"], "short"));
      expect(view(await store.search([]))).toEqual(view(await memory.search([])));
      expect(await store.listNamespaces()).toEqual(await memory.listNamespaces());
    };
    now += 9_999;
    expect(await store.get(["a"], "short")).toBeDefined();
    await same();
    now += 1;
    expect(await store.get(["a"], "short")).toBeUndefined();
    expect((await store.search([])).map((item) => item.key)).toEqual(["kept", "long"]);
    expect(await store.listNamespaces()).toEqual([["b"], ["c"]]);
    await same();
    // Reading does not extend a ttl.
    now += 90_000;
    expect(await store.get(["b"], "long")).toBeUndefined();
    await same();
    expect(client.rows.size).toBe(3);
    for (const { text } of dataCalls(client).filter(({ text: sql }) => sql.startsWith("SELECT"))) {
      expect(text).toContain("(expires_at IS NULL OR expires_at > $");
    }
  });

  it("uses defaultTtlSeconds, lets a put override it and lets ttlSeconds null keep an item", async () => {
    let now = 0;
    const { client, store } = makeStore(new FakeQuery(), { now: () => now, defaultTtlSeconds: 5 });
    const memory = new InMemoryWorkflowStore({ now: () => now, defaultTtlSeconds: 5 }) as Store;
    for (const target of [store, memory]) {
      await target.put(["a"], "default", {});
      await target.put(["a"], "longer", {}, { ttlSeconds: 50 });
      await target.put(["a"], "forever", {}, { ttlSeconds: null });
    }
    expect(dataCalls(client).map(({ values }) => values[4])).toEqual([5_000, 50_000, null]);
    now = 6_000;
    expect((await store.search(["a"])).map((item) => item.key).sort()).toEqual(["forever", "longer"]);
    expect(view(await store.search(["a"]))).toEqual(view(await memory.search(["a"])));
    now = 60_000;
    expect((await store.search(["a"])).map((item) => item.key)).toEqual(["forever"]);
    expect(view(await store.search(["a"]))).toEqual(view(await memory.search(["a"])));
  });

  it("sweep deletes expired rows in one statement and returns the count", async () => {
    let now = 0;
    const { client, store } = makeStore(new FakeQuery(), { now: () => now });
    const memory = new InMemoryWorkflowStore({ now: () => now }) as Store;
    for (const target of [store, memory]) {
      await target.put(["a"], "one", {}, { ttlSeconds: 1 });
      await target.put(["a"], "two", {}, { ttlSeconds: 1 });
      await target.put(["a"], "keep", {}, { ttlSeconds: 100 });
      await target.put(["a"], "plain", {});
    }
    expect(await store.sweep!()).toBe(0);
    now = 2_000;
    expect(await store.sweep!()).toBe(2);
    expect(await memory.sweep!()).toBe(2);
    expect(await store.sweep!()).toBe(0);
    expect(client.rows.size).toBe(2);
    expect(view(await store.search(["a"]))).toEqual(view(await memory.search(["a"])));
    const sweeps = dataCalls(client).filter(({ text }) => text.startsWith("WITH swept"));
    expect(sweeps.map(({ text }) => text)).toEqual(Array.from({ length: 3 }, () => sweepSql(defaultTable)));
    expect(sweeps.map(({ values }) => values)).toEqual([[0], [2_000], [2_000]]);
  });

  it("rewriting an expired item starts a new createdAt, like the in-memory store", async () => {
    let now = 0;
    const { store } = makeStore(new FakeQuery(), { now: () => now });
    const memory = new InMemoryWorkflowStore({ now: () => now }) as Store;
    for (const target of [store, memory]) await target.put(["a"], "k", { n: 1 }, { ttlSeconds: 1 });
    now = 500;
    for (const target of [store, memory]) await target.put(["a"], "live", { n: 1 }, { ttlSeconds: 1 });
    for (const target of [store, memory]) await target.put(["a"], "live", { n: 2 });
    now = 5_000;
    for (const target of [store, memory]) await target.put(["a"], "k", { n: 2 });
    const written = await store.get(["a"], "k");
    expect(written).toEqual(await memory.get(["a"], "k"));
    expect(written!.createdAt).toBe(new Date(5_000).toISOString());
    const live = await store.get(["a"], "live");
    expect(live).toEqual(await memory.get(["a"], "live"));
    expect(live!.createdAt).toBe(new Date(500).toISOString());
  });

  it("binds a far expiry and a fractional clock as finite numbers", async () => {
    const { client, store } = makeStore(new FakeQuery(), { now: () => 1_000.5 });
    const memory = new InMemoryWorkflowStore({ now: () => 1_000.5 }) as Store;
    for (const target of [store, memory]) await target.put(["a"], "far", { n: 1 }, { ttlSeconds: 1e306 });
    const insert = dataCalls(client).find(({ text }) => text.startsWith("INSERT"))!;
    expect(insert.values[4]).toBe(Number.MAX_VALUE);
    expect(insert.values[5]).toBe(1_000.5);
    expect(await store.get(["a"], "far")).toEqual(await memory.get(["a"], "far"));
    expect(dataCalls(client).at(-1)!.values[2]).toBe(1_000.5);
  });

  it("starts its clock after the newest stored update, so writes after a reopen sort last", async () => {
    const client = new FakeQuery();
    const first = create({ client, now: () => 5_000 });
    await first.put(["a"], "old", {});
    const second = create({ client, now: () => 1_000 });
    await second.put(["a"], "new", {});
    expect((await second.search(["a"])).map((item) => item.key)).toEqual(["new", "old"]);
    expect((await second.get(["a"], "new"))!.updatedAt).toBe(new Date(5_001).toISOString());
    const corrupt = new FakeQuery();
    corrupt.seed({ namespace: ["a"], key: "x", value: {}, created_at: "not a time", updated_at: "not a time" });
    await create({ client: corrupt, now: () => 1_000 }).put(["b"], "k", {});
    expect(corrupt.rows.get(JSON.stringify([["b"], "k"]))!.updated_at).toBe(new Date(1_000).toISOString());
  });

  it("checks its options like the SQLite store before any query", async () => {
    const client = new FakeQuery();
    const optionCases: [string, Partial<Options>][] = [
      ["zero default ttl", { defaultTtlSeconds: 0 }],
      ["infinite default ttl", { defaultTtlSeconds: Infinity }],
      ["text default ttl", { defaultTtlSeconds: "5" as unknown as number }],
      ["clock not a function", { now: 5 as unknown as () => number }]
    ];
    for (const [name, options] of optionCases) {
      expectSameError(thrown(() => create({ client, ...options })), thrown(() => new InMemoryWorkflowStore(options)), name);
    }
    for (const [name, options] of [
      ["no client", {}],
      ["client without query", { client: {} }],
      ["null client", { client: null }],
      ["connect not a function", { client, connect: 5 }],
      ["createTable not a boolean", { client, createTable: "no" }]
    ] as [string, Record<string, unknown>][]) {
      expect(thrown(() => create(options as unknown as Options)), name).toBeInstanceOf(TypeError);
    }
    expect(thrown(() => create(null as unknown as Options))).toBeInstanceOf(TypeError);
    // A client whose query method sits on its class prototype, as a pg Pool's does.
    const classClient = new (class { async query(text: string, values?: unknown[]) { return client.query(text, values); } })();
    await create({ client: classClient, now: () => T0 }).put(["a"], "k", {});
    expect(client.calls).toHaveLength(5);
  });
});
