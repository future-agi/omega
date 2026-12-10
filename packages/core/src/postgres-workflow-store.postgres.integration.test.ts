// The PostgreSQL workflow store against a REAL PostgreSQL server, through the `psql` bridge the
// harness-os integration tests use. The unit tests answer from an in-test map; this file proves the
// SQL itself: the DDL, parameter binding, jsonb equality, expiry, sweep, ordering, collation and the
// restart case.
//
// Runs only when OMEGA_TEST_POSTGRES_URL names a server; OMEGA_TEST_PSQL overrides the `psql` binary.
// Each run uses its own schema and drops it afterwards.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runPsqlStatement } from "./harness-os/runtime/psql-bridge.js";
import type { PostgresQueryable } from "./postgres-workflow-run-store.js";
import { InMemoryWorkflowStore, type WorkflowStore, type WorkflowStoreItem } from "./workflow-store.js";

// As in the unit tests, a runtime import by variable path keeps this file collectible before the module exists.
const modulePath = "./postgres-workflow-store.js";
const loaded = await import(modulePath).catch(() => ({})) as {
  PostgresWorkflowStore?: new (options: Record<string, unknown>) => WorkflowStore & { sweep(): Promise<number> };
  PostgresWorkflowStoreError?: new (...args: never[]) => Error & { code: string };
};

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_ws_it_${process.pid}_${Date.now().toString(36)}`;

function psql(statement: string): string {
  return runPsqlStatement({ command: PSQL, connectionString: CONNECTION, statement });
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const elements = value.map((item) => `"${String(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    return `'{${elements.join(",").replace(/'/g, "''")}}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Renders each $n as a literal and returns result rows as JSON, one statement per psql call. A
 * statement with a data-modifying WITH (the sweep) cannot sit in a subquery, so its final SELECT
 * becomes one more WITH member.
 */
function psqlClient(): PostgresQueryable {
  return {
    async query(text, values = []) {
      const sql = text.replace(/\$(\d+)/g, (_match, index: string) => literal(values[Number(index) - 1]));
      if (/^WITH\s/i.test(sql)) {
        const split = sql.lastIndexOf(") SELECT ");
        const out = psql(`${sql.slice(0, split + 1)}, q AS (${sql.slice(split + 2)}) SELECT coalesce(json_agg(q), '[]'::json) FROM q`);
        return { rows: JSON.parse(out.trim()) as Record<string, unknown>[] };
      }
      if (!/^SELECT\s/i.test(sql)) {
        psql(sql);
        return { rows: [] };
      }
      const out = psql(`SELECT coalesce(json_agg(q), '[]'::json) FROM (${sql}) q`);
      return { rows: JSON.parse(out.trim()) as Record<string, unknown>[] };
    }
  };
}

function open(table = "workflow_store", options: { schema?: string; now?: () => number; defaultTtlSeconds?: number } = {}) {
  const { schema = SCHEMA, ...rest } = options;
  if (loaded.PostgresWorkflowStore === undefined) throw new Error("PostgresWorkflowStore is not implemented");
  return new loaded.PostgresWorkflowStore({ client: psqlClient(), schema, table, ...rest });
}

const view = (items: WorkflowStoreItem[]) => items.map((item) => [item.namespace, item.key, item.value]);

describe.skipIf(CONNECTION.length === 0)("PostgresWorkflowStore against a real server", () => {
  beforeAll(() => {
    psql(`CREATE SCHEMA IF NOT EXISTS "${SCHEMA}"`);
  });
  afterAll(() => {
    psql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  });

  it("matches the in-memory store for put, get, search and listNamespaces", async () => {
    const store = open();
    const memory = new InMemoryWorkflowStore();
    for (const target of [store, memory]) {
      await target.put(["a", "b"], "k1", { x: 1, tags: [1, 2], gone: null });
      await target.put(["a", "b"], "k2", { x: 2, text: "it's \"quoted\" \\ ünï \u{1F600}" });
      await target.put(["a"], "k3", { x: 1, nested: { p: 1, q: 2 } });
      await target.put(["c", "d", "e"], "k4", { x: 1 });
      await target.put(["a", "b"], "k1", { x: 3, gone: null });
      await target.put([], "root", { q: 1 });
    }
    const searches: [string[], { limit?: number; offset?: number }][] = [
      [[], {}], [["a"], {}], [["a", "b"], {}], [[], { limit: 2, offset: 1 }]
    ];
    for (const [prefix, options] of searches) expect(view(await store.search(prefix, options))).toEqual(view(await memory.search(prefix, options)));
    for (const filter of [{ x: 1 }, { gone: null }, { tags: [1, 2] }, { nested: { q: 2, p: 1 } }, { nested: { p: 1 } }, { x: 1, gone: null }]) {
      expect(view(await store.search([], { filter })), JSON.stringify(filter)).toEqual(view(await memory.search([], { filter })));
    }
    const first = await store.get(["a", "b"], "k1");
    expect(first?.value).toEqual({ x: 3, gone: null });
    expect(first!.createdAt < first!.updatedAt).toBe(true);
    expect((await store.get(["a", "b"], "k2"))!.value).toEqual({ x: 2, text: "it's \"quoted\" \\ ünï \u{1F600}" });
    for (const options of [{}, { prefix: ["a"] }, { suffix: ["b"] }, { suffix: ["d", "e"] }, { maxDepth: 0 }, { maxDepth: 1 }, { maxDepth: 2, limit: 1, offset: 1 }, { prefix: ["a"], suffix: ["b"], maxDepth: 5 }]) {
      expect(await store.listNamespaces(options), JSON.stringify(options)).toEqual(await memory.listNamespaces(options));
    }
    await store.delete(["a", "b"], "k2");
    await store.delete(["a", "b"], "missing");
    expect(await store.get(["a", "b"], "k2")).toBeUndefined();
    expect((await store.get(["a", "b"], "k1"))!.value).toEqual({ x: 3, gone: null });
  });

  it("expires, rewrites and sweeps items like the in-memory store", async () => {
    let now = 1_000_000;
    const store = open("ttl_store", { now: () => now, defaultTtlSeconds: 50 });
    const memory = new InMemoryWorkflowStore({ now: () => now, defaultTtlSeconds: 50 });
    for (const target of [store, memory]) {
      await target.put(["a"], "short", { n: 1 }, { ttlSeconds: 10 });
      await target.put(["a"], "default", { n: 2 });
      await target.put(["b"], "forever", { n: 3 }, { ttlSeconds: null });
      await target.put(["b"], "far", { n: 4 }, { ttlSeconds: 1e306 });
    }
    now += 10_000;
    expect(await store.get(["a"], "short")).toBeUndefined();
    expect(view(await store.search([]))).toEqual(view(await memory.search([])));
    expect(await store.listNamespaces()).toEqual(await memory.listNamespaces());
    for (const target of [store, memory]) await target.put(["a"], "short", { n: 5 });
    expect(await store.get(["a"], "short")).toEqual(await memory.get(["a"], "short"));
    now += 50_000;
    expect(await store.sweep()).toBe(await memory.sweep());
    expect(await store.sweep()).toBe(0);
    expect(view(await store.search([]))).toEqual(view(await memory.search([])));
    expect(psql(`SELECT count(*) FROM "${SCHEMA}"."ttl_store"`).trim()).toBe("2");
  });

  it("orders namespaces by code point under the C collation", async () => {
    const store = open("collation_store");
    await store.put(["\u{10000}"], "k", {});
    await store.put(["￿"], "k", {});
    await store.put(["b"], "k", {});
    await store.put(["B"], "k", {});
    // Code point order puts U+10000 after U+FFFF; the in-memory store compares UTF-16 units and does not.
    expect(await store.listNamespaces()).toEqual([["B"], ["b"], ["￿"], ["\u{10000}"]]);
  });

  it("rejects NUL before the server and wraps server errors without row content", async () => {
    const store = open("error_store");
    await expect(store.put(["a"], "k", { text: "a\0b" })).rejects.toThrow(/NUL/);
    const broken = open("error_store", { schema: `${SCHEMA}_missing` });
    const error = await broken.get(["a"], "k").then(() => undefined, (failure: unknown) => failure);
    expect(loaded.PostgresWorkflowStoreError).toBeDefined();
    expect(error).toBeInstanceOf(loaded.PostgresWorkflowStoreError!);
    expect((error as Error & { code: string }).code).toBe("database_error");
  });

  it("survives a new store instance on the same table", async () => {
    const first = open("restart_store");
    await first.put(["memories", "user-1"], "likes", { text: "tea" });
    await first.put(["memories", "user-2"], "likes", { text: "coffee" });
    const written = await first.get(["memories", "user-1"], "likes");
    const second = open("restart_store");
    expect(await second.get(["memories", "user-1"], "likes")).toEqual(written);
    expect((await second.search(["memories"])).map((item) => item.key)).toEqual(["likes", "likes"]);
    expect(await second.listNamespaces({ prefix: ["memories"] })).toEqual([["memories", "user-1"], ["memories", "user-2"]]);
    await second.put(["memories", "user-1"], "likes", { text: "milk" });
    const updated = await open("restart_store").get(["memories", "user-1"], "likes");
    expect(updated?.value).toEqual({ text: "milk" });
    expect(updated?.createdAt).toBe(written?.createdAt);
  });

  it("orders updates made after a reopen after the ones made before it", async () => {
    await open("reopen_store", { now: () => 5_000 }).put(["a"], "old", {});
    const second = open("reopen_store", { now: () => 1_000 });
    await second.put(["a"], "new", {});
    expect((await second.search(["a"])).map((item) => item.key)).toEqual(["new", "old"]);
  });
});
