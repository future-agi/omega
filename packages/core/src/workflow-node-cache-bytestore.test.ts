import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryByteStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteByteStore,
  ToolRegistry,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  type ByteStore,
  type JsonObject,
  type JsonValue
} from "./index.js";

// Structural types keep the file runnable on the base, which has no persistent node cache yet.
type Cache = {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue, ttlMs?: number): Promise<void>;
};
type Options = { readonly namespace?: string };
type FromByteStore = (store: ByteStore, options?: Options) => Cache;
type FromSqlite = (database: DatabaseSync, options?: Options & { readonly table?: string }) => Cache;

function fromByteStore(): FromByteStore {
  const factory = (core as Record<string, unknown>).workflowNodeCacheFromByteStore;
  expect(factory, "workflowNodeCacheFromByteStore must be exported").toBeTypeOf("function");
  return factory as FromByteStore;
}
function fromSqlite(): FromSqlite {
  const factory = (core as Record<string, unknown>).sqliteWorkflowNodeCache;
  expect(factory, "sqliteWorkflowNodeCache must be exported").toBeTypeOf("function");
  return factory as FromSqlite;
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length > 0) cleanup.pop()!();
});
function sqliteDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  return db;
}
async function listed(store: ByteStore, prefix?: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const key of store.yieldKeys(prefix)) keys.push(key);
  return keys.sort();
}

describe("workflowNodeCacheFromByteStore", () => {
  it("round-trips JSON through a byte store and returns undefined for a missing key", async () => {
    const cache = fromByteStore()(new InMemoryByteStore());
    expect(await cache.get('["wf","node","k"]')).toBeUndefined();
    const value: JsonValue = { text: "héllo", n: [1, 2.5, null, true], nested: { a: "b" } };
    await cache.set('["wf","node","k"]', value);
    expect(await cache.get('["wf","node","k"]')).toEqual(value);
    for (const scalar of ["text", 0, false, null] as JsonValue[]) {
      await cache.set("scalar", scalar);
      expect(await cache.get("scalar")).toEqual(scalar);
    }
  });

  it("returns an isolated copy on every read", async () => {
    const cache = fromByteStore()(new InMemoryByteStore());
    const stored = { list: [1, 2] };
    await cache.set("k", stored);
    stored.list.push(3);
    const first = (await cache.get("k")) as { list: number[] };
    first.list.push(4);
    expect(await cache.get("k")).toEqual({ list: [1, 2] });
  });

  it("expires an entry after ttlMs, removes it, and keeps an entry without a ttl", async () => {
    const store = new InMemoryByteStore();
    const cache = fromByteStore()(store);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    await cache.set("short", "a", 50);
    await cache.set("forever", "b");
    await cache.set("zero", "c", 0);
    expect(await cache.get("short")).toBe("a");
    expect(await cache.get("zero")).toBeUndefined();
    now.mockReturnValue(1_000_049);
    expect(await cache.get("short")).toBe("a");
    now.mockReturnValue(1_000_050);
    expect(await cache.get("short")).toBeUndefined();
    now.mockReturnValue(9_000_000_000);
    expect(await cache.get("forever")).toBe("b");
    expect(await listed(store)).toHaveLength(1); // the expired entries were deleted on read
  });

  it("still reports a miss for an expired entry when the store forbids deletes", async () => {
    const cache = fromByteStore()(new InMemoryByteStore({ deletes: false }));
    const now = vi.spyOn(Date, "now").mockReturnValue(10);
    await cache.set("k", "v", 5);
    now.mockReturnValue(100);
    expect(await cache.get("k")).toBeUndefined();
  });

  it("overwrites an entry, and a later set without ttl clears the old expiry", async () => {
    const cache = fromByteStore()(new InMemoryByteStore());
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    await cache.set("k", "old", 10);
    await cache.set("k", "new");
    now.mockReturnValue(1_000);
    expect(await cache.get("k")).toBe("new");
  });

  it("accepts keys longer than the store's key limit and keeps different long keys apart", async () => {
    const cache = fromByteStore()(new InMemoryByteStore());
    const base = JSON.stringify(["workflow", "node", "x".repeat(2_000)]);
    const other = JSON.stringify(["workflow", "node", "x".repeat(1_999) + "y"]);
    await cache.set(base, "one");
    await cache.set(other, "two");
    expect(await cache.get(base)).toBe("one");
    expect(await cache.get(other)).toBe("two");
  });

  it("separates namespaces and keeps its entries under its own prefix", async () => {
    const store = new InMemoryByteStore();
    await store.mset([["unrelated", new Uint8Array([1])]]);
    const a = fromByteStore()(store, { namespace: "tenant-a" });
    const b = fromByteStore()(store, { namespace: "tenant-b" });
    await a.set("k", "from a");
    expect(await b.get("k")).toBeUndefined();
    await b.set("k", "from b");
    expect(await a.get("k")).toBe("from a");
    expect(await listed(store, "tenant-a:")).toHaveLength(1);
    expect(await listed(store, "tenant-b:")).toHaveLength(1);
    expect(await listed(store)).toHaveLength(3);
  });

  it("refuses a bad namespace, a non-string key and a value that is not JSON", async () => {
    const make = fromByteStore();
    for (const namespace of ["", "a\0b", "x".repeat(201), 5 as unknown as string]) {
      expect(() => make(new InMemoryByteStore(), { namespace }), String(namespace)).toThrow();
    }
    expect(() => make(new InMemoryByteStore(), { surprise: true } as Options)).toThrow();
    expect(() => make({} as ByteStore)).toThrow(TypeError);
    const cache = make(new InMemoryByteStore());
    await expect(cache.get(5 as unknown as string)).rejects.toThrow(TypeError);
    await expect(cache.set("k", undefined as unknown as JsonValue)).rejects.toThrow(TypeError);
    await expect(cache.set("k", 1n as unknown as JsonValue)).rejects.toThrow();
  });

  it("treats a corrupt or foreign stored value as a miss and replaces it on the next set", async () => {
    const store = new InMemoryByteStore();
    const cache = fromByteStore()(store, { namespace: "n" });
    await cache.set("k", "v");
    const [stored] = await listed(store, "n:");
    await store.mset([[stored!, new Uint8Array([0xff, 0x00, 0x7b])]]);
    expect(await cache.get("k")).toBeUndefined();
    await cache.set("k", "fresh");
    expect(await cache.get("k")).toBe("fresh");
  });

  it("does not serve an entry that was copied under another key's store key", async () => {
    const store = new InMemoryByteStore();
    const cache = fromByteStore()(store, { namespace: "n" });
    await cache.set("a", "value of a");
    const [storeKeyA] = await listed(store, "n:");
    await cache.set("b", "value of b");
    const [storeKeyB] = (await listed(store, "n:")).filter((key) => key !== storeKeyA);
    const [bytesA] = await store.mget([storeKeyA!]);
    await store.mset([[storeKeyB!, bytesA!]]);
    expect(await cache.get("a")).toBe("value of a");
    expect(await cache.get("b")).toBeUndefined();
  });
});

describe("sqliteWorkflowNodeCache", () => {
  it("keeps entries across a new cache on the same connection", async () => {
    const database = sqliteDb();
    const before = fromSqlite()(database);
    await before.set("k", { answer: 42 });
    expect(await fromSqlite()(database).get("k")).toEqual({ answer: 42 });
  });

  it("shares entries between two caches on one database, like two replicas", async () => {
    const database = sqliteDb();
    const one = fromSqlite()(database);
    const two = fromSqlite()(database);
    await one.set("shared", "from one");
    expect(await two.get("shared")).toBe("from one");
    await two.set("shared", "from two");
    expect(await one.get("shared")).toBe("from two");
  });

  it("stores in its own default table, honors a table option, and expires entries", async () => {
    const database = sqliteDb();
    const cache = fromSqlite()(database);
    await cache.set("k", "v");
    const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    expect(tables).toContain("omega_node_cache");
    const custom = fromSqlite()(database, { table: "my_cache" });
    await custom.set("k", "other", 5);
    expect(await cache.get("k")).toBe("v");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    expect(await custom.get("k")).toBeUndefined();
    expect(now).toHaveBeenCalled();
  });

  it("is the adapter over a SqliteByteStore", async () => {
    const database = sqliteDb();
    await fromSqlite()(database, { namespace: "ns" }).set("k", "v");
    expect(await fromByteStore()(new SqliteByteStore(database, { table: "omega_node_cache" }), { namespace: "ns" }).get("k")).toBe("v");
  });

  it("rejects an unsafe table name", () => {
    const make = fromSqlite();
    expect(() => make(sqliteDb(), { table: 'x"; DROP TABLE y; --' })).toThrow();
  });
});

describe("workflow runs with a persistent node cache", () => {
  function counted() {
    let executions = 0;
    const execute = vi.fn((input: JsonObject): JsonValue => ({ input, sequence: ++executions }));
    const tool = defineTool({ name: "count", description: "Count node executions.", inputSchema: { type: "object", additionalProperties: true }, execute });
    return {
      execute,
      tools: new ToolRegistry().register(tool),
      workflow: defineWorkflow({
        id: "persistent-cache-workflow", name: "Persistent cache workflow",
        steps: [inputStep(), toolStep("work", tool, { cache: {} } as never), outputStep("output")]
      }).workflow
    };
  }
  function runner(tools: ToolRegistry, nodeCache: Cache) {
    return new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }),
      nodeCache
    } as never);
  }

  it("executes a cached node once across two runners that share a SQLite database", async () => {
    const database = sqliteDb();
    const { workflow, tools, execute } = counted();
    const first = await runner(tools, fromSqlite()(database)).run(workflow, { input: { a: 1 } });
    const second = await runner(tools, fromSqlite()(database)).run(workflow, { input: { a: 1 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(second.status).toBe("succeeded");
    expect(JSON.stringify(second.output)).toBe(JSON.stringify(first.output));
    await runner(tools, fromSqlite()(database)).run(workflow, { input: { a: 2 } });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe("review follow-ups", () => {
  it("rejects a ttl that is not a number of at least 0, and treats Infinity as no expiry", async () => {
    const store = new InMemoryByteStore();
    const cache = fromByteStore()(store);
    for (const ttl of [Number.NaN, -1, "5" as unknown as number]) await expect(cache.set("k", "v", ttl), String(ttl)).rejects.toThrow(RangeError);
    expect(await listed(store)).toHaveLength(0);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    await cache.set("k", "v", Infinity);
    now.mockReturnValue(9e15);
    expect(await cache.get("k")).toBe("v");
  });

  it("treats every malformed envelope as a miss and removes it", async () => {
    const store = new InMemoryByteStore();
    const cache = fromByteStore()(store, { namespace: "n" });
    await cache.set("k", "v");
    const [stored] = await listed(store, "n:");
    const bad = ['{"v":2,"k":"k","e":null,"d":1}', '{"v":1,"k":5,"e":null,"d":1}', '{"v":1,"k":"k","e":null}', '{"v":1,"k":"k","e":"abc","d":1}', "null", "[]"];
    for (const text of bad) {
      await store.mset([[stored!, new Uint8Array(Buffer.from(text))]]);
      expect(await cache.get("k"), text).toBeUndefined();
      expect(await listed(store, "n:"), text).toHaveLength(0);
    }
  });

  it("keeps answering a miss when the cleanup of an expired entry fails", async () => {
    const inner = new InMemoryByteStore();
    const failing: ByteStore = {
      mget: (keys) => inner.mget(keys), mset: (entries) => inner.mset(entries), yieldKeys: (prefix) => inner.yieldKeys(prefix),
      mdelete: async () => { throw new Error("database is locked"); }
    };
    const cache = fromByteStore()(failing);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    await cache.set("k", "v", 1);
    now.mockReturnValue(10);
    expect(await cache.get("k")).toBeUndefined();
  });

  it("reads a failing store as a miss, and a workflow run with that cache still runs the node and succeeds", async () => {
    const inner = new InMemoryByteStore();
    const failing: ByteStore = {
      mget: async () => { throw new Error("database is locked"); },
      mset: (entries) => inner.mset(entries), yieldKeys: (prefix) => inner.yieldKeys(prefix), mdelete: (keys) => inner.mdelete(keys)
    };
    expect(await fromByteStore()(failing).get("k")).toBeUndefined();
    const { workflow, tools, execute } = (() => {
      let executions = 0;
      const execute = vi.fn((input: JsonObject): JsonValue => ({ input, sequence: ++executions }));
      const tool = defineTool({ name: "count", description: "Count node executions.", inputSchema: { type: "object", additionalProperties: true }, execute });
      return {
        execute, tools: new ToolRegistry().register(tool),
        workflow: defineWorkflow({ id: "failing-read-workflow", name: "Failing read", steps: [inputStep(), toolStep("work", tool, { cache: {} } as never), outputStep("output")] }).workflow
      };
    })();
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }),
      nodeCache: fromByteStore()(failing)
    } as never).run(workflow, { input: { a: 1 } });
    expect(run.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("reads a stored value that is not a BLOB as a miss", async () => {
    const database = sqliteDb();
    const cache = fromSqlite()(database);
    await cache.set("k", "v");
    database.exec("UPDATE omega_node_cache SET value = 'text'");
    expect(await cache.get("k")).toBeUndefined();
  });

  it("rejects a namespace with a lone surrogate at construction", () => {
    const make = fromByteStore();
    expect(() => make(new InMemoryByteStore(), { namespace: "a\ud800" })).toThrow(TypeError);
    expect(() => fromSqlite()(sqliteDb(), { namespace: "a\ud800" })).toThrow(TypeError);
  });

  it("sqliteWorkflowNodeCache rejects an unknown option", () => {
    const make = fromSqlite();
    expect(() => make(sqliteDb(), { surprise: true } as never)).toThrow(TypeError);
  });

  it("keeps entries in a database file for a second connection opened later", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-node-cache-"));
    try {
      const file = path.join(dir, "cache.db");
      const first = new DatabaseSync(file);
      await fromSqlite()(first, { namespace: "n" }).set("k", { kept: true });
      first.close();
      const second = new DatabaseSync(file);
      try {
        expect(await fromSqlite()(second, { namespace: "n" }).get("k")).toEqual({ kept: true });
      } finally { second.close(); }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("default namespace", () => {
    const wfKey = (workflow: string, node = "n", input = "i") => JSON.stringify([workflow, node, input]);
    const prefixOf = (stored: string) => stored.slice(0, stored.lastIndexOf(":") + 1);

    it("holds each workflow's entries under its own default namespace", async () => {
      const store = new InMemoryByteStore();
      const cache = fromByteStore()(store);
      await cache.set(wfKey("orders"), "orders output");
      await cache.set(wfKey("billing"), "billing output");
      await cache.set(wfKey("orders", "other-node"), "orders again");
      const prefixes = new Set((await listed(store)).map(prefixOf));
      expect(prefixes.size).toBe(2);
      for (const prefix of prefixes) expect(prefix.startsWith("node-cache")).toBe(true);
      expect(await cache.get(wfKey("orders"))).toBe("orders output");
      expect(await cache.get(wfKey("billing"))).toBe("billing output");
    });

    it("does not let one workflow's default namespace read another's entry", async () => {
      const store = new InMemoryByteStore();
      const cache = fromByteStore()(store);
      await cache.set(wfKey("orders"), "orders output");
      await cache.set(wfKey("billing"), "billing output");
      const stored = await listed(store);
      const bodies = await Promise.all(stored.map(async (key) => Buffer.from((await store.mget([key]))[0]!).toString("utf8")));
      const ordersStored = stored[bodies.findIndex((body) => body.includes("orders output"))]!;
      const billingStored = stored[bodies.findIndex((body) => body.includes("billing output"))]!;
      expect(prefixOf(ordersStored)).not.toBe(prefixOf(billingStored));
      // Plant the orders bytes at the exact store key the billing lookup reads: the entry's own key check refuses them.
      const ordersBytes = (await store.mget([ordersStored]))[0]!;
      await store.mset([[billingStored, ordersBytes]]);
      expect(await cache.get(wfKey("billing"))).toBeUndefined();
      expect(await cache.get(wfKey("orders"))).toBe("orders output");
    });

    it("keeps an explicit namespace as given, whatever the workflow", async () => {
      const store = new InMemoryByteStore();
      const cache = fromByteStore()(store, { namespace: "rates" });
      await cache.set(wfKey("orders"), 1);
      await cache.set(wfKey("billing"), 2);
      expect(await listed(store, "rates:")).toHaveLength(2);
      expect(await listed(store)).toHaveLength(2);
    });

    it("isolates default namespaces in SQLite too", async () => {
      const db = sqliteDb();
      const cache = fromSqlite()(db);
      await cache.set(wfKey("orders"), "a");
      const rows = db.prepare("SELECT key FROM omega_node_cache").all() as Array<{ key: string }>;
      await cache.set(wfKey("billing"), "b");
      const after = db.prepare("SELECT key FROM omega_node_cache").all() as Array<{ key: string }>;
      expect(rows).toHaveLength(1);
      expect(new Set(after.map((row) => prefixOf(row.key))).size).toBe(2);
    });

    it("still stores a key that is not a workflow key", async () => {
      const cache = fromByteStore()(new InMemoryByteStore());
      await cache.set("plain", "v");
      expect(await cache.get("plain")).toBe("v");
    });
  });
});
