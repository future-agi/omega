import { mkdtemp, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { withEmbeddingCache } from "./cached-embedder.js";
import {
  InMemoryByteStore, KeyValueStoreError, LocalFileStore, RedisByteStore, SqliteByteStore, KV_MAX_LISTED_KEYS,
  createEncoderBackedStore, docStoreFromByteStore, embeddingCacheStoreFromByteStore, type ByteStore
} from "./kv-stores.js";
import { createMultiVectorRetriever } from "./multi-vector-retriever.js";
import { createParentDocumentRetriever } from "./parent-document-retriever.js";
import type { RedisCommandClient } from "./redis-stores.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (value: Uint8Array | undefined): string | undefined => (value === undefined ? undefined : new TextDecoder().decode(value));

/** In-test Redis: strings only, enough of MGET/MSET/SET EX/EVAL (the ttl batch)/DEL/SCAN/MULTI/EXEC/DISCARD. */
class FakeRedis implements RedisCommandClient {
  readonly data = new Map<string, string>();
  readonly expiries = new Map<string, number>();
  readonly log: string[][] = [];
  private queue: string[][] | undefined;
  scanPageSize = 2;
  scanForever = false;
  failOn: string | undefined;

  async command(args: readonly string[]): Promise<unknown> {
    this.log.push([...args]);
    const [name, ...rest] = args;
    if (this.failOn === name) throw new Error("boom: secret-backend-detail");
    if (this.queue !== undefined && name !== "EXEC" && name !== "DISCARD" && name !== "MULTI") {
      this.queue.push([...args]);
      return "QUEUED";
    }
    switch (name) {
      case "MULTI": this.queue = []; return "OK";
      case "DISCARD": this.queue = undefined; return "OK";
      case "EXEC": {
        const queued = this.queue ?? [];
        this.queue = undefined;
        const mark = this.log.length;
        for (const command of queued) await this.command(command);
        this.log.length = mark; // the queued commands were already logged when they were sent
        return queued.map(() => "OK");
      }
      case "EVAL": { // the ttl batch: keys, then the ttl, then one value per key
        const count = Number(rest[1]);
        rest.slice(2, 2 + count).forEach((key, i) => {
          this.data.set(key, rest[3 + count + i]!);
          this.expiries.set(key, Number(rest[2 + count]));
        });
        return count;
      }
      case "MGET": return rest.map((key) => this.data.get(key) ?? null);
      case "MSET": for (let i = 0; i < rest.length; i += 2) this.data.set(rest[i]!, rest[i + 1]!); return "OK";
      case "SET": {
        this.data.set(rest[0]!, rest[1]!);
        if (rest[2] === "EX") this.expiries.set(rest[0]!, Number(rest[3]));
        return "OK";
      }
      case "DEL": { let n = 0; for (const key of rest) if (this.data.delete(key)) n += 1; return n; }
      case "SCAN": {
        if (this.scanForever) return ["1", []];
        const pattern = rest[2]!;
        const prefix = pattern.slice(0, -1).replaceAll(/\\(.)/g, "$1");
        const keys = [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
        const start = Number(rest[0]);
        const page = keys.slice(start, start + this.scanPageSize);
        const next = start + this.scanPageSize;
        // Redis may repeat a key across pages; do it on purpose.
        const withRepeat = start > 0 && page.length > 0 ? [keys[start - 1]!, ...page] : page;
        return [next >= keys.length ? "0" : String(next), withRepeat];
      }
      default: throw new Error("Unexpected fake command");
    }
  }
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const job of cleanup.splice(0).reverse()) await job();
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-kv-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sqliteDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  return db;
}

type Maker = { readonly name: string; make: () => Promise<ByteStore>; options?: (extra: Record<string, unknown>) => Promise<ByteStore> };

const makers: Maker[] = [
  { name: "memory", make: async () => new InMemoryByteStore(), options: async (extra) => new InMemoryByteStore(extra) },
  {
    name: "file",
    make: async () => new LocalFileStore({ rootPath: await tempRoot() }),
    options: async (extra) => new LocalFileStore({ rootPath: await tempRoot(), ...extra })
  },
  {
    name: "sqlite",
    make: async () => new SqliteByteStore(sqliteDb()),
    options: async (extra) => new SqliteByteStore(sqliteDb(), extra)
  },
  {
    name: "redis",
    make: async () => new RedisByteStore(new FakeRedis()),
    options: async (extra) => new RedisByteStore(new FakeRedis(), extra)
  }
];

async function listed(store: ByteStore, prefix?: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const key of store.yieldKeys(prefix)) keys.push(key);
  return keys.sort();
}

describe("byte stores", () => {
  it("every byte store returns values in request order with undefined for missing keys", async () => {
    for (const maker of makers) {
      const store = await maker.make();
      await store.mset([["b", text("two")], ["a", text("one")], ["c:d e%f", bytes(0, 255, 7)]]);
      const values = await store.mget(["a", "missing", "c:d e%f", "b", "a"]);
      expect(values.map((value) => (value === undefined ? undefined : [...value])), maker.name).toEqual([
        [...text("one")], undefined, [0, 255, 7], [...text("two")], [...text("one")]
      ]);
      await store.mset([["a", text("replaced")]]);
      expect(decode((await store.mget(["a"]))[0]), maker.name).toBe("replaced");
      await store.mdelete(["a", "never-there"]);
      expect(await store.mget(["a"]), maker.name).toEqual([undefined]);
      expect(await store.mget([]), maker.name).toEqual([]);
    }
  });

  it("every byte store returns copies, so mutating a returned or stored buffer changes nothing", async () => {
    for (const maker of makers) {
      const store = await maker.make();
      const input = bytes(1, 2, 3);
      await store.mset([["k", input]]);
      input[0] = 99;
      const first = (await store.mget(["k"]))[0]!;
      expect([...first], maker.name).toEqual([1, 2, 3]);
      first[1] = 99;
      expect([...(await store.mget(["k"]))[0]!], maker.name).toEqual([1, 2, 3]);
    }
  });

  it("local file store persists across a new instance on the same root path", async () => {
    const rootPath = await tempRoot();
    await new LocalFileStore({ rootPath }).mset([["Doc:1", text("kept")]]);
    const again = new LocalFileStore({ rootPath });
    expect(decode((await again.mget(["Doc:1"]))[0])).toBe("kept");
    expect(await listed(again)).toEqual(["Doc:1"]);
    // No temporary file is left behind.
    expect((await readdir(rootPath)).every((name) => !name.startsWith(".tmp-"))).toBe(true);
    // A directory that does not exist yet is created on the first write, and lists as empty before it.
    const later = new LocalFileStore({ rootPath: path.join(rootPath, "later", "deeper") });
    expect(await listed(later)).toEqual([]);
    await later.mset([["x", text("y")]]);
    expect(decode((await later.mget(["x"]))[0])).toBe("y");
  });

  it("local file store refuses path traversal keys with invalid_key and writes nothing outside the root", async () => {
    const parent = await tempRoot();
    const rootPath = path.join(parent, "root");
    await mkdir(rootPath);
    const store = new LocalFileStore({ rootPath });
    for (const key of ["../escape", "a/../b", "a/b", "..", ".hidden", "a\\b", "nul\0byte", "", "x".repeat(513)]) {
      const attempts = [store.mset([[key, text("x")]]), store.mget([key]), store.mdelete([key])];
      for (const attempt of attempts) {
        const error = await attempt.then(() => undefined, (caught: unknown) => caught);
        expect(error, JSON.stringify(key)).toBeInstanceOf(KeyValueStoreError);
        expect((error as KeyValueStoreError).code, JSON.stringify(key)).toBe("invalid_key");
      }
    }
    // A key with a dot inside it is fine, and is stored as one file inside the root.
    await store.mset([["a.b", text("ok")]]);
    expect(await readdir(parent)).toEqual(["root"]);
    expect((await readdir(rootPath)).length).toBe(1);
    // A symbolic link planted in the root is neither read nor listed.
    const outside = path.join(parent, "outside.txt");
    await writeFile(outside, "secret-outside");
    await symlink(outside, path.join(rootPath, "linked"));
    expect(await listed(store)).toEqual(["a.b"]);
    await expect(store.mget(["linked"])).rejects.toMatchObject({ code: "backend_error" });
  });

  it("sqlite byte store writes a batch in one transaction and keeps nothing when a write fails", async () => {
    const db = sqliteDb();
    let runs = 0;
    let failAt = Number.POSITIVE_INFINITY;
    const flaky = {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        return {
          run: (...params: unknown[]) => {
            if (sql.startsWith("INSERT")) { runs += 1; if (runs >= failAt) throw new Error("disk full: /secret/path"); }
            return statement.run(...(params as never[]));
          },
          all: (...params: unknown[]) => statement.all(...(params as never[]))
        };
      }
    };
    const store = new SqliteByteStore(flaky);
    await store.mset([["seed", text("before")]]);
    failAt = runs + 2;
    const error = await store.mset([["one", text("1")], ["two", text("2")], ["three", text("3")]]).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: "backend_error", operation: "mset" });
    failAt = Number.POSITIVE_INFINITY;
    expect(await store.mget(["seed", "one", "two", "three"])).toEqual([text("before"), undefined, undefined, undefined]);
    // The connection is usable afterwards (the failed transaction was rolled back).
    await store.mset([["one", text("1")], ["two", text("2")]]);
    expect(await listed(store)).toEqual(["one", "seed", "two"]);
  });

  it("redis byte store applies the key prefix and ttl and lists keys by prefix through SCAN", async () => {
    const client = new FakeRedis();
    const store = new RedisByteStore(client, { keyPrefix: "app:kv:", ttlSeconds: 60 });
    await store.mset([["docs:1", text("a")], ["docs:2", text("b")], ["other", text("c")], ["star*", text("d")]]);
    expect([...client.data.keys()].sort()).toEqual(["app:kv:docs:1", "app:kv:docs:2", "app:kv:other", "app:kv:star*"]);
    expect([...client.expiries.values()]).toEqual([60, 60, 60, 60]);
    expect(client.log.map(([name]) => name)).toEqual(["EVAL"]);
    expect(client.data.get("app:kv:docs:1")).toBe(Buffer.from("a").toString("base64"));
    expect(await listed(store, "docs:")).toEqual(["docs:1", "docs:2"]);
    expect(await listed(store)).toEqual(["docs:1", "docs:2", "other", "star*"]);
    // A glob character in the prefix is matched literally.
    expect(await listed(store, "star*")).toEqual(["star*"]);
    expect(client.log.some((args) => args[0] === "SCAN" && args[3] === "app:kv:star\\**")).toBe(true);
    expect(client.log.filter((args) => args[0] === "SCAN").every((args) => Number(args[5]) <= 1000)).toBe(true);
    await store.mdelete(["docs:1"]);
    expect(decode((await store.mget(["docs:1", "docs:2"]))[1])).toBe("b");
    // Without a ttl the batch is one MSET.
    const plain = new FakeRedis();
    await new RedisByteStore(plain).mset([["a", text("1")], ["b", text("2")]]);
    expect(plain.log.map(([name]) => name)).toEqual(["MSET"]);
    expect([...plain.data.keys()].sort()).toEqual(["omega:kv:a", "omega:kv:b"]);
  });

  it("yieldKeys lists only keys under the prefix and stops at the key cap", async () => {
    for (const maker of makers) {
      const store = await maker.make();
      await store.mset([["a:1", text("x")], ["a:2", text("x")], ["b:1", text("x")], ["a%_1", text("x")], ["aXx", text("x")]]);
      expect(await listed(store, "a:"), maker.name).toEqual(["a:1", "a:2"]);
      expect(await listed(store, "a%_"), maker.name).toEqual(["a%_1"]);
      expect(await listed(store, "zzz"), maker.name).toEqual([]);
      expect((await listed(store)).length, maker.name).toBe(5);
    }
    // The cap: a SQLite table with more rows than the cap lists exactly the cap.
    const db = sqliteDb();
    const store = new SqliteByteStore(db);
    await store.mset([["seed", text("x")]]);
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${KV_MAX_LISTED_KEYS + 50})
      INSERT INTO "omega_kv_bytes" (key, value) SELECT 'k' || i, x'00' FROM n`);
    let count = 0;
    for await (const key of store.yieldKeys("k")) { expect(key.startsWith("k")).toBe(true); count += 1; }
    expect(count).toBe(KV_MAX_LISTED_KEYS);
  });

  it("deletes are on by default and deletes: false refuses mdelete with deletes_disabled", async () => {
    for (const maker of makers) {
      const on = await maker.make();
      await on.mset([["k", text("v")]]);
      await on.mdelete(["k"]);
      expect(await on.mget(["k"]), maker.name).toEqual([undefined]);
      const off = await maker.options!({ deletes: false });
      await off.mset([["k", text("v")]]);
      const error = await off.mdelete(["k"]).then(() => undefined, (caught: unknown) => caught);
      expect(error, maker.name).toMatchObject({ name: "KeyValueStoreError", code: "deletes_disabled", operation: "mdelete" });
      expect(decode((await off.mget(["k"]))[0]), maker.name).toBe("v");
      // Writes stay on.
      await off.mset([["k", text("w")]]);
      expect(decode((await off.mget(["k"]))[0]), maker.name).toBe("w");
    }
  });

  it("a non-boolean deletes option throws a TypeError that names the factory and does not echo the value", async () => {
    const factories = { memory: "InMemoryByteStore", file: "LocalFileStore", sqlite: "SqliteByteStore", redis: "RedisByteStore" } as const;
    for (const maker of makers) {
      for (const bad of ["secret-false", 0, null, {}, 1]) {
        let error: unknown;
        try { await maker.options!({ deletes: bad }); } catch (caught) { error = caught; }
        expect(error, `${maker.name} ${String(bad)}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, maker.name).toBe(`${factories[maker.name as keyof typeof factories]}: deletes must be true or false.`);
      }
      // undefined takes the default (deletes on); true and false are accepted.
      for (const good of [undefined, true, false]) await maker.options!({ deletes: good });
      for (const [name, value] of [["maxValueBytes", 0], ["maxValueBytes", "big"], ["unknownOption", true]] as const) {
        let error: unknown;
        try { await maker.options!({ [name]: value }); } catch (caught) { error = caught; }
        expect(error, `${maker.name} ${name}`).toMatchObject({ code: "invalid_input" });
      }
    }
  });

  it("a value over maxValueBytes is refused with value_too_large and never truncated", async () => {
    for (const maker of makers) {
      const store = await maker.options!({ maxValueBytes: 4 });
      await store.mset([["fits", bytes(1, 2, 3, 4)]]);
      const error = await store.mset([["small", bytes(1)], ["big", bytes(1, 2, 3, 4, 5)]]).then(() => undefined, (caught: unknown) => caught);
      expect(error, maker.name).toMatchObject({ code: "value_too_large", operation: "mset" });
      // The batch was refused as a whole: the small entry was not written either.
      expect(await store.mget(["small", "big", "fits"]), maker.name).toEqual([undefined, undefined, bytes(1, 2, 3, 4)]);
    }
    // Calls with too many keys are refused too.
    const store = new InMemoryByteStore();
    await expect(store.mget(Array.from({ length: 1001 }, (_, i) => `k${i}`))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.mset([["k", "not bytes" as unknown as Uint8Array]])).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("a damaged stored value fails with corrupt_value and is never skipped", async () => {
    // Redis: a value that is not base64.
    const client = new FakeRedis();
    const redis = new RedisByteStore(client);
    client.data.set("omega:kv:bad", "!!not-base64!!");
    await redis.mset([["good", text("ok")]]);
    await expect(redis.mget(["good", "bad"])).rejects.toMatchObject({ code: "corrupt_value", operation: "mget" });
    // Embedding adapter: a byte length that is not a multiple of 8.
    const base = new InMemoryByteStore();
    const vectors = embeddingCacheStoreFromByteStore(base, { namespace: "n" });
    await base.mset([["n:k", bytes(1, 2, 3)]]);
    await expect(vectors.mget(["k"])).rejects.toMatchObject({ code: "corrupt_value" });
    // Doc adapter: bad JSON, and JSON of the wrong shape.
    const docs = docStoreFromByteStore(base, { namespace: "d" });
    await base.mset([["d:bad", text("{not json")], ["d:shape", text(JSON.stringify({ pageContent: 5, metadata: {} }))]]);
    await expect(docs.mget(["bad"])).rejects.toMatchObject({ code: "corrupt_value" });
    await expect(docs.mget(["shape"])).rejects.toMatchObject({ code: "corrupt_value" });
    // A SQLite value of the wrong type.
    const db = sqliteDb();
    const sqlite = new SqliteByteStore(db);
    await sqlite.mset([["k", text("v")]]);
    db.exec(`UPDATE "omega_kv_bytes" SET value = 'plain text' WHERE key = 'k'`);
    await expect(sqlite.mget(["k"])).rejects.toMatchObject({ code: "corrupt_value" });
  });

  it("embedding cache adapter round-trips vectors through withEmbeddingCache and survives a new store instance", async () => {
    const rootPath = await tempRoot();
    let calls = 0;
    const embedder = {
      id: "test-embedder",
      dimensions: 3,
      async embedBatch(texts: readonly string[]) {
        calls += 1;
        return texts.map((value) => [value.length, value.length / 2, 0.1]);
      },
      async embedMany(texts: readonly string[]) {
        calls += 1;
        return texts.map((value) => ({ vector: [value.length, value.length / 2, 0.1] }));
      }
    };
    const build = () => withEmbeddingCache(embedder as never, embeddingCacheStoreFromByteStore(new LocalFileStore({ rootPath }), { namespace: "emb" }), { namespace: "tenant-a" });
    const first = await build().embedBatch(["alpha", "be"]);
    expect(calls).toBe(1);
    const second = await build().embedBatch(["alpha", "be"]);
    expect(calls).toBe(1);
    expect(second).toEqual(first);
    const direct = embeddingCacheStoreFromByteStore(new InMemoryByteStore());
    await direct.mset([["k", [0.1, -2.5e-7, 1e300, 0]]]);
    expect(await direct.mget(["k", "gone"])).toEqual([[0.1, -2.5e-7, 1e300, 0], undefined]);
    await expect(direct.mset([["k", [1, Number.NaN]]])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(direct.mset([["k", [Number.POSITIVE_INFINITY]]])).rejects.toMatchObject({ code: "invalid_input" });
    // Another namespace sees nothing.
    const base = new InMemoryByteStore();
    await embeddingCacheStoreFromByteStore(base, { namespace: "one" }).mset([["k", [1]]]);
    expect(await embeddingCacheStoreFromByteStore(base, { namespace: "two" }).mget(["k"])).toEqual([undefined]);
  });

  it("doc store adapter backs createParentDocumentRetriever and createMultiVectorRetriever across instances", async () => {
    const rootPath = await tempRoot();
    const parent: Doc = { id: "p1", pageContent: "Alpha beta gamma delta.", metadata: { source: "a.md", n: 1, nested: { ok: true } } };
    const docs = () => docStoreFromByteStore(new LocalFileStore({ rootPath }), { namespace: "parents" });
    await docs().mset([["p1", parent], ["p2", { pageContent: "no id", metadata: {} }]]);
    const read = await docs().mget(["p2", "nope", "p1"]);
    expect(read).toEqual([{ pageContent: "no id", metadata: {} }, undefined, parent]);

    // Parent document retriever: write with one instance, read with another over the same files.
    const embedder = { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map((value) => (value.includes("kv") ? [1, 0] : [0, 1])) };
    const vectors = new InMemoryVectorStore({ embedder });
    const childSplitter = (doc: Doc): Doc[] => doc.pageContent.split(" ").map((word) => ({ pageContent: word, metadata: {} }));
    const writer = createParentDocumentRetriever({ vectorStore: vectors, docStore: docs(), childSplitter, k: 2 });
    const ids = await writer.addDocuments([{ pageContent: "kv stores keep parents", metadata: { topic: "kv" } }], { ids: ["parent-a"] });
    expect(ids).toEqual(["parent-a"]);
    const afterRestart = createParentDocumentRetriever({ vectorStore: vectors, docStore: docs(), childSplitter, k: 2 });
    const found = await afterRestart.invoke("kv");
    expect(found.map((doc) => doc.pageContent)).toEqual(["kv stores keep parents"]);

    // Multi-vector retriever on the same adapter.
    const multi = createMultiVectorRetriever({ vectorStore: new InMemoryVectorStore({ embedder }), docStore: docs() });
    await multi.addDocuments([{ pageContent: "the full article", metadata: {} }], { ids: ["article"] });
    expect(await docs().mget(["article"])).toEqual([{ id: "article", pageContent: "the full article", metadata: {} }]);
    await docs().mdelete(["article", "p1"]);
    expect(await docs().mget(["article", "p1"])).toEqual([undefined, undefined]);
    // Only the data fields are stored; a non-JSON metadata value is refused before anything is written.
    await expect(docs().mset([["bad", { pageContent: "x", metadata: { n: 1n } as never }]])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(docs().mset([["bad", { pageContent: 3 as never, metadata: {} }]])).rejects.toMatchObject({ code: "invalid_input" });
    expect(await docs().mget(["bad"])).toEqual([undefined]);
  });

  it("errors carry a code only, never key, value, path or backend text, and ignore inherited options", async () => {
    const rootPath = await tempRoot();
    const secretKey = "tenant-secret-key-123";
    const secretValue = "secret-value-bytes-456";
    // A backend failure: the Redis client throws a message with a secret in it.
    const client = new FakeRedis();
    client.failOn = "MSET";
    const redis = new RedisByteStore(client);
    const error = (await redis.mset([[secretKey, text(secretValue)]]).then(() => undefined, (caught: unknown) => caught)) as KeyValueStoreError;
    expect(error).toBeInstanceOf(KeyValueStoreError);
    expect(error.code).toBe("backend_error");
    expect(error.operation).toBe("mset");
    expect(error.cause).toBeUndefined();
    expect(Object.hasOwn(error, "cause")).toBe(false);
    for (const leaked of ["secret", "boom", secretKey, secretValue]) expect(`${error.message} ${error.stack?.split("\n")[0]}`).not.toContain(leaked);
    // An invalid key does not echo the key or the file system path.
    const file = new LocalFileStore({ rootPath });
    const bad = (await file.mget(["../" + secretKey]).then(() => undefined, (caught: unknown) => caught)) as KeyValueStoreError;
    expect(bad.message).not.toContain(secretKey);
    expect(bad.message).not.toContain(rootPath);
    expect(bad.cause).toBeUndefined();
    // A file store whose root is a file cannot write: the OS message (with the path) stays out.
    const blocker = path.join(rootPath, "blocker");
    await writeFile(blocker, "x");
    const blocked = (await new LocalFileStore({ rootPath: blocker }).mset([["k", text("v")]]).then(() => undefined, (caught: unknown) => caught)) as KeyValueStoreError;
    expect(blocked).toMatchObject({ code: "backend_error", operation: "mset" });
    expect(blocked.message).not.toContain(blocker);
    // Aborted signal.
    const controller = new AbortController();
    controller.abort();
    await expect(new LocalFileStore({ rootPath, signal: controller.signal }).mget(["k"])).rejects.toMatchObject({ code: "aborted" });
    // Inherited options are ignored: Object.create makes `deletes`, `maxValueBytes` and `rootPath` inherited only.
    const inherited = Object.create({ deletes: false, maxValueBytes: 1 }) as Record<string, unknown>;
    const memory = new InMemoryByteStore(inherited);
    await memory.mset([["k", bytes(1, 2, 3)]]);
    await memory.mdelete(["k"]);
    expect(await memory.mget(["k"])).toEqual([undefined]);
    expect(() => new LocalFileStore(Object.create({ rootPath }) as never)).toThrowError(KeyValueStoreError);
    // The encoder-backed store wraps serializer failures without their message.
    const typed = createEncoderBackedStore<string>({
      store: new InMemoryByteStore(),
      serializer: () => { throw new Error("serializer-secret"); },
      deserializer: (value) => new TextDecoder().decode(value)
    });
    const wrapped = (await typed.mset([["k", "v"]]).then(() => undefined, (caught: unknown) => caught)) as KeyValueStoreError;
    expect(wrapped.code).toBe("invalid_input");
    expect(wrapped.message).not.toContain("serializer-secret");
  });

  it("the adapters split batches over 1,000 keys: withEmbeddingCache and createParentDocumentRetriever take 1,001 items", async () => {
    const texts = Array.from({ length: 1001 }, (_, i) => `text-${i}`);
    let calls = 0;
    const embedder = {
      id: "bulk",
      dimensions: 2,
      async embedBatch(items: readonly string[]) { calls += 1; return items.map((value) => [value.length, 1]); },
      async embedMany(items: readonly string[]) { calls += 1; return items.map((value) => ({ vector: [value.length, 1] })); }
    };
    const cached = withEmbeddingCache(embedder as never, embeddingCacheStoreFromByteStore(new InMemoryByteStore()), { namespace: "bulk" });
    expect(await cached.embedBatch(texts)).toHaveLength(1001);
    await cached.embedBatch(texts);
    expect(calls).toBe(1);
    const docs = docStoreFromByteStore(new InMemoryByteStore());
    const retriever = createParentDocumentRetriever({
      vectorStore: new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (items: readonly string[]) => items.map(() => [1, 0]) } }),
      docStore: docs,
      childSplitter: (doc) => [{ pageContent: doc.pageContent, metadata: {} }]
    });
    const ids = await retriever.addDocuments(texts.map((pageContent) => ({ pageContent, metadata: {} })));
    expect(ids).toHaveLength(1001);
    expect((await docs.mget(ids)).every((doc) => doc !== undefined)).toBe(true);
    await docs.mdelete(ids);
    expect((await docs.mget(ids)).every((doc) => doc === undefined)).toBe(true);
    // The raw byte store keeps its per-call cap.
    await expect(new InMemoryByteStore().mget(texts)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("a ttl batch is one EVAL, so a concurrent mget on a shared client is not queued into it", async () => {
    const client = new FakeRedis();
    const store = new RedisByteStore(client, { ttlSeconds: 60 });
    await store.mset([["seed", text("s")]]);
    const [, read] = await Promise.all([store.mset([["a", text("1")], ["b", text("2")]]), store.mget(["seed"])]);
    expect(decode(read[0])).toBe("s");
    expect(decode((await store.mget(["a", "b"]))[1])).toBe("2");
    expect(client.log.some(([name]) => name === "MULTI" || name === "EXEC" || name === "DISCARD")).toBe(false);
    // A reply that is not the key count is a backend_error.
    const odd: RedisCommandClient = { command: async () => "OK" };
    await expect(new RedisByteStore(odd, { ttlSeconds: 60 }).mset([["a", text("1")]])).rejects.toMatchObject({ code: "backend_error", operation: "mset" });
  });

  it("docStoreFromByteStore refuses metadata that would not read back equal", async () => {
    const docs = docStoreFromByteStore(new InMemoryByteStore());
    const bad: unknown[] = [new Date(0), Number.NaN, Number.POSITIVE_INFINITY, new Map([["a", 1]]), new Set([1]), undefined, () => 1, Symbol("s")];
    for (const value of bad) {
      await expect(docs.mset([["p", { pageContent: "x", metadata: { value } }]]), String(typeof value)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(docs.mset([["p", { pageContent: "x", metadata: { nested: [{ when: new Date(0) }] } }]])).rejects.toMatchObject({ code: "invalid_input" });
    expect(await docs.mget(["p"])).toEqual([undefined]);
    const good = { pageContent: "x", metadata: { s: "a", n: 1.5, b: true, z: null, list: [1, "two", { three: 3 }], nested: { ok: [] } } };
    await docs.mset([["g", good]]);
    expect(await docs.mget(["g"])).toEqual([good]);
  });

  it("a Redis SCAN that runs out of calls fails with backend_error instead of a short listing", async () => {
    const client = new FakeRedis();
    client.scanForever = true;
    const store = new RedisByteStore(client);
    const error = await listed(store).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ name: "KeyValueStoreError", code: "backend_error", operation: "yieldKeys" });
  });

  it("an oversized Redis value is refused with value_too_large before it is decoded", async () => {
    const client = new FakeRedis();
    const store = new RedisByteStore(client, { maxValueBytes: 3 });
    client.data.set("omega:kv:big", "!!!!!!!!!!!!"); // not base64: a decode first would report corrupt_value
    await expect(store.mget(["big"])).rejects.toMatchObject({ code: "value_too_large", operation: "mget" });
  });

  it("an encoder backed store lists every key for an explicit empty prefix", async () => {
    const base = new InMemoryByteStore();
    const typed = createEncoderBackedStore<string>({ store: base, keyEncoder: (key) => `v1/${key}`, serializer: text, deserializer: (value) => decode(value)! });
    await typed.mset([["a", "1"], ["b", "2"]]);
    expect(await listed(typed as ByteStore, "")).toEqual(["v1/a", "v1/b"]);
  });

  it("encoder backed store serializes typed values and encodes keys", async () => {
    const base = new InMemoryByteStore();
    const typed = createEncoderBackedStore<{ n: number }>({
      store: base,
      keyEncoder: (key) => `v1/${key}`,
      serializer: (value) => text(JSON.stringify(value)),
      deserializer: (value) => JSON.parse(decode(value)!) as { n: number }
    });
    await typed.mset([["a", { n: 1 }], ["b", { n: 2 }]]);
    expect(await typed.mget(["b", "zzz", "a"])).toEqual([{ n: 2 }, undefined, { n: 1 }]);
    expect(await listed(base)).toEqual(["v1/a", "v1/b"]);
    expect(await listed(typed as ByteStore, "a")).toEqual(["v1/a"]);
    await typed.mdelete(["a"]);
    expect(await typed.mget(["a"])).toEqual([undefined]);
  });
});
