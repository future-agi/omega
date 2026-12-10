import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteThreadStore } from "./sqlite-thread-store.js";
import type { ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}
interface StoreOptions {
  database: Database;
  table?: string;
  createTable?: boolean;
  maxMessages?: number;
}

// Keep the tests-only commit collectable: each named test asserts the missing feature.
async function storeClass(): Promise<new (options: StoreOptions) => ThreadStore> {
  const modulePath = "./sqlite-thread-store.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  const Store: unknown = loaded && typeof loaded === "object" && Object.hasOwn(loaded, "SqliteThreadStore")
    ? (loaded as Record<string, unknown>).SqliteThreadStore : undefined;
  expect(Store, "SqliteThreadStore must be implemented").toBeTypeOf("function");
  return Store as new (options: StoreOptions) => ThreadStore;
}

const databases: DatabaseSync[] = [];
function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  return db;
}
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const pair = (text: string): Message[] => [
  { role: "user", content: text },
  { role: "assistant", content: `Answer to ${text}` }
];
const sessionKey = (session: string) => createHash("sha256").update(session, "utf16le").digest("hex");

async function privateFailure(
  pending: Promise<unknown>,
  operation: "initialize" | "append" | "load" | "popLast" | "clear",
  code: "database_error" | "corrupt_message",
  sentinels: readonly string[] = []
): Promise<void> {
  const error: unknown = await pending.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error("Expected a rejection");
  const modulePath = "./sqlite-thread-store.js";
  const loaded = await import(modulePath) as { SqliteThreadStoreError: new (...args: never[]) => Error };
  expect(error).toBeInstanceOf(loaded.SqliteThreadStoreError);
  expect(error).toMatchObject({ name: "SqliteThreadStoreError", operation, code });
  expect(error.message).toBe(`Thread store ${operation} failed.`);
  for (const field of ["cause", "error", "detail", "parameters"]) expect(error).not.toHaveProperty(field);
  for (const exposed of [String(error), JSON.stringify(error), error.stack ?? ""]) {
    for (const sentinel of sentinels) expect(exposed).not.toContain(sentinel);
  }
}

// Delegate to real SQLite while injecting failures at precise transaction boundaries.
function instrument(db: Database, before: (sql: string) => void): Database {
  return {
    exec(sql) { before(sql); db.exec(sql); },
    prepare(sql) {
      before(`prepare ${sql}`);
      const statement = db.prepare(sql);
      return {
        run(...params) { before(sql); return statement.run(...params); },
        all(...params) { before(sql); return statement.all(...params); }
      };
    }
  };
}

describe("SqliteThreadStore (real node:sqlite)", () => {
  it("loads an empty session and idempotently initializes without owning the database lifecycle", async () => {
    const Store = await storeClass();
    const db = database();
    const calls: string[] = [];
    const store = new Store({ database: instrument(db, (sql) => calls.push(sql)) });
    expect(calls).toEqual([]);
    expect(await store.load("missing")).toEqual([]);
    expect(await store.load("missing")).toEqual([]);
    expect(calls.filter((sql) => sql.startsWith("CREATE TABLE"))).toHaveLength(2);
    expect(calls.filter((sql) => sql.startsWith("CREATE INDEX"))).toHaveLength(2);
    expect(db.prepare("SELECT 1 AS value").get()).toMatchObject({ value: 1 });
  });

  it("appends batches oldest-first across instances and isolates hashed session keys", async () => {
    const Store = await storeClass();
    const db = database();
    const writer = new Store({ database: db });
    const reader = new Store({ database: db });
    const session = "private/session' OR 1=1 --";
    await writer.append(session, pair("first ' quoted"));
    await reader.append("other", pair("other"));
    await reader.append(session, pair("last"));
    expect(await writer.load(session)).toEqual([...pair("first ' quoted"), ...pair("last")]);
    expect(await reader.load("other")).toEqual(pair("other"));
    expect(await reader.load("absent")).toEqual([]);
    const rows = db.prepare('SELECT DISTINCT "session_id" FROM "omega_thread_messages" ORDER BY "session_id"').all();
    expect(rows).toEqual([sessionKey(session), sessionKey("other")].sort().map((session_id) => ({ session_id })));
  });

  it("isolates session ids containing distinct lone UTF-16 surrogates", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    await store.append("chat-\uD800", pair("first"));
    expect(await store.load("chat-\uD801")).toEqual([]);
    await store.append("chat-\uD801", pair("second"));
    expect(await store.load("chat-\uD800")).toEqual(pair("first"));
    expect(await store.load("chat-\uD801")).toEqual(pair("second"));
  });

  it("recovers when initial schema creation is rolled back by the caller", async () => {
    const Store = await storeClass();
    const db = database();
    const store = new Store({ database: db });
    db.exec("BEGIN");
    expect(await store.load("a")).toEqual([]);
    db.exec("ROLLBACK");
    expect(await store.load("a")).toEqual([]);
    await store.append("a", pair("after rollback"));
    expect(await store.load("a")).toEqual(pair("after rollback"));
  });

  it("protects nested metadata below an ordinary own toJSON value", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    const message: Message = { role: "user", content: "hello", metadata: {
      toJSON: null, nested: { value: "original" }, list: [{ value: "listed" }]
    } };
    const prior = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    let calls = 0;
    try {
      Object.defineProperty(Object.prototype, "toJSON", {
        configurable: true, value() { calls++; return "hook-result"; }
      });
      await store.append("a", [message]);
    } finally {
      if (prior) Object.defineProperty(Object.prototype, "toJSON", prior);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
    }
    expect(calls).toBe(0);
    expect(await store.load("a")).toEqual([message]);
  });

  it("rolls back a failing mid-batch insert without losing earlier batches, then recovers", async () => {
    const Store = await storeClass();
    const db = database();
    const store = new Store({ database: db });
    await store.append("prior", pair("retained"));
    db.exec(`CREATE TRIGGER reject_reply BEFORE INSERT ON omega_thread_messages
      WHEN json_extract(NEW.message, '$.role') = 'assistant'
      BEGIN SELECT RAISE(ABORT, 'private-trigger-payload'); END`);
    await privateFailure(store.append("batch", pair("private-input-payload")), "append", "database_error", ["private-trigger-payload", "private-input-payload"]);
    expect(await store.load("batch")).toEqual([]);
    expect(await store.load("prior")).toEqual(pair("retained"));
    expect(db.prepare("SELECT count(*) AS count FROM omega_thread_messages").get()).toMatchObject({ count: 2 });
    db.exec("DROP TRIGGER reject_reply");
    await store.append("batch", pair("retry"));
    expect(await store.load("batch")).toEqual(pair("retry"));
  });

  it("uses one transaction for the batch and does nothing for an empty append", async () => {
    const Store = await storeClass();
    const calls: string[] = [];
    const store = new Store({ database: instrument(database(), (sql) => calls.push(sql)) });
    await store.append("a", []);
    expect(calls).toEqual([]);
    await store.append("a", [...pair("first"), ...pair("second")]);
    expect(calls.filter((sql) => sql.startsWith("BEGIN"))).toHaveLength(1);
    expect(calls.filter((sql) => sql === "COMMIT")).toHaveLength(1);
    expect(calls.filter((sql) => sql === "ROLLBACK")).toHaveLength(0);
  });

  it("limits only reads to newest N oldest-first and removes all leading assistants", async () => {
    const Store = await storeClass();
    const db = database();
    const writer = new Store({ database: db, maxMessages: 1 });
    const messages: Message[] = [...pair("old"), { role: "assistant", content: "extra reply" }, ...pair("new")];
    await writer.append("a", messages);
    expect(await new Store({ database: db, maxMessages: 4 }).load("a")).toEqual(pair("new"));
    expect(await new Store({ database: db, maxMessages: 2 }).load("a")).toEqual(pair("new"));
    expect(await writer.load("a")).toEqual([]);
    expect(await new Store({ database: db, maxMessages: 0 }).load("a")).toEqual([]);
    expect(await new Store({ database: db, maxMessages: 10 }).load("a")).toEqual(messages);
    expect(await new Store({ database: db }).load("a")).toEqual(messages);
  });

  it("loads an empty zero-limit session without reading inherited array indices", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database(), maxMessages: 0 });
    const prior = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    let pending: Promise<Message[]>;
    try {
      Object.defineProperty(Array.prototype, "0", {
        configurable: true,
        get() { throw new Error("inherited-array-index"); }
      });
      pending = store.load("missing");
    } finally {
      if (prior) Object.defineProperty(Array.prototype, "0", prior);
      else Reflect.deleteProperty(Array.prototype, "0");
    }
    await expect(pending).resolves.toEqual([]);
  });

  it("rejects a sparse batch with an inherited message before any database writes", async () => {
    const Store = await storeClass();
    const db = database();
    const calls: string[] = [];
    const store = new Store({ database: instrument(db, (sql) => calls.push(sql)) });
    const messages = new Array<Message>(2);
    messages[0] = { role: "user", content: "own message" };
    const prior = Object.getOwnPropertyDescriptor(Array.prototype, "1");
    let pending: Promise<void>;
    try {
      Object.defineProperty(Array.prototype, "1", {
        configurable: true, writable: true,
        value: { role: "assistant", content: "inherited message" }
      });
      pending = store.append("a", messages);
    } finally {
      if (prior) Object.defineProperty(Array.prototype, "1", prior);
      else Reflect.deleteProperty(Array.prototype, "1");
    }
    await privateFailure(pending, "append", "corrupt_message");
    expect(calls).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
  });

  it("preserves leading assistant messages with no configured limit", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    const messages: Message[] = [{ role: "assistant", content: "retained" }, ...pair("question")];
    await store.append("a", messages);
    expect(await store.load("a")).toEqual(messages);
  });

  it("snapshots nested input before returning and returns fresh nested copies", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "original" }], metadata: { nested: { value: "kept" } } }];
    const snapshot = structuredClone(messages);
    const pending = store.append("a", messages);
    (messages[0]!.content as unknown[]).splice(0);
    messages.push(...pair("later"));
    await pending;
    const loaded = await store.load("a");
    expect(loaded).toEqual(snapshot);
    (loaded[0]!.content as unknown[]).splice(0);
    loaded[0]!.metadata!.nested = "mutated";
    loaded.push(...pair("reader only"));
    expect(await store.load("a")).toEqual(snapshot);
  });

  it("round trips tool calls, event content, metadata and optional message fields", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    const messages: Message[] = [
      { id: "m1", role: "developer", content: "instructions", name: "guide", createdAt: "2026-01-01T00:00:00.000Z" },
      { role: "assistant", content: [], toolCalls: [{ id: "c1", name: "search", arguments: { query: "value" }, providerMetadata: { signature: "opaque" } }] },
      { role: "tool", toolCallId: "c1", content: [{ type: "event", name: "found", payload: { count: 1 } }], metadata: { checked: true } }
    ];
    await store.append("a", messages);
    expect(await store.load("a")).toEqual(messages);
  });

  it("uses an existing custom table without issuing DDL when createTable is false", async () => {
    const Store = await storeClass();
    const db = database();
    db.exec('CREATE TABLE "MyMessages" (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, message TEXT NOT NULL)');
    const calls: string[] = [];
    const store = new Store({ database: instrument(db, (sql) => calls.push(sql)), table: "MyMessages", createTable: false });
    await store.append("a", pair("existing"));
    expect(await store.load("a")).toEqual(pair("existing"));
    expect(calls.some((sql) => sql.startsWith("CREATE"))).toBe(false);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'omega_thread_messages'").all()).toEqual([]);
  });

  it("refuses invalid table names and limits before accessing the database", async () => {
    const Store = await storeClass();
    const calls: string[] = [];
    const db = instrument(database(), (sql) => calls.push(sql));
    for (const table of ["", "1start", "bad-name", "two.parts", 'bad"name', "name\n", "a".repeat(64)]) {
      expect(() => new Store({ database: db, table })).toThrow(TypeError);
    }
    for (const maxMessages of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new Store({ database: db, maxMessages })).toThrow(RangeError);
    }
    expect(() => new Store({ database: db, table: "_" + "a".repeat(62), maxMessages: 0 })).not.toThrow();
    expect(calls).toEqual([]);
  });

  it("ignores inherited table and createTable options and refuses an inherited database handle", async () => {
    const Store = await storeClass();
    const db = database();
    const options = Object.assign(Object.create({ table: "unsafe-name", createTable: false }) as StoreOptions, { database: db });
    const store = new Store(options);
    await store.append("a", pair("own options"));
    expect(await store.load("a")).toEqual(pair("own options"));
    expect(() => new Store(Object.create({ database: db }) as StoreOptions)).toThrow(TypeError);
  });

  it.each(["{private-corrupt-payload", "null", "[]", "123", '{"role":"invalid","content":"private-corrupt-payload"}', '{"role":"user"}'])
    ("reports corrupt stored JSON without its payload (%s)", async (message) => {
      const Store = await storeClass();
      const db = database();
      const store = new Store({ database: db });
      await store.append("a", pair("valid"));
      db.prepare("UPDATE omega_thread_messages SET message = ? WHERE id = 1").run(message);
      await privateFailure(store.load("a"), "load", "corrupt_message", ["private-corrupt-payload"]);
    });

  it("rejects inherited row message fields without invoking their getters", async () => {
    const Store = await storeClass();
    let reads = 0;
    const row: unknown = Object.create({ get message() { reads++; return JSON.stringify(pair("inherited")[0]); } });
    const db: Database = { exec() {}, prepare() { return { run() {}, all() { return [row]; } }; } };
    await privateFailure(new Store({ database: db, createTable: false }).load("a"), "load", "corrupt_message");
    expect(reads).toBe(0);
  });

  it.each(["CREATE TABLE", "CREATE INDEX", "BEGIN", "prepare INSERT", "INSERT", "COMMIT", "prepare SELECT", "SELECT"])
    ("sanitizes database failures and permits retry after %s", async (prefix) => {
      const Store = await storeClass();
      const db = database();
      let failed = false;
      const sentinel = "private-database-error-payload";
      const failure = Object.assign(new Error(sentinel), { code: sentinel, detail: sentinel, parameters: [sentinel], cause: new Error(sentinel) });
      const wrapped = instrument(db, (sql) => {
        if (!failed && sql.startsWith(prefix)) { failed = true; throw failure; }
      });
      const store = new Store({ database: wrapped });
      const operation = prefix.startsWith("CREATE") ? "initialize" : prefix.includes("SELECT") ? "load" : "append";
      await privateFailure(operation === "load" ? store.load("private-session") : store.append("private-session", pair("private-input")), operation, "database_error", [sentinel, "private-session", "private-input"]);
      expect(failed).toBe(true);
      expect(await store.load("private-session")).toEqual([]);
      await store.append("private-session", pair("retry"));
      expect(await store.load("private-session")).toEqual(pair("retry"));
    });

  it("does not roll back a caller transaction when BEGIN fails", async () => {
    const Store = await storeClass();
    const db = database();
    const store = new Store({ database: db });
    await store.load("a");
    db.exec("BEGIN");
    db.prepare("INSERT INTO omega_thread_messages (session_id, message) VALUES (?, ?)").run(sessionKey("a"), JSON.stringify(pair("caller")[0]));
    await privateFailure(store.append("a", pair("store")), "append", "database_error");
    expect(await store.load("a")).toEqual([pair("caller")[0]]);
    db.exec("ROLLBACK");
    expect(await store.load("a")).toEqual([]);
  });

  it("sanitizes serialization failures before writing any part of a batch", async () => {
    const Store = await storeClass();
    const store = new Store({ database: database() });
    const message = { role: "user", get content(): string { throw new Error("private-getter-payload"); } } as Message;
    await privateFailure(store.append("a", [pair("first")[0]!, message]), "append", "corrupt_message", ["private-getter-payload"]);
    expect(await store.load("a")).toEqual([]);
  });

  it("does not invoke a message's inherited toJSON or persist inherited message fields", async () => {
    const Store = await storeClass();
    let reads = 0;
    const message = Object.assign(Object.create({ name: "inherited", toJSON() { reads++; throw new Error("private-prototype-payload"); } }) as Message, { role: "user", content: "own" });
    const store = new Store({ database: database() });
    await store.append("a", [message]);
    expect(await store.load("a")).toEqual([{ role: "user", content: "own" }]);
    expect(reads).toBe(0);
  });
});

describe("SQLite transcript edits", () => {
  it("limits reads but removes the exact raw suffix across append batches", async () => {
    const db = database();
    const store = new SqliteThreadStore({ database: db, maxMessages: 2 });
    const reader = new SqliteThreadStore({ database: db });
    const turns = [...pair("ember"), ...pair("moss")];
    await store.append("rowan", turns.slice(0, 2));
    await store.append("fern", pair("pond"));
    await store.append("rowan", turns.slice(2));
    expect(await store.load("rowan", { limit: 1 })).toEqual([]);
    expect(await store.load("rowan", { limit: 10 })).toEqual(turns.slice(-2));
    expect(await reader.load("rowan", { get limit(): number { throw new Error("getter called"); } })).toEqual(turns);
    expect(await store.popLast("rowan", 0)).toEqual([]);
    expect(await store.popLast("rowan", 3)).toEqual(turns.slice(1));
    expect(await reader.load("rowan")).toEqual(turns.slice(0, 1));
    expect(await store.popLast("rowan", Number.MAX_SAFE_INTEGER)).toEqual(turns.slice(0, 1));
    await store.clear("rowan");
    expect(await reader.load("fern")).toEqual(pair("pond"));
    await store.clear("fern");
    expect(await reader.load("fern")).toEqual([]);
  });

  it("does not lose the suffix if stored messages fail to decode", async () => {
    const db = database();
    const store = new SqliteThreadStore({ database: db });
    await store.append("rowan", pair("ember"));
    db.prepare("UPDATE omega_thread_messages SET message = ? WHERE id = 2").run("{corrupt-sentinel");
    await privateFailure(store.popLast("rowan", 2), "popLast", "corrupt_message", ["corrupt-sentinel"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM omega_thread_messages").get()).toMatchObject({ n: 2 });
  });
});
