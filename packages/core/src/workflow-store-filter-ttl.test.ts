import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";

// Local structural types keep the file collectible at a base that has no operators or refresh option.
type Item = { namespace: string[]; key: string; value: core.JsonObject; createdAt: string; updatedAt: string };
type Search = { filter?: core.JsonObject; limit?: number; offset?: number; refreshTtl?: boolean };
interface Store {
  put(namespace: readonly string[], key: string, value: core.JsonObject, options?: { ttlSeconds?: number | null }): Promise<void>;
  get(namespace: readonly string[], key: string, options?: { refreshTtl?: boolean }): Promise<Item | undefined>;
  delete(namespace: readonly string[], key: string): Promise<void>;
  search(prefix: readonly string[], options?: Search): Promise<Item[]>;
  listNamespaces(options?: { prefix?: readonly string[] }): Promise<string[][]>;
  sweep?(): Promise<number>;
  close?(): void;
}
interface Options { path?: string; defaultTtlSeconds?: number; refreshTtlOnRead?: boolean; now?: () => number }
const { InMemoryWorkflowStore, SqliteWorkflowStore, PostgresWorkflowStore, bindWorkflowStore } = core as unknown as {
  InMemoryWorkflowStore: new (options?: Options) => Store;
  SqliteWorkflowStore: new (options: Options & { path: string }) => Store;
  PostgresWorkflowStore: new (options: Options & { client: Queryable; table?: string }) => Store;
  bindWorkflowStore: (store: Store, scope: { orgId: string; workspaceId: string }) => Store;
};

const dir = mkdtempSync(join(tmpdir(), "omega-store-filter-ttl-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const makers: [string, (options?: Options) => Store][] = [
  ["InMemoryWorkflowStore", (options) => new InMemoryWorkflowStore(options)],
  ["SqliteWorkflowStore", (options) => new SqliteWorkflowStore({ path: join(dir, `store-${files++}.db`), ...options })]
];

const NS = ["memories", "alice"];
const keysOf = (items: Item[]) => items.map((item) => item.key).sort();

async function seed(store: Store): Promise<void> {
  await store.put(NS, "low", { score: 1, label: "apple", tags: ["a"] });
  await store.put(NS, "mid", { score: 4.99, label: "banana" });
  await store.put(NS, "high", { score: 5, label: "cherry" });
  await store.put(NS, "text", { score: "5", label: "date" });
  await store.put(NS, "bare", { label: "elder" });
}

describe.each(makers)("%s comparison filter operators", (_name, make) => {
  it.each([
    [{ score: { $gt: 4.99 } }, ["high"]],
    [{ score: { $gte: 4.99 } }, ["high", "mid"]],
    [{ score: { $lt: 4.99 } }, ["low"]],
    [{ score: { $lte: 4.99 } }, ["low", "mid"]],
    [{ score: { $eq: 5 } }, ["high"]],
    [{ score: { $gt: 1, $lt: 5 } }, ["mid"]],
    [{ label: { $gt: "banana" } }, ["bare", "high", "text"]]
  ] as [core.JsonObject, string[]][])("matches the filter at index %#", async (filter, expected) => {
    const store = make();
    await seed(store);
    expect(keysOf(await store.search(NS, { filter, limit: 100 }))).toEqual([...expected].sort());
    store.close?.();
  });

  it("compares only like types: a number operand skips string and absent fields", async () => {
    const store = make();
    await seed(store);
    const found = keysOf(await store.search(NS, { filter: { score: { $gte: 0 } }, limit: 100 }));
    expect(found).toEqual(["high", "low", "mid"]);
    store.close?.();
  });

  it("$ne matches different values and an absent field, and $eq keeps structural equality", async () => {
    const store = make();
    await seed(store);
    expect(keysOf(await store.search(NS, { filter: { score: { $ne: 5 } }, limit: 100 }))).toEqual(["bare", "low", "mid", "text"]);
    expect(keysOf(await store.search(NS, { filter: { tags: { $eq: ["a"] } }, limit: 100 }))).toEqual(["low"]);
    store.close?.();
  });

  it("combines operator fields with exact fields and keeps paging", async () => {
    const store = make();
    await seed(store);
    expect(keysOf(await store.search(NS, { filter: { score: { $gt: 1 }, label: "cherry" }, limit: 100 }))).toEqual(["high"]);
    expect((await store.search(NS, { filter: { score: { $gte: 0 } }, limit: 1, offset: 1 })).length).toBe(1);
    store.close?.();
  });

  it("rejects an unknown operator, a mixed object and a non-comparable operand before reading", async () => {
    const store = make();
    await seed(store);
    await expect(store.search(NS, { filter: { score: { $regex: "x" } } })).rejects.toThrow(TypeError);
    await expect(store.search(NS, { filter: { score: { $gt: 1, other: 2 } } })).rejects.toThrow(TypeError);
    await expect(store.search(NS, { filter: { score: { $gt: null } } })).rejects.toThrow(TypeError);
    await expect(store.search(NS, { filter: { score: { $gt: [1] } } })).rejects.toThrow(TypeError);
    store.close?.();
  });

  it("keeps an object without operator keys as exact structural equality", async () => {
    const store = make();
    await store.put(NS, "obj", { meta: { a: 1 } });
    expect(keysOf(await store.search(NS, { filter: { meta: { a: 1 } } }))).toEqual(["obj"]);
    expect(keysOf(await store.search(NS, { filter: { meta: {} } }))).toEqual([]);
    store.close?.();
  });

  it("applies operators through a bound store", async () => {
    const store = make();
    const bound = bindWorkflowStore(store, { orgId: "org", workspaceId: "ws" });
    await bound.put(NS, "a", { score: 3 });
    await bound.put(NS, "b", { score: 9 });
    expect(keysOf(await bound.search(NS, { filter: { score: { $gt: 5 } } }))).toEqual(["b"]);
    store.close?.();
  });
});

describe.each(makers)("%s refresh TTL on read", (_name, make) => {
  function clocked(options: Options = {}): { store: Store; advance: (seconds: number) => void } {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const store = make({ now: () => now, ...options });
    return { store, advance: (seconds) => { now += seconds * 1000; } };
  }

  it("get with refreshTtl restarts the item's own lifetime", async () => {
    const { store, advance } = clocked();
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    advance(8);
    expect((await store.get(NS, "k", { refreshTtl: true }))?.value).toEqual({ v: 1 });
    advance(8);
    expect((await store.get(NS, "k"))?.value).toEqual({ v: 1 });
    advance(11);
    expect(await store.get(NS, "k")).toBeUndefined();
    store.close?.();
  });

  it("a read without refreshTtl does not extend the item", async () => {
    const { store, advance } = clocked();
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    advance(8);
    await store.get(NS, "k");
    await store.get(NS, "k", { refreshTtl: false });
    advance(3);
    expect(await store.get(NS, "k")).toBeUndefined();
    store.close?.();
  });

  it("search with refreshTtl refreshes only the returned page", async () => {
    const { store, advance } = clocked();
    await store.put(NS, "old", { n: 1 }, { ttlSeconds: 10 });
    await store.put(NS, "new", { n: 2 }, { ttlSeconds: 10 });
    advance(8);
    expect(keysOf(await store.search(NS, { limit: 1, refreshTtl: true }))).toEqual(["new"]);
    advance(4);
    expect(await store.get(NS, "old")).toBeUndefined();
    expect((await store.get(NS, "new"))?.value).toEqual({ n: 2 });
    store.close?.();
  });

  it("refreshTtlOnRead refreshes by default and a call can turn it off", async () => {
    const { store, advance } = clocked({ refreshTtlOnRead: true });
    await store.put(NS, "a", { n: 1 }, { ttlSeconds: 10 });
    await store.put(NS, "b", { n: 2 }, { ttlSeconds: 10 });
    advance(8);
    await store.get(NS, "a");
    await store.get(NS, "b", { refreshTtl: false });
    advance(4);
    expect((await store.get(NS, "a", { refreshTtl: false }))?.key).toBe("a");
    expect(await store.get(NS, "b")).toBeUndefined();
    store.close?.();
  });

  it("uses the store default lifetime, keeps updatedAt and ignores items with no expiry", async () => {
    const { store, advance } = clocked({ defaultTtlSeconds: 10 });
    await store.put(NS, "d", { n: 1 });
    await store.put(NS, "forever", { n: 2 }, { ttlSeconds: null });
    const before = await store.get(NS, "d");
    advance(9);
    const read = await store.get(NS, "d", { refreshTtl: true });
    expect(read?.updatedAt).toBe(before?.updatedAt);
    expect((await store.get(NS, "forever", { refreshTtl: true }))?.value).toEqual({ n: 2 });
    advance(9);
    expect((await store.get(NS, "d"))?.value).toEqual({ n: 1 });
    advance(100);
    expect(await store.sweep?.()).toBe(1);
    expect((await store.get(NS, "forever"))?.value).toEqual({ n: 2 });
    store.close?.();
  });

  it("a write after a refresh starts the new lifetime and an expired item is not revived", async () => {
    const { store, advance } = clocked();
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    advance(11);
    expect(await store.get(NS, "k", { refreshTtl: true })).toBeUndefined();
    expect(await store.get(NS, "k")).toBeUndefined();
    await store.put(NS, "k", { v: 2 }, { ttlSeconds: 5 });
    advance(4);
    await store.get(NS, "k", { refreshTtl: true });
    advance(4);
    expect((await store.get(NS, "k"))?.value).toEqual({ v: 2 });
    advance(2);
    expect(await store.get(NS, "k")).toBeUndefined();
    store.close?.();
  });

  it("rejects a non-boolean refreshTtl and refreshTtlOnRead", async () => {
    const { store } = clocked();
    await expect(store.get(NS, "k", { refreshTtl: "yes" as unknown as boolean })).rejects.toThrow(TypeError);
    await expect(store.search(NS, { refreshTtl: 1 as unknown as boolean })).rejects.toThrow(TypeError);
    expect(() => make({ refreshTtlOnRead: "yes" as unknown as boolean })).toThrow(TypeError);
    store.close?.();
  });

  it("a bound store forwards refreshTtl", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const inner = make({ now: () => now });
    const bound = bindWorkflowStore(inner, { orgId: "org", workspaceId: "ws" });
    await bound.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    now += 8000;
    expect((await bound.get(NS, "k", { refreshTtl: true }))?.value).toEqual({ v: 1 });
    now += 8000;
    expect((await bound.search(NS, { refreshTtl: true })).length).toBe(1);
    now += 8000;
    expect((await bound.get(NS, "k"))?.value).toEqual({ v: 1 });
    inner.close?.();
  });
});

describe.each(makers)("%s refresh details", (_name, make) => {
  function clocked(options: Options = {}): { store: Store; advance: (seconds: number) => void } {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const store = make({ now: () => now, ...options });
    return { store, advance: (seconds) => { now += seconds * 1000; } };
  }

  it("search uses refreshTtlOnRead by default, and refreshTtl false turns it off", async () => {
    const { store, advance } = clocked({ refreshTtlOnRead: true });
    await store.put(NS, "a", { n: 1 }, { ttlSeconds: 10 });
    await store.put(NS, "b", { n: 2 }, { ttlSeconds: 10 });
    advance(8);
    await store.search(NS, { filter: { n: 1 } });
    await store.search(NS, { filter: { n: 2 }, refreshTtl: false });
    advance(4);
    expect(keysOf(await store.search(NS, { refreshTtl: false }))).toEqual(["a"]);
    store.close?.();
  });

  it("a rewrite of a live item with another lifetime replaces the lifetime a refresh uses", async () => {
    const { store, advance } = clocked();
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    advance(2);
    await store.put(NS, "k", { v: 2 }, { ttlSeconds: 100 });
    advance(50);
    await store.get(NS, "k", { refreshTtl: true });
    advance(60);
    expect((await store.get(NS, "k"))?.value).toEqual({ v: 2 });
    store.close?.();
  });

  it("a filtered, offset page refreshes only the items it returns", async () => {
    const { store, advance } = clocked();
    for (const key of ["a", "b", "c"]) await store.put(NS, key, { group: "g" }, { ttlSeconds: 10 });
    await store.put(NS, "other", { group: "h" }, { ttlSeconds: 10 });
    advance(8);
    expect(keysOf(await store.search(NS, { filter: { group: "g" }, offset: 1, limit: 1, refreshTtl: true }))).toEqual(["b"]);
    advance(4);
    expect(keysOf(await store.search(NS, { refreshTtl: false }))).toEqual(["b"]);
    store.close?.();
  });

  it("a string operand does not match a number field", async () => {
    const store = make();
    await seed(store);
    expect(keysOf(await store.search(NS, { filter: { score: { $gt: "0" } }, limit: 100 }))).toEqual(["text"]);
    expect(keysOf(await store.search(NS, { filter: { score: { $gt: "6" } }, limit: 100 }))).toEqual([]);
    store.close?.();
  });
});

describe("SqliteWorkflowStore refresh across a reopen and an older file", () => {
  it("keeps the lifetime of an item written before the reopen", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const path = join(dir, "reopen.db");
    const first = new SqliteWorkflowStore({ path, now: () => now });
    await first.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    first.close?.();
    now += 8000;
    const second = new SqliteWorkflowStore({ path, now: () => now });
    await second.get(NS, "k", { refreshTtl: true });
    now += 8000;
    expect((await second.get(NS, "k"))?.value).toEqual({ v: 1 });
    second.close?.();
  });

  it("opens a file created before the lifetime column existed", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const path = join(dir, "legacy.db");
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE workflow_store_items (
      id TEXT PRIMARY KEY, namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at INTEGER)`);
    legacy.close();
    const store = new SqliteWorkflowStore({ path });
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    expect((await store.get(NS, "k", { refreshTtl: true }))?.value).toEqual({ v: 1 });
    store.close?.();
  });
});

// --- PostgresWorkflowStore: statements are checked against a recording client; no server is involved. ---
type Queryable = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
type Call = { text: string; values: unknown[] };
function recorder(rows: Record<string, unknown>[] = []): { client: Queryable; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    client: { async query(text, values = []) { calls.push({ text, values }); return { rows: text.startsWith("SELECT max(") ? [{ at: null }] : rows }; } }
  };
}
const row = { namespace: NS, key: "k", value: { score: 5 }, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };

describe("PostgresWorkflowStore operators and refresh", () => {
  it("translates each comparison operator to a typed, parameterised condition", async () => {
    const { client, calls } = recorder();
    const store = new PostgresWorkflowStore({ client });
    await store.search(NS, { filter: { score: { $gt: 4.5, $lt: 9 }, label: { $gte: "b" }, size: { $lte: "z" }, kind: { $ne: "x" }, tag: { $eq: "t" } } });
    const select = calls.find((call) => call.text.startsWith("SELECT namespace"))!;
    const number = (name: string, symbol: string, operand: string) =>
      `CASE WHEN jsonb_typeof(value -> ${name}::text) = 'number' THEN (value -> ${name}::text)::numeric ${symbol} ${operand}::numeric ELSE false END`;
    const text = (name: string, symbol: string, operand: string) =>
      `CASE WHEN jsonb_typeof(value -> ${name}::text) = 'string' THEN (value ->> ${name}::text) COLLATE "C" ${symbol} ${operand}::text COLLATE "C" ELSE false END`;
    expect(select.text).toBe(`SELECT namespace, key, value, created_at, updated_at FROM "public"."omega_workflow_store" WHERE (expires_at IS NULL OR expires_at > $1::double precision) AND cardinality(namespace) >= $2::int AND namespace[1:$2::int] = $3::text[] AND ${[
      number("$4", ">", "$5"), number("$4", "<", "$6"), text("$7", ">=", "$8"), text("$9", "<=", "$10"),
      "(value -> $11::text IS NULL OR value -> $11::text <> $12::jsonb)", "value -> $13::text = $14::jsonb"
    ].join(" AND ")} ORDER BY updated_at DESC, namespace COLLATE "C", key COLLATE "C" LIMIT $15 OFFSET $16`);
    expect(select.values.slice(3, 14)).toEqual(["score", "4.5", "9", "label", "b", "size", "z", "kind", '"x"', "tag", '"t"']);
  });

  it("leaves the statements of a store without operators or refresh unchanged", async () => {
    const { client, calls } = recorder([row]);
    const store = new PostgresWorkflowStore({ client });
    await store.put(NS, "k", { v: 1 });
    await store.get(NS, "k");
    await store.search(NS, { filter: { source: "chat" } });
    expect(calls.some((call) => call.text.includes("ttl_ms"))).toBe(false);
    expect(calls.find((call) => call.text.startsWith("SELECT namespace") && call.text.includes("LIMIT"))!.text).toBe(
      `SELECT namespace, key, value, created_at, updated_at FROM "public"."omega_workflow_store" WHERE (expires_at IS NULL OR expires_at > $1::double precision) AND cardinality(namespace) >= $2::int AND namespace[1:$2::int] = $3::text[] AND value -> $4::text = $5::jsonb ORDER BY updated_at DESC, namespace COLLATE "C", key COLLATE "C" LIMIT $6 OFFSET $7`);
  });

  it("records each item's lifetime and refreshes on read when refreshTtlOnRead is set", async () => {
    const { client, calls } = recorder([row]);
    const store = new PostgresWorkflowStore({ client, refreshTtlOnRead: true, now: () => 1_000 });
    await store.put(NS, "k", { v: 1 }, { ttlSeconds: 10 });
    expect(calls.some((call) => /ADD COLUMN IF NOT EXISTS ttl_ms/.test(call.text))).toBe(true);
    const put = calls.find((call) => call.text.startsWith("INSERT"))!;
    expect(put.text).toContain("ttl_ms");
    expect(put.values).toContain(10_000);
    calls.length = 0;
    await store.get(NS, "k");
    const update = calls.find((call) => call.text.startsWith("UPDATE"))!;
    expect(update.text).toBe(`UPDATE "public"."omega_workflow_store" SET expires_at = $3::double precision + ttl_ms WHERE namespace = $1::text[] AND key = $2 AND ttl_ms IS NOT NULL AND expires_at IS NOT NULL AND expires_at > $3::double precision`);
    expect(update.values).toEqual([NS, "k", 1_000]);
    expect(calls.findIndex((call) => call.text.startsWith("UPDATE"))).toBeLessThan(calls.findIndex((call) => call.text.startsWith("SELECT")));
    await store.get(NS, "k", { refreshTtl: false });
    expect(calls.filter((call) => call.text.startsWith("UPDATE")).length).toBe(1);
  });

  it("refreshes only the returned search page", async () => {
    const { client, calls } = recorder([row]);
    const store = new PostgresWorkflowStore({ client, refreshTtlOnRead: true, now: () => 1_000 });
    await store.search(NS, { limit: 1 });
    const update = calls.find((call) => call.text.startsWith("UPDATE"))!;
    expect(update.text).toBe(`UPDATE "public"."omega_workflow_store" SET expires_at = $1::double precision + ttl_ms WHERE ttl_ms IS NOT NULL AND expires_at IS NOT NULL AND expires_at > $1::double precision AND (namespace, key) IN (SELECT ARRAY(SELECT jsonb_array_elements_text(page -> 'namespace')), page ->> 'key' FROM jsonb_array_elements($2::jsonb) AS page)`);
    expect(update.values[0]).toBe(1_000);
    expect(JSON.parse(update.values.find((value) => typeof value === "string" && value.startsWith("[{")) as string))
      .toEqual([{ namespace: NS, key: "k" }]);
  });

  it("refuses refreshTtl on a store that does not record lifetimes", async () => {
    const { client } = recorder();
    const store = new PostgresWorkflowStore({ client });
    await expect(store.get(NS, "k", { refreshTtl: true })).rejects.toThrow(TypeError);
    await expect(store.search(NS, { refreshTtl: true })).rejects.toThrow(TypeError);
  });

  it("rejects an invalid operator before any query", async () => {
    const { client, calls } = recorder();
    const store = new PostgresWorkflowStore({ client });
    await expect(store.search(NS, { filter: { score: { $nope: 1 } } })).rejects.toThrow(TypeError);
    expect(calls.length).toBe(0);
  });
});

describe("refresh TTL through the semantic and encrypted store wrappers", () => {
  const { withSemanticIndex, encryptedWorkflowStore, workflowCheckpointKeyRing } = core as unknown as {
    withSemanticIndex: (store: Store, options: { embedder: unknown; fields: string[] }) => Store & { search(prefix: readonly string[], options?: Search & { query?: string }): Promise<Item[]> };
    encryptedWorkflowStore: (store: Store, options: { keys: unknown }) => Store;
    workflowCheckpointKeyRing: (options: { currentKeyId: string; keys: Record<string, Uint8Array> }) => unknown;
  };
  const embedder = { dimensions: 2, embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) };
  function semantic(options: Options = {}) {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const base = new InMemoryWorkflowStore({ now: () => now, ...options });
    return { store: withSemanticIndex(base, { embedder, fields: ["text"] }), advance: (seconds: number) => { now += seconds * 1000; } };
  }

  it("semantic get forwards refreshTtl", async () => {
    const { store, advance } = semantic();
    await store.put(NS, "k", { text: "a" }, { ttlSeconds: 10 });
    advance(8);
    expect((await store.get(NS, "k", { refreshTtl: true }))?.key).toBe("k");
    advance(8);
    expect((await store.get(NS, "k"))?.key).toBe("k");
  });

  it("semantic get with refreshTtl false reads without refreshing on a refreshTtlOnRead store", async () => {
    const { store, advance } = semantic({ refreshTtlOnRead: true });
    await store.put(NS, "k", { text: "a" }, { ttlSeconds: 10 });
    advance(8);
    await store.get(NS, "k", { refreshTtl: false });
    advance(3);
    expect(await store.get(NS, "k")).toBeUndefined();
  });

  it("a semantic query search with refreshTtl refreshes the returned page", async () => {
    const { store, advance } = semantic();
    await store.put(NS, "old", { text: "a" }, { ttlSeconds: 10 });
    await store.put(NS, "new", { text: "b" }, { ttlSeconds: 10 });
    advance(8);
    expect(await store.search(NS, { query: "q", limit: 1, refreshTtl: true })).toHaveLength(1);
    advance(4);
    expect(keysOf(await store.search(NS, { query: "q", refreshTtl: false }))).toHaveLength(1);
  });

  it("a semantic query search over a refreshTtlOnRead store refreshes only the returned page", async () => {
    const { store, advance } = semantic({ refreshTtlOnRead: true });
    await store.put(NS, "old", { text: "a" }, { ttlSeconds: 10 });
    await store.put(NS, "new", { text: "b" }, { ttlSeconds: 10 });
    advance(8);
    const page = await store.search(NS, { query: "q", limit: 1 });
    expect(page).toHaveLength(1);
    advance(4);
    const alive = keysOf(await store.search(NS, { query: "q", refreshTtl: false }));
    expect(alive).toEqual([page[0]!.key]);
  });

  it("a semantic query search with refreshTtl false does not refresh on a refreshTtlOnRead store", async () => {
    const { store, advance } = semantic({ refreshTtlOnRead: true });
    await store.put(NS, "a", { text: "a" }, { ttlSeconds: 10 });
    advance(8);
    await store.search(NS, { query: "q", refreshTtl: false });
    advance(3);
    expect(await store.search(NS, { query: "q", refreshTtl: false })).toHaveLength(0);
  });

  describe("encryptedWorkflowStore", () => {
    const keys = () => workflowCheckpointKeyRing({ currentKeyId: "k1", keys: { k1: new Uint8Array(32).fill(7) } });

    it("refuses refreshTtl on get and on search with a TypeError", async () => {
      const store = encryptedWorkflowStore(new InMemoryWorkflowStore(), { keys: keys() });
      await store.put(NS, "k", { a: 1 }, { ttlSeconds: 10 });
      await expect(store.get(NS, "k", { refreshTtl: true })).rejects.toThrow(TypeError);
      await expect(store.search(NS, { refreshTtl: true })).rejects.toThrow(TypeError);
    });

    it("does not let an inner refreshTtlOnRead store keep refreshing rows the sealed expiry hides", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-01-01T00:00:00.000Z"));
        const inner = new InMemoryWorkflowStore({ refreshTtlOnRead: true });
        const store = encryptedWorkflowStore(inner, { keys: keys() });
        await store.put(NS, "k", { a: 1 }, { ttlSeconds: 10 });
        vi.setSystemTime(Date.parse("2026-01-01T00:00:08.000Z"));
        expect((await store.get(NS, "k"))?.value).toEqual({ a: 1 });
        expect(await store.search(NS)).toHaveLength(1);
        vi.setSystemTime(Date.parse("2026-01-01T00:00:12.000Z"));
        expect(await store.get(NS, "k")).toBeUndefined();
        expect(await inner.get(NS, "k", { refreshTtl: false })).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("string operators compare in the order the interface states", () => {
  it("InMemory and SQLite compare strings by UTF-16 code unit", async () => {
    for (const [, make] of makers) {
      const store = make();
      await store.put(NS, "fullwidth", { f: "Ａ" });
      expect(keysOf(await store.search(NS, { filter: { f: { $lt: "\u{1F600}" } } }))).toEqual([]);
      store.close?.();
    }
  });
});
