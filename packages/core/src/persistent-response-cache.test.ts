import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { withModelResponseCache, type ModelResponseCache } from "./model-response-cache.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

interface Redis { command(args: readonly string[]): Promise<unknown> }
interface Db { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] } }
interface SemanticStore {
  search(partition: string, vector: readonly number[], options: { readonly k: number; readonly minScore: number }):
    Promise<{ id: string; score: number; response: ModelResponse }[]>;
  add(partition: string, entry: { id: string; vector: number[]; response: ModelResponse }): Promise<void>;
}
interface Module {
  RedisModelResponseCache: new (options: Record<string, unknown>) => ModelResponseCache;
  SqliteModelResponseCache: new (options: Record<string, unknown>) => ModelResponseCache;
  RedisSemanticCacheStore: new (options: Record<string, unknown>) => SemanticStore;
  SqliteSemanticCacheStore: new (options: Record<string, unknown>) => SemanticStore;
  PersistentResponseCacheError: new (...args: never[]) => Error & { code: string; operation: string };
}

// Keep the tests-only commit collectable: each named test asserts the missing feature.
async function load(): Promise<Module> {
  const modulePath = "./persistent-response-cache.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  for (const name of ["RedisModelResponseCache", "SqliteModelResponseCache", "RedisSemanticCacheStore",
    "SqliteSemanticCacheStore", "PersistentResponseCacheError"]) {
    expect(loaded && typeof loaded === "object" && Object.hasOwn(loaded, name), `${name} must be implemented`).toBe(true);
  }
  return loaded as Module;
}

/** Minimal Redis stand-in: GET, SET EX, LRANGE and the list-capping EVAL, with an injectable clock. */
class FakeRedis implements Redis {
  readonly calls: string[][] = [];
  readonly values = new Map<string, { value: string | string[]; expiresAt: number }>();
  failing = false;
  now = 1_000_000;
  private live(key: string) {
    const entry = this.values.get(key);
    if (entry !== undefined && entry.expiresAt <= this.now) { this.values.delete(key); return undefined; }
    return entry;
  }
  async command(args: readonly string[]): Promise<unknown> {
    this.calls.push([...args]);
    if (this.failing) throw new Error("driver failure PAYLOAD-SENTINEL");
    const [op, key = "", ...rest] = args;
    switch (op) {
      case "GET": { const entry = this.live(key); return typeof entry?.value === "string" ? entry.value : null; }
      case "SET": {
        const ttl = rest[1] === "EX" ? Number(rest[2]) : 1e9;
        this.values.set(key, { value: rest[0]!, expiresAt: this.now + ttl * 1000 });
        return "OK";
      }
      case "LRANGE": {
        const list = this.live(key)?.value;
        if (!Array.isArray(list)) return [];
        const to = Number(rest[1]);
        return list.slice(Number(rest[0]), to < 0 ? undefined : to + 1);
      }
      case "EVAL": {
        // EVAL script 1 listKey entryJson maxEntries ttlSeconds: LPUSH, LTRIM 0 max-1, EXPIRE.
        const [, , , listKey, entry, max, ttl] = args as string[];
        const list = [...((this.live(listKey!)?.value as string[] | undefined) ?? [])];
        list.unshift(entry!);
        this.values.set(listKey!, { value: list.slice(0, Number(max)), expiresAt: this.now + Number(ttl) * 1000 });
        return list.length;
      }
      default: throw new Error(`unexpected ${String(op)}`);
    }
  }
}

const databases: DatabaseSync[] = [];
function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return db;
}
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const reply = (text: string): ModelResponse => ({ content: text, usage: { inputTokens: 3, outputTokens: 4 } });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function countingProvider(): { provider: ModelProvider; calls: () => number } {
  let calls = 0;
  const provider: ModelProvider = {
    id: "stand-in",
    async generate(request: ModelRequest) {
      calls += 1;
      return reply(`answer ${String(calls)} to ${JSON.stringify(request.messages)}`);
    }
  };
  return { provider, calls: () => calls };
}
const request: ModelRequest = { messages: [{ role: "user", content: "hello" }] };

async function failure(pending: Promise<unknown>, code: string, operation: string, sentinels: string[] = []) {
  const error = await pending.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf((await load()).PersistentResponseCacheError);
  const typed = error as Error & { code: string; operation: string; cause?: unknown };
  expect(typed.code).toBe(code);
  expect(typed.operation).toBe(operation);
  expect(typed.cause).toBeUndefined();
  for (const sentinel of sentinels) expect(typed.message).not.toContain(sentinel);
  expect(typed.message).not.toMatch(/SELECT|INSERT|PAYLOAD/);
}

describe("persistent model response caches", () => {
  it("redis cache returns a stored response from a new store on the same client", async () => {
    const { RedisModelResponseCache } = await load();
    const client = new FakeRedis();
    await new RedisModelResponseCache({ client }).set("k1", reply("kept"));
    const hit = await new RedisModelResponseCache({ client }).get("k1");
    expect(hit).toEqual(reply("kept"));
    expect(await new RedisModelResponseCache({ client }).get("other")).toBeUndefined();
    const set = client.calls.find((call) => call[0] === "SET")!;
    expect(set.slice(3)).toEqual(["EX", "604800"]);
  });

  it("sqlite cache returns a stored response from a new store on the same database", async () => {
    const { SqliteModelResponseCache } = await load();
    const db = database();
    await new SqliteModelResponseCache({ database: db }).set("k1", reply("kept"));
    const second = new SqliteModelResponseCache({ database: db });
    const hit = await second.get("k1");
    expect(hit).toEqual(reply("kept"));
    expect(await second.get("other")).toBeUndefined();
    expect(await second.get("k1")).not.toBe(hit);
  });

  it("withModelResponseCache over a sqlite cache calls the model once for a repeated request", async () => {
    const { SqliteModelResponseCache } = await load();
    const db = database();
    const { provider, calls } = countingProvider();
    const first = withModelResponseCache(provider, new SqliteModelResponseCache({ database: db }));
    const a = await first.generate(request);
    const second = withModelResponseCache(provider, new SqliteModelResponseCache({ database: db }));
    const b = await second.generate(request);
    expect(calls()).toBe(1);
    expect(b).toEqual(a);
  });

  it("entries expire after ttlSeconds on redis and sqlite", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache } = await load();
    const client = new FakeRedis();
    const redis = new RedisModelResponseCache({ client, ttlSeconds: 10 });
    await redis.set("k", reply("r"));
    client.now += 9_000;
    expect(await redis.get("k")).toEqual(reply("r"));
    client.now += 2_000;
    expect(await redis.get("k")).toBeUndefined();

    let clock = 5_000;
    const sqlite = new SqliteModelResponseCache({ database: database(), ttlSeconds: 10, now: () => clock });
    await sqlite.set("k", reply("s"));
    clock += 9_000;
    expect(await sqlite.get("k")).toEqual(reply("s"));
    clock += 2_000;
    expect(await sqlite.get("k")).toBeUndefined();
  });

  it("namespaces and prefixes keep two caches on one backend apart", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache } = await load();
    const client = new FakeRedis();
    await new RedisModelResponseCache({ client, namespace: "tenant-a" }).set("k", reply("a"));
    expect(await new RedisModelResponseCache({ client, namespace: "tenant-b" }).get("k")).toBeUndefined();
    expect(await new RedisModelResponseCache({ client, namespace: "tenant-a", prefix: "other" }).get("k")).toBeUndefined();
    expect(await new RedisModelResponseCache({ client, namespace: "tenant-a" }).get("k")).toEqual(reply("a"));
    const db = database();
    await new SqliteModelResponseCache({ database: db, namespace: "tenant-a" }).set("k", reply("a"));
    expect(await new SqliteModelResponseCache({ database: db, namespace: "tenant-b" }).get("k")).toBeUndefined();
    expect(await new SqliteModelResponseCache({ database: db, namespace: "tenant-a" }).get("k")).toEqual(reply("a"));
  });

  it("sqlite cache evicts the oldest entries beyond maxEntries", async () => {
    const { SqliteModelResponseCache } = await load();
    const db = database();
    const cache = new SqliteModelResponseCache({ database: db, maxEntries: 2 });
    const other = new SqliteModelResponseCache({ database: db, maxEntries: 2, namespace: "other" });
    await other.set("keep", reply("other"));
    await cache.set("a", reply("a"));
    await cache.set("b", reply("b"));
    await cache.set("a", reply("a2"));
    await cache.set("c", reply("c"));
    expect(await cache.get("b")).toBeUndefined();
    expect(await cache.get("a")).toEqual(reply("a2"));
    expect(await cache.get("c")).toEqual(reply("c"));
    expect(await other.get("keep")).toEqual(reply("other"));
  });

  it("a response that is over maxResponseBytes or not plain JSON is skipped, not stored", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache } = await load();
    const client = new FakeRedis();
    const redis = new RedisModelResponseCache({ client, maxResponseBytes: 1024 });
    await redis.set("big", reply("x".repeat(2000)));
    class Odd { value = 1; }
    await redis.set("odd", { content: "ok", metadata: { nested: new Odd() as never } });
    await redis.set("fn", { content: "ok", metadata: { f: (() => 1) as never } });
    await redis.set("nan", { content: "ok", usage: { inputTokens: Number.NaN, outputTokens: 1 } });
    expect(client.calls.filter((call) => call[0] === "SET")).toEqual([]);
    const db = database();
    const sqlite = new SqliteModelResponseCache({ database: db, maxResponseBytes: 1024 });
    await sqlite.set("big", reply("x".repeat(2000)));
    await sqlite.set("odd", { content: "ok", metadata: { nested: new Odd() as never } });
    expect(await sqlite.get("big")).toBeUndefined();
    expect(await sqlite.get("odd")).toBeUndefined();
    // A non-plain raw field is dropped; the rest of the response is stored.
    await sqlite.set("raw", { content: "ok", raw: new Odd() });
    expect(await sqlite.get("raw")).toEqual({ content: "ok" });
    await sqlite.set("plain", { content: "ok", raw: { a: [1, "b", null, true] } });
    expect(await sqlite.get("plain")).toEqual({ content: "ok", raw: { a: [1, "b", null, true] } });
  });

  it("a corrupt stored value is a miss and the next set replaces it", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache } = await load();
    const client = new FakeRedis();
    const redis = new RedisModelResponseCache({ client });
    await redis.set("k", reply("good"));
    const [name] = [...client.values.keys()];
    for (const bad of ["not json", "[1]", "{\"content\":5}", "null"]) {
      client.values.set(name!, { value: bad, expiresAt: Infinity });
      expect(await redis.get("k")).toBeUndefined();
    }
    await redis.set("k", reply("fresh"));
    expect(await redis.get("k")).toEqual(reply("fresh"));
    const strict = new RedisModelResponseCache({ client, failOpen: false });
    client.values.set(name!, { value: "not json", expiresAt: Infinity });
    await failure(strict.get("k"), "corrupt_entry", "get");

    const db = database();
    const sqlite = new SqliteModelResponseCache({ database: db, table: "cache_a" });
    await sqlite.set("k", reply("good"));
    db.exec("UPDATE cache_a SET response = 'not json'");
    expect(await sqlite.get("k")).toBeUndefined();
    await sqlite.set("k", reply("fresh"));
    expect(await sqlite.get("k")).toEqual(reply("fresh"));
    db.exec("UPDATE cache_a SET response = '{\"content\":5}'");
    await failure(new SqliteModelResponseCache({ database: db, table: "cache_a", failOpen: false }).get("k"), "corrupt_entry", "get");
  });

  it("a stored entry whose fields only Object.prototype supplies is a miss", async () => {
    const { RedisModelResponseCache, RedisSemanticCacheStore } = await load();
    const client = new FakeRedis();
    const cache = new RedisModelResponseCache({ client });
    await cache.set("k", reply("good"));
    const [name] = [...client.values.keys()];
    client.values.set(name!, { value: "{}", expiresAt: Infinity });
    const store = new RedisSemanticCacheStore({ client });
    await store.add("p", { id: "real", vector: [1, 0], response: reply("real") });
    const listKey = [...client.values.keys()].find((key) => key.includes(":semantic-response:"))!;
    client.values.set(listKey, { value: ["{\"vector\":[1,0],\"response\":{}}"], expiresAt: Infinity });
    const polluted = ["content", "id"];
    let hit: unknown, found: unknown;
    try {
      for (const key of polluted) Object.defineProperty(Object.prototype, key, { value: "polluted", configurable: true, writable: true });
      hit = await cache.get("k");
      found = await store.search("p", [1, 0], { k: 5, minScore: -1 });
    } finally {
      for (const key of polluted) delete (Object.prototype as Record<string, unknown>)[key];
    }
    expect(hit).toBeUndefined();
    expect(found).toEqual([]);
  });

  it("an expired read does not delete a fresh entry written after its select", async () => {
    const { SqliteModelResponseCache } = await load();
    const db = database();
    let clock = 5_000;
    let rewrite = false;
    const now = () => {
      if (rewrite) {
        rewrite = false;
        db.prepare("UPDATE cache_r SET response = ?, expires_at = ?").run(JSON.stringify(reply("fresh")), clock + 10_000);
      }
      return clock;
    };
    const cache = new SqliteModelResponseCache({ database: db, table: "cache_r", ttlSeconds: 10, now });
    await cache.set("k", reply("old"));
    clock += 11_000;
    rewrite = true;
    expect(await cache.get("k")).toBeUndefined();
    expect(await cache.get("k")).toEqual(reply("fresh"));
  });

  it("a driver failure is a miss by default and throws store_failed with no payload when failOpen is false", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache, RedisSemanticCacheStore } = await load();
    const client = new FakeRedis();
    client.failing = true;
    const open = new RedisModelResponseCache({ client });
    expect(await open.get("k")).toBeUndefined();
    await open.set("k", reply("r"));
    const closed = new RedisModelResponseCache({ client, failOpen: false });
    await failure(closed.get("secret-key"), "store_failed", "get", ["secret-key", "PAYLOAD"]);
    await failure(closed.set("secret-key", reply("secret-reply")), "store_failed", "set", ["secret-key", "secret-reply"]);
    await failure(new RedisSemanticCacheStore({ client, failOpen: false }).search("p", [1, 0], { k: 1, minScore: 0 }),
      "store_failed", "search");

    const broken: Db = {
      exec() { throw new Error("SQL failure PAYLOAD-SENTINEL"); },
      prepare() { throw new Error("SQL failure PAYLOAD-SENTINEL"); }
    };
    expect(await new SqliteModelResponseCache({ database: broken }).get("k")).toBeUndefined();
    await new SqliteModelResponseCache({ database: broken }).set("k", reply("r"));
    await failure(new SqliteModelResponseCache({ database: broken, failOpen: false }).get("secret-key"),
      "store_failed", "get", ["secret-key"]);
    await failure(new SqliteModelResponseCache({ database: broken, failOpen: false }).set("k", reply("r")),
      "store_failed", "set");
    // Invalid input is never swallowed by failOpen.
    await failure(open.get(""), "invalid_input", "get");
  });

  it("an invalid prefix, namespace or table name is refused before any command", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache, RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const client = new FakeRedis();
    const db = database();
    const statements: string[] = [];
    const spy: Db = { exec: (sql) => { statements.push(sql); db.exec(sql); }, prepare: (sql) => { statements.push(sql); return db.prepare(sql); } };
    for (const bad of ["", "a b", "x".repeat(65), "a;b", "é", 5, null]) {
      expect(() => new RedisModelResponseCache({ client, prefix: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
      expect(() => new RedisModelResponseCache({ client, namespace: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
      expect(() => new RedisSemanticCacheStore({ client, namespace: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
      expect(() => new SqliteModelResponseCache({ database: spy, namespace: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
    }
    for (const bad of ["", "1abc", "a-b", "a b", "t\"; DROP TABLE x;--", "x".repeat(64), 5]) {
      expect(() => new SqliteModelResponseCache({ database: spy, table: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
      expect(() => new SqliteSemanticCacheStore({ database: spy, table: bad })).toThrow(expect.objectContaining({ code: "invalid_option" }));
    }
    for (const [key, value] of [["ttlSeconds", 0], ["ttlSeconds", 31_536_001], ["ttlSeconds", 1.5], ["maxEntries", 0],
      ["maxEntries", 10_000_001], ["maxResponseBytes", 1023], ["maxResponseBytes", 16_777_217]] as const) {
      expect(() => new SqliteModelResponseCache({ database: spy, [key]: value }).constructor).toThrow(
        expect.objectContaining({ code: "invalid_option" }));
    }
    for (const value of [0, 10_001, 1.5]) {
      expect(() => new RedisSemanticCacheStore({ client, maxEntriesPerPartition: value })).toThrow(
        expect.objectContaining({ code: "invalid_option" }));
      expect(() => new SqliteSemanticCacheStore({ database: spy, maxEntriesPerPartition: value })).toThrow(
        expect.objectContaining({ code: "invalid_option" }));
    }
    expect(client.calls).toEqual([]);
    expect(statements).toEqual([]);
  });

  it("a non-boolean failOpen or createTable throws a TypeError naming only the class and option", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache, RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const client = new FakeRedis();
    const typeError = (build: () => unknown, message: string) => {
      let caught: unknown;
      try { build(); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe(message);
    };
    for (const bad of ["true", "PAYLOAD-SENTINEL", 1, 0, null, {}]) {
      typeError(() => new RedisModelResponseCache({ client, failOpen: bad }), "RedisModelResponseCache: failOpen must be true or false.");
      typeError(() => new RedisSemanticCacheStore({ client, failOpen: bad }), "RedisSemanticCacheStore: failOpen must be true or false.");
      typeError(() => new SqliteModelResponseCache({ database: database(), failOpen: bad }), "SqliteModelResponseCache: failOpen must be true or false.");
      typeError(() => new SqliteModelResponseCache({ database: database(), createTable: bad }), "SqliteModelResponseCache: createTable must be true or false.");
      typeError(() => new SqliteSemanticCacheStore({ database: database(), failOpen: bad }), "SqliteSemanticCacheStore: failOpen must be true or false.");
      typeError(() => new SqliteSemanticCacheStore({ database: database(), createTable: bad }), "SqliteSemanticCacheStore: createTable must be true or false.");
    }
    expect(client.calls).toEqual([]);
    for (const value of [true, false, undefined]) {
      expect(() => new RedisModelResponseCache({ client, failOpen: value })).not.toThrow();
      expect(() => new RedisSemanticCacheStore({ client, failOpen: value })).not.toThrow();
      expect(() => new SqliteSemanticCacheStore({ database: database(), createTable: value, failOpen: value })).not.toThrow();
    }
    // createTable false: the table must already exist; a missing table is a miss under failOpen.
    const cache = new SqliteModelResponseCache({ database: database(), createTable: false });
    expect(await cache.get("k")).toBeUndefined();
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache } = await load();
    const client = new FakeRedis();
    const base = { namespace: "inherited", prefix: "inherited", ttlSeconds: 1, failOpen: false, table: "bad name" };
    const options = Object.create(base) as Record<string, unknown>;
    options.client = client;
    const cache = new RedisModelResponseCache(options);
    await cache.set("k", reply("r"));
    const set = client.calls.find((call) => call[0] === "SET")!;
    expect(set[1]!.startsWith("omega:model-response:")).toBe(true);
    expect(set[1]).toBe(`omega:model-response:${digest("default\u0000k")}`);
    expect(set.slice(3)).toEqual(["EX", "604800"]);
    const sqliteOptions = Object.create(base) as Record<string, unknown>;
    sqliteOptions.database = database();
    const sqlite = new SqliteModelResponseCache(sqliteOptions);
    await sqlite.set("k", reply("r"));
    expect(await sqlite.get("k")).toEqual(reply("r"));
  });

  it("semantic stores return the nearest entries in a partition best first above minScore", async () => {
    const { RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const stores: SemanticStore[] = [
      new RedisSemanticCacheStore({ client: new FakeRedis() }),
      new SqliteSemanticCacheStore({ database: database() })
    ];
    for (const store of stores) {
      await store.add("p", { id: "far", vector: [0, 1], response: reply("far") });
      await store.add("p", { id: "near", vector: [1, 0.1], response: reply("near") });
      await store.add("p", { id: "tie-1", vector: [1, 0], response: reply("t1") });
      await store.add("p", { id: "tie-2", vector: [2, 0], response: reply("t2") });
      const found = await store.search("p", [1, 0], { k: 3, minScore: 0.5 });
      expect(found.map((entry) => entry.id)).toEqual(["tie-1", "tie-2", "near"]);
      expect(found[0]!.score).toBeCloseTo(1);
      expect(found[0]!.response).toEqual(reply("t1"));
      expect(found[2]!.score).toBeCloseTo(1 / Math.sqrt(1.01));
      expect((await store.search("p", [1, 0], { k: 1, minScore: 0.5 })).map((entry) => entry.id)).toEqual(["tie-1"]);
      expect(await store.search("p", [1, 0], { k: 5, minScore: 0.999999 })).toHaveLength(2);
      expect((await store.search("p", [0, 1], { k: 5, minScore: 0.9 })).map((entry) => entry.id)).toEqual(["far"]);
    }
  });

  it("semantic stores never return an entry from another partition or of another vector length", async () => {
    const { RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const stores: SemanticStore[] = [
      new RedisSemanticCacheStore({ client: new FakeRedis() }),
      new SqliteSemanticCacheStore({ database: database() })
    ];
    for (const store of stores) {
      await store.add("p1", { id: "a", vector: [1, 0], response: reply("a") });
      await store.add("p2", { id: "b", vector: [1, 0], response: reply("b") });
      await store.add("p1", { id: "c", vector: [1, 0, 0], response: reply("c") });
      expect((await store.search("p1", [1, 0], { k: 5, minScore: -1 })).map((entry) => entry.id)).toEqual(["a"]);
      expect((await store.search("p2", [1, 0], { k: 5, minScore: -1 })).map((entry) => entry.id)).toEqual(["b"]);
      expect(await store.search("p3", [1, 0], { k: 5, minScore: -1 })).toEqual([]);
      expect(await store.search("p1", [1], { k: 5, minScore: -1 })).toEqual([]);
    }
  });

  it("semantic stores keep at most maxEntriesPerPartition entries", async () => {
    const { RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const stores: SemanticStore[] = [
      new RedisSemanticCacheStore({ client: new FakeRedis(), maxEntriesPerPartition: 2 }),
      new SqliteSemanticCacheStore({ database: database(), maxEntriesPerPartition: 2 })
    ];
    for (const store of stores) {
      for (const id of ["one", "two", "three"]) await store.add("p", { id, vector: [1, 0], response: reply(id) });
      await store.add("other", { id: "solo", vector: [1, 0], response: reply("solo") });
      expect((await store.search("p", [1, 0], { k: 10, minScore: 0 })).map((entry) => entry.id)).toEqual(["two", "three"]);
      expect(await store.search("other", [1, 0], { k: 10, minScore: 0 })).toHaveLength(1);
    }
  });

  it("keys and partitions reach the backend only as sha256 digests", async () => {
    const { RedisModelResponseCache, SqliteModelResponseCache, RedisSemanticCacheStore, SqliteSemanticCacheStore } = await load();
    const client = new FakeRedis();
    const secretKey = "plain-key-value", secretPartition = "plain-partition-value", secretNamespace = "plain-namespace";
    await new RedisModelResponseCache({ client, namespace: secretNamespace }).set(secretKey, reply("r"));
    const semantic = new RedisSemanticCacheStore({ client, namespace: secretNamespace });
    await semantic.add(secretPartition, { id: "entry-id", vector: [1, 0], response: reply("r") });
    await semantic.search(secretPartition, [1, 0], { k: 1, minScore: 0 });
    const redisText = JSON.stringify(client.calls.map((call) => call.filter((arg, index) => !(call[0] === "EVAL" && index < 2) &&
      !(call[0] === "SET" && index === 2))));
    for (const secret of [secretKey, secretPartition, secretNamespace]) expect(redisText).not.toContain(secret);
    expect(client.calls.find((call) => call[0] === "SET")![1]).toBe(`omega:model-response:${digest(`${secretNamespace}\u0000${secretKey}`)}`);
    const listKey = `omega:semantic-response:${digest(`${secretNamespace}\u0000${secretPartition}`)}`;
    expect(client.calls.find((call) => call[0] === "EVAL")![3]).toBe(listKey);
    expect(client.calls.find((call) => call[0] === "LRANGE")![1]).toBe(listKey);

    const db = database();
    const seen: unknown[] = [];
    const spy: Db = {
      exec: (sql) => { seen.push(sql); db.exec(sql); },
      prepare: (sql) => {
        seen.push(sql);
        const statement = db.prepare(sql);
        return { run: (...p) => { seen.push(p); return statement.run(...p); }, all: (...p) => { seen.push(p); return statement.all(...p); } };
      }
    };
    await new SqliteModelResponseCache({ database: spy, namespace: secretNamespace }).set(secretKey, reply("r"));
    await new SqliteModelResponseCache({ database: spy, namespace: secretNamespace }).get(secretKey);
    const sqliteSemantic = new SqliteSemanticCacheStore({ database: spy, namespace: secretNamespace });
    await sqliteSemantic.add(secretPartition, { id: "entry-id", vector: [1, 0], response: reply("r") });
    await sqliteSemantic.search(secretPartition, [1, 0], { k: 1, minScore: 0 });
    const sqliteText = JSON.stringify(seen);
    for (const secret of [secretKey, secretPartition, secretNamespace]) expect(sqliteText).not.toContain(secret);
    expect(sqliteText).toContain(digest(secretKey));
  });
});
