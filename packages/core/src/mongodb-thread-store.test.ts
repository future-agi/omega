import { describe, expect, it } from "vitest";
import type { ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

interface Cursor {
  sort(spec: Record<string, 1 | -1>): Cursor;
  limit(n: number): Cursor;
  toArray(): Promise<unknown[]>;
}
interface Collection {
  find(filter: Record<string, string | number>): Cursor;
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  deleteMany(filter: Record<string, string | number>): Promise<unknown>;
  createIndex(spec: Record<string, 1 | -1>, options: { name: string; unique?: boolean }): Promise<unknown>;
}
interface StoreOptions {
  collection: Collection;
  maxMessages?: number;
  maxBatchBytes?: number;
  ensureIndexes?: boolean;
  allowClear?: boolean;
}
type Store = ThreadStore & {
  clear(sessionId: string): Promise<void>;
  load(sessionId: string, options?: { limit?: number }): Promise<Message[]>;
  popLast(sessionId: string, count: number): Promise<Message[]>;
};
interface StoreModule {
  MongoThreadStore: new (options: StoreOptions) => Store;
  MongoThreadStoreError: new (...args: never[]) => Error;
  MONGO_THREAD_INDEXES: readonly { key: Record<string, number>; name: string; unique?: boolean }[];
}

// Resolve inside each test so the tests-only tree reports named RED failures, not a collection error.
async function load(): Promise<StoreModule> {
  const modulePath = "./mongodb-thread-store.js";
  const loaded: unknown = await import(modulePath);
  if (typeof loaded !== "object" || loaded === null || !("MongoThreadStore" in loaded) ||
      typeof loaded.MongoThreadStore !== "function") {
    throw new Error("Expected the MongoThreadStore export");
  }
  return loaded as StoreModule;
}

class FakeCollection implements Collection {
  readonly docs: Record<string, unknown>[] = [];
  readonly calls: string[] = [];
  readonly fetched: unknown[] = [];
  readonly indexes: { spec: Record<string, 1 | -1>; options: { name: string; unique?: boolean } }[] = [];
  duplicateKeys = 0;
  insertFailure: unknown;
  yieldOnRead = false;

  find(filter: Record<string, string | number>): Cursor {
    this.calls.push("find");
    let order: Record<string, 1 | -1> = {};
    let max = Infinity;
    const cursor: Cursor = {
      sort: (spec) => { order = spec; return cursor; },
      limit: (n) => { max = n; return cursor; },
      toArray: async () => {
        if (this.yieldOnRead) await new Promise((resolve) => setImmediate(resolve));
        const field = Object.keys(order)[0];
        const rows = this.docs.filter((doc) => Object.entries(filter).every(([key, value]) => doc[key] === value));
        if (field !== undefined) {
          const direction = order[field] ?? 1;
          rows.sort((a, b) => (Number(a[field]) - Number(b[field])) * direction);
        }
        return rows.slice(0, max).map((doc) => {
          this.fetched.push(doc.seq);
          return { ...doc };
        });
      }
    };
    return cursor;
  }

  async insertOne(doc: Record<string, unknown>): Promise<unknown> {
    this.calls.push("insertOne");
    if (this.insertFailure !== undefined) throw this.insertFailure;
    if (this.duplicateKeys > 0) {
      this.duplicateKeys--;
      throw { code: 11000 };
    }
    if (this.docs.some((d) => d.kind === doc.kind && d.sessionId === doc.sessionId && d.seq === doc.seq)) {
      throw { code: 11000 };
    }
    this.docs.push({ ...doc });
    return {};
  }

  async updateOne(filter: Record<string, string | number>, update: { $set: { messages: string } }) {
    this.calls.push("updateOne");
    const row = this.docs.find((d) => Object.entries(filter).every(([k, v]) => d[k] === v));
    if (row) Object.assign(row, update.$set);
    return { matchedCount: row ? 1 : 0 };
  }

  async deleteMany(filter: Record<string, string | number>): Promise<unknown> {
    this.calls.push("deleteMany");
    for (let i = this.docs.length - 1; i >= 0; i--) {
      const doc = this.docs[i];
      if (doc && Object.entries(filter).every(([key, value]) => doc[key] === value)) this.docs.splice(i, 1);
    }
    return {};
  }

  async createIndex(spec: Record<string, 1 | -1>, options: { name: string; unique?: boolean }): Promise<unknown> {
    this.calls.push("createIndex");
    this.indexes.push({ spec, options });
    return options.name;
  }
}

const pair = (input: string): Message[] => [
  { role: "user", content: input },
  { role: "assistant", content: `Answer to ${input}` }
];
const text = (messages: Message[]): unknown[] => messages.map((message) => message.content);

async function make(collection: Collection, extra: Partial<StoreOptions> = {}): Promise<Store> {
  const { MongoThreadStore } = await load();
  return new MongoThreadStore({ collection, ensureIndexes: false, ...extra });
}

async function failure(pending: Promise<unknown>): Promise<Error> {
  const error: unknown = await pending.then(() => undefined, (reason: unknown) => reason);
  const { MongoThreadStoreError } = await load();
  expect(error).toBeInstanceOf(MongoThreadStoreError);
  return error as Error;
}

describe("MongoThreadStore", () => {
  it("composes own per-call limits with the read cap before removing leading assistants", async () => {
    const store = await make(new FakeCollection(), { maxMessages: 3 });
    await store.append("s", [...pair("ash"), ...pair("fir"), { role: "user", content: "oak" }]);
    expect(text(await store.load("s", { limit: 2 }))).toEqual(["oak"]);
    expect(text(await store.load("s", { limit: 4 }))).toEqual(["fir", "Answer to fir", "oak"]);
    expect(await store.load("s", { limit: 0 })).toEqual([]);
    for (const options of [Object.create({ limit: 0 }), { get limit() { throw new Error(); } }]) {
      expect(await store.load("s", options)).toHaveLength(3);
    }
  });

  it("pops the raw suffix across batches without the read cap or leading-assistant trim", async () => {
    const collection = new FakeCollection();
    const store = await make(collection, { maxMessages: 0 });
    await store.append("birch", pair("one"));
    await store.append("birch", pair("two"));
    await store.append("cedar", pair("keep"));
    collection.docs.push({ kind: "other", sessionId: "birch", seq: 1 });
    expect(text(await store.popLast("birch", 3))).toEqual(["Answer to one", "two", "Answer to two"]);
    expect(text(await store.popLast("birch", Number.MAX_SAFE_INTEGER))).toEqual(["one"]);
    expect(await store.popLast("birch", 1)).toEqual([]);
    expect(text(await (await make(collection)).load("cedar"))).toEqual(["keep", "Answer to keep"]);
    expect(collection.docs).toContainEqual({ kind: "other", sessionId: "birch", seq: 1 });
  });

  it("reads only the needed batches when popping from 100 batches of 100 messages", async () => {
    const collection = new FakeCollection();
    for (let seq = 1; seq <= 100; seq++) {
      const messages = Array.from({ length: 100 }, (_, i) => ({ role: "user", content: String((seq - 1) * 100 + i) }));
      collection.docs.push({ kind: "thread_turn", sessionId: "pine", seq, messages: JSON.stringify(messages) });
    }
    const store = await make(collection);
    expect(text(await store.popLast("pine", 100))).toEqual(Array.from({ length: 100 }, (_, i) => String(9900 + i)));
    expect(collection.fetched).toEqual([100]);
    collection.fetched.length = 0;
    expect(text(await store.popLast("pine", 201))).toEqual(Array.from({ length: 201 }, (_, i) => String(9699 + i)));
    expect(collection.fetched).toEqual([99, 98, 97]);
    expect(JSON.parse(String(collection.docs.at(-1)?.messages))).toHaveLength(99);
  });

  it("closes a Mongo-style batched async cursor on reaching the suffix", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    let closed = false;
    collection.find = (filter) => {
      expect(filter).toEqual({ kind: "thread_turn", sessionId: "pine" });
      const cursor = {
        sort(spec: Record<string, number>) { expect(spec).toEqual({ seq: -1 }); return this; },
        batchSize(size: number) { expect(size).toBe(1); return this; },
        limit() { throw new Error("unexpected limit"); },
        async toArray() { throw new Error("unexpected materialization"); },
        async *[Symbol.asyncIterator]() {
          try {
            yield { seq: 17, messages: JSON.stringify(pair("last")) };
            yield { seq: 5, messages: JSON.stringify(pair("first")) };
            throw new Error("read past suffix");
          } finally { closed = true; }
        }
      };
      return cursor;
    };
    collection.docs.push({ kind: "thread_turn", sessionId: "pine", seq: 5 }, { kind: "thread_turn", sessionId: "pine", seq: 17 });
    expect(text(await store.popLast("pine", 3))).toEqual(["Answer to first", "last", "Answer to last"]);
    expect(closed).toBe(true);
    expect(collection.docs).toHaveLength(1);
  });

  it("validates the last required page before applying any edits", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    collection.docs.push({ kind: "thread_turn", sessionId: "pine", seq: 1, messages: "invalid" },
      { kind: "thread_turn", sessionId: "pine", seq: 2, messages: JSON.stringify(pair("last")) });
    await expect(store.popLast("pine", 3)).rejects.toMatchObject({ code: "corrupt_message" });
    expect(collection.calls).toEqual(["find", "find"]);
  });

  it("refuses invalid counts and guarded pops before database I/O", async () => {
    const collection = new FakeCollection();
    const store = await make(collection, { ensureIndexes: true });
    for (const n of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(store.load("s", { limit: n })).rejects.toThrow(RangeError);
      await expect(store.popLast("s", n)).rejects.toThrow(RangeError);
    }
    expect(await store.popLast("s", 0)).toEqual([]);
    const locked = await make(collection, { allowClear: false, ensureIndexes: true });
    await expect(locked.popLast("s", 1)).rejects.toMatchObject({ code: "disabled" });
    expect(collection.calls).toEqual([]);
  });

  it("queues concurrent suffix edits on a shared collection in session order", async () => {
    const collection = new FakeCollection();
    collection.yieldOnRead = true;
    const left = await make(collection);
    const right = await make(collection);
    await left.append("elm", [...pair("seed"), ...pair("twig")]);
    const [first, second, , after] = await Promise.all([
      left.popLast("elm", 1), right.popLast("elm", 2), right.append("elm", pair("leaf")), left.load("elm")
    ]);
    expect(text(first)).toEqual(["Answer to twig"]);
    expect(text(second)).toEqual(["Answer to seed", "twig"]);
    expect(text(after)).toEqual(["seed", "leaf", "Answer to leaf"]);
  });

  it("appends and loads messages oldest first across several batches", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    await store.append("s1", pair("one"));
    await store.append("s1", pair("two"));
    await store.append("s2", pair("other"));
    expect(text(await store.load("s1"))).toEqual(["one", "Answer to one", "two", "Answer to two"]);
    expect(text(await store.load("s2"))).toEqual(["other", "Answer to other"]);
    expect(await store.load("missing")).toEqual([]);
  });

  it("one append stores the whole batch in a single document", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    await store.append("s1", pair("one"));
    await store.append("s1", []);
    expect(collection.docs).toHaveLength(1);
    const doc = collection.docs[0];
    expect(doc).toMatchObject({ kind: "thread_turn", sessionId: "s1", seq: 1 });
    expect(typeof doc?.messages).toBe("string");
    expect(JSON.parse(String(doc?.messages))).toEqual(pair("one"));
    await store.append("s1", pair("two"));
    expect(collection.docs.map((d) => d.seq)).toEqual([1, 2]);
  });

  it("concurrent appends to one session keep every message once, in a single order", async () => {
    const collection = new FakeCollection();
    collection.yieldOnRead = true;
    const store = await make(collection);
    await Promise.all(["a", "b", "c"].map((name) => store.append("s1", [{ role: "user", content: name }])));
    const loaded = text(await store.load("s1"));
    expect([...loaded].sort()).toEqual(["a", "b", "c"]);
    expect(collection.docs.map((d) => d.seq).sort()).toEqual([1, 2, 3]);
  });

  it("an append that hits a duplicate key five times fails with conflict and writes nothing", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    collection.duplicateKeys = 5;
    const error = await failure(store.append("s1", pair("one")));
    expect(error).toMatchObject({ code: "conflict", operation: "append" });
    expect(collection.calls.filter((call) => call === "insertOne")).toHaveLength(5);
    expect(collection.docs).toEqual([]);
    collection.duplicateKeys = 4;
    await store.append("s1", pair("one"));
    expect(collection.docs).toHaveLength(1);
  });

  it("maxMessages returns the newest messages and drops leading assistant messages", async () => {
    const collection = new FakeCollection();
    const store = await make(collection, { maxMessages: 2 });
    await store.append("s1", pair("one"));
    await store.append("s1", pair("two"));
    await store.append("s1", [{ role: "user", content: "three" }]);
    // The newest two are "Answer to two" and "three"; the leading assistant message is dropped.
    expect(text(await store.load("s1"))).toEqual(["three"]);
    const wide = await make(collection, { maxMessages: 3 });
    expect(text(await wide.load("s1"))).toEqual(["two", "Answer to two", "three"]);
    const unlimited = await make(collection);
    expect(await unlimited.load("s1")).toHaveLength(5);
  });

  it("maxMessages 0 returns an empty thread without querying", async () => {
    const collection = new FakeCollection();
    const writer = await make(collection);
    await writer.append("s1", pair("one"));
    const before = collection.calls.length;
    const store = await make(collection, { maxMessages: 0 });
    expect(await store.load("s1")).toEqual([]);
    expect(collection.calls.length).toBe(before);
  });

  it("refuses a batch over maxBatchBytes with message_too_large and never truncates", async () => {
    const collection = new FakeCollection();
    const store = await make(collection, { maxBatchBytes: 1024 });
    const error = await failure(store.append("s1", [{ role: "user", content: "x".repeat(2000) }]));
    expect(error).toMatchObject({ code: "message_too_large", operation: "append" });
    expect(collection.docs).toEqual([]);
    expect(collection.calls).toEqual([]);
    await store.append("s1", [{ role: "user", content: "short" }]);
    expect(collection.docs).toHaveLength(1);
    const { MongoThreadStore } = await load();
    for (const maxBatchBytes of [1023, 15 * 1024 * 1024 + 1, 2048.5, Number.NaN]) {
      expect(() => new MongoThreadStore({ collection, maxBatchBytes })).toThrow();
    }
  });

  it("a stored turn that is not a valid message batch fails load with corrupt_message", async () => {
    const stored: unknown[] = [
      42,
      "not json",
      JSON.stringify({ role: "user", content: "an object, not an array" }),
      JSON.stringify([{ role: "user", content: "ok" }, { role: "wizard", content: "bad role" }]),
      JSON.stringify([{ role: "user" }])
    ];
    for (const messages of stored) {
      const collection = new FakeCollection();
      const store = await make(collection);
      await store.append("s1", [{ role: "user", content: "first" }]);
      collection.docs.push({ kind: "thread_turn", sessionId: "s1", seq: 2, messages });
      const error = await failure(store.load("s1"));
      expect(error).toMatchObject({ code: "corrupt_message", operation: "load" });
    }
    const collection = new FakeCollection();
    collection.docs.push({ kind: "thread_turn", sessionId: "s1", seq: 1.5, messages: JSON.stringify(pair("x")) });
    const store = await make(collection);
    expect(await failure(store.load("s1"))).toMatchObject({ code: "corrupt_message" });
  });

  it("creates the unique index once before first use, and not at all when ensureIndexes is false", async () => {
    const { MongoThreadStore, MONGO_THREAD_INDEXES } = await load();
    expect(MONGO_THREAD_INDEXES).toEqual([
      { key: { kind: 1, sessionId: 1, seq: 1 }, name: "omega_thread_session_seq", unique: true }
    ]);
    const collection = new FakeCollection();
    const store = new MongoThreadStore({ collection });
    expect(collection.indexes).toEqual([]);
    await store.append("s1", pair("one"));
    await store.load("s1");
    await store.append("s2", pair("two"));
    expect(collection.indexes).toEqual([
      { spec: { kind: 1, sessionId: 1, seq: 1 }, options: { name: "omega_thread_session_seq", unique: true } }
    ]);
    expect(collection.calls[0]).toBe("createIndex");
    const off = new FakeCollection();
    const plain = new MongoThreadStore({ collection: off, ensureIndexes: false });
    await plain.append("s1", pair("one"));
    await plain.load("s1");
    expect(off.indexes).toEqual([]);
  });

  it("clear deletes only that session, and allowClear false refuses with disabled before any I/O", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    await store.append("s1", pair("one"));
    await store.append("s2", pair("two"));
    await store.clear("s1");
    expect(await store.load("s1")).toEqual([]);
    expect(text(await store.load("s2"))).toEqual(["two", "Answer to two"]);
    const locked = new FakeCollection();
    const guarded = await make(locked, { allowClear: false, ensureIndexes: true });
    const error = await failure(guarded.clear("s2"));
    expect(error).toMatchObject({ code: "disabled", operation: "clear" });
    expect(locked.calls).toEqual([]);
  });

  it("rejects unpaired surrogates for every session operation before database I/O", async () => {
    const collection = new FakeCollection();
    const store = await make(collection, { ensureIndexes: true });
    for (const id of ["key\uD800", "key\uDC00", "key\uD800x", "key\uDC00\uD800"]) {
      await expect(store.append(id, pair("one"))).rejects.toMatchObject({ operation: "append", code: "invalid_input" });
      await expect(store.load(id)).rejects.toMatchObject({ operation: "load", code: "invalid_input" });
      await expect(store.popLast(id, 1)).rejects.toMatchObject({ operation: "popLast", code: "invalid_input" });
      await expect(store.clear(id)).rejects.toMatchObject({ operation: "clear", code: "invalid_input" });
    }
    expect(collection.calls).toEqual([]);
  });

  it("keeps astral characters and literal replacement characters as distinct valid keys", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    const astral = "key\u{10000}";
    const replacement = "key�";
    await store.append(astral, pair("one"));
    await store.append(replacement, pair("two"));
    expect(collection.docs.map((doc) => doc.sessionId)).toEqual([astral, replacement]);
    await store.clear(astral);
    expect(collection.docs.map((doc) => doc.sessionId)).toEqual([replacement]);
  });

  it("refuses an empty, non-string or over-long session id with invalid_input", async () => {
    const collection = new FakeCollection();
    const store = await make(collection);
    const bad: unknown[] = ["", 7, undefined, null, {}, "s".repeat(513)];
    for (const id of bad) {
      for (const operation of ["append", "load", "clear"] as const) {
        const pending = operation === "append" ? store.append(id as string, pair("x"))
          : operation === "load" ? store.load(id as string) : store.clear(id as string);
        expect(await failure(pending)).toMatchObject({ code: "invalid_input", operation });
      }
    }
    await store.append("s".repeat(512), pair("x"));
    expect(collection.docs).toHaveLength(1);
    expect(await failure(store.append("s1", [{ role: "nobody", content: "x" }] as unknown as Message[])))
      .toMatchObject({ code: "invalid_input" });
    expect(await failure(store.append("s1", "nope" as unknown as Message[]))).toMatchObject({ code: "invalid_input" });
    // eslint-disable-next-line no-sparse-arrays
    expect(await failure(store.append("s1", [, pair("x")[0]] as unknown as Message[]))).toMatchObject({ code: "invalid_input" });
    expect(collection.docs).toHaveLength(1);
  });

  it("refuses a non-boolean ensureIndexes or allowClear", async () => {
    const { MongoThreadStore } = await load();
    const collection = new FakeCollection();
    for (const name of ["ensureIndexes", "allowClear"] as const) {
      for (const value of ["yes", 1, null, {}]) {
        let thrown: unknown;
        try { new MongoThreadStore({ collection, [name]: value } as unknown as StoreOptions); } catch (error) { thrown = error; }
        expect(thrown).toBeInstanceOf(TypeError);
        expect((thrown as Error).message).toContain(name);
        expect((thrown as Error).message).not.toContain(String(value === null ? "null" : "yes"));
      }
    }
    expect(() => new MongoThreadStore({ collection: {} as unknown as Collection })).toThrow(TypeError);
    expect(() => new MongoThreadStore({} as unknown as StoreOptions)).toThrow(TypeError);
  });

  it("a non-boolean option error reads \"MongoThreadStore: <option> must be true or false.\"", async () => {
    const { MongoThreadStore } = await load();
    const collection = new FakeCollection();
    for (const name of ["ensureIndexes", "allowClear"] as const) {
      expect(() => new MongoThreadStore({ collection, [name]: "yes" } as unknown as StoreOptions))
        .toThrow(new TypeError(`MongoThreadStore: ${name} must be true or false.`));
      for (const value of [true, false, undefined]) {
        expect(() => new MongoThreadStore({ collection, [name]: value })).not.toThrow();
      }
    }
  });

  it("errors carry code, operation and mongoCode only, never driver text, session ids or message content", async () => {
    const { MongoThreadStoreError } = await load();
    const collection = new FakeCollection();
    const store = await make(collection);
    const driver = Object.assign(new Error("connect to db.internal.example failed for session-sentinel"), { code: 13 });
    collection.insertFailure = driver;
    const error = await failure(store.append("session-sentinel", [{ role: "user", content: "content-sentinel" }]));
    expect(error).toBeInstanceOf(MongoThreadStoreError);
    expect(error).toMatchObject({ name: "MongoThreadStoreError", code: "database_error", operation: "append", mongoCode: 13 });
    expect(error.message).toBe("Thread store append failed.");
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    for (const exposed of [String(error), error.message, JSON.stringify(error), error.stack ?? ""]) {
      for (const sentinel of ["db.internal.example", "session-sentinel", "content-sentinel"]) {
        expect(exposed).not.toContain(sentinel);
      }
    }
    for (const code of ["13", 1.5, Number.NaN, undefined]) {
      collection.insertFailure = Object.assign(new Error("x"), { code });
      const other = await failure(store.append("s1", pair("x")));
      expect("mongoCode" in other ? other.mongoCode : undefined).toBeUndefined();
    }
    collection.insertFailure = undefined;
    collection.duplicateKeys = 5;
    expect(await failure(store.append("session-sentinel", pair("x")))).toMatchObject({ code: "conflict", mongoCode: 11000 });
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { MongoThreadStore } = await load();
    const collection = new FakeCollection();
    const inherited = Object.create({ maxMessages: 1, maxBatchBytes: 1024, ensureIndexes: "bad", allowClear: false }) as StoreOptions;
    inherited.collection = collection;
    const store = new MongoThreadStore(inherited);
    await store.append("s1", pair("one"));
    await store.append("s1", [{ role: "user", content: "y".repeat(5000) }]);
    expect(await store.load("s1")).toHaveLength(3);
    await store.clear("s1");
    expect(collection.indexes).toHaveLength(1);
    expect(() => new MongoThreadStore(Object.create({ collection }) as StoreOptions)).toThrow(TypeError);
  });
});
