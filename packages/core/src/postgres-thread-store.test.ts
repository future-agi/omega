import { describe, expect, it } from "vitest";
import { PostgresThreadStore } from "./postgres-thread-store.js";
import type { ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

interface QueryClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
interface StoreOptions {
  client: QueryClient;
  schema?: string;
  table?: string;
  createTable?: boolean;
  maxMessages?: number;
}

// Resolve inside each test so the tests-only tree reports named RED failures, not a collection error.
async function storeClass(): Promise<new (options: StoreOptions) => ThreadStore> {
  const modulePath = "./postgres-thread-store.js";
  const loaded: unknown = await import(modulePath);
  if (typeof loaded !== "object" || loaded === null || !("PostgresThreadStore" in loaded) ||
      typeof loaded.PostgresThreadStore !== "function") {
    throw new Error("Expected the PostgresThreadStore export");
  }
  return loaded.PostgresThreadStore as new (options: StoreOptions) => ThreadStore;
}

async function expectPrivateFailure(
  pending: Promise<unknown>,
  message: string,
  code: "database_error" | "corrupt_message",
  sentinels: readonly string[],
  sqlState?: string
): Promise<void> {
  const error: unknown = await pending.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error("Expected a rejected error");
  const modulePath = "./postgres-thread-store.js";
  const loaded: unknown = await import(modulePath);
  if (typeof loaded !== "object" || loaded === null || !("PostgresThreadStoreError" in loaded) ||
      typeof loaded.PostgresThreadStoreError !== "function") {
    throw new Error("Expected the PostgresThreadStoreError export");
  }
  expect(error).toBeInstanceOf(loaded.PostgresThreadStoreError);
  expect(error.message).toBe(message);
  expect(error).toMatchObject({ name: "PostgresThreadStoreError", code });
  expect("sqlState" in error ? error.sqlState : undefined).toBe(sqlState);
  const cause = "cause" in error ? error.cause : undefined;
  expect(cause).toBeUndefined();
  for (const field of ["cause", "detail", "where", "parameters"]) expect(error).not.toHaveProperty(field);
  for (const exposed of [String(error), error.message, JSON.stringify(error), String(cause), error.stack ?? ""]) {
    for (const sentinel of sentinels) expect(exposed).not.toContain(sentinel);
  }
}

const pair = (input: string): Message[] => [
  { role: "user", content: input },
  { role: "assistant", content: `Answer to ${input}` }
];

class FakeClient implements QueryClient {
  readonly calls: { text: string; values: unknown[] }[] = [];
  readonly rows: { id: number; sessionId: unknown; message: unknown }[] = [];
  failOncePrefix: string | undefined;
  stringMessages = false;
  private nextId = 1;

  async query(text: string, values: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, values: [...values] });
    if (this.failOncePrefix && text.startsWith(this.failOncePrefix)) {
      this.failOncePrefix = undefined;
      throw new Error("database unavailable");
    }
    if (text.startsWith("CREATE TABLE") || text.startsWith("CREATE INDEX")) return { rows: [] };
    if (text.startsWith("INSERT")) {
      const messages = values.slice(1).map((value): unknown => JSON.parse(String(value)));
      this.rows.push(...messages.map((message) => ({ id: this.nextId++, sessionId: values[0], message })));
      return { rows: [] };
    }
    if (text.startsWith("SELECT")) {
      let selected = this.rows.filter((row) => row.sessionId === values[0]).sort((a, b) => a.id - b.id);
      if (text.endsWith('ORDER BY "id" DESC LIMIT $2')) selected = selected.reverse().slice(0, Number(values[1]));
      return { rows: selected.map((row) => ({ message: this.stringMessages ? JSON.stringify(row.message) : row.message })) };
    }
    throw new Error(`Unexpected query: ${text}`);
  }
}

describe("PostgresThreadStore", () => {
  it("creates the table once and quotes identifiers", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client, schema: "Tenant_A", table: "Messages" });
    expect(client.calls).toEqual([]);
    await store.append("a", pair("first"));
    await store.load("a");
    await store.append("a", pair("second"));
    const ddl = client.calls.filter(({ text }) => text.startsWith("CREATE"));
    expect(ddl).toHaveLength(2);
    expect(ddl[0]?.text).toBe('CREATE TABLE IF NOT EXISTS "Tenant_A"."Messages" ("id" bigserial PRIMARY KEY, "session_id" text NOT NULL, "message" jsonb NOT NULL)');
    expect(ddl[1]?.text).toMatch(/^CREATE INDEX IF NOT EXISTS "[A-Za-z_][A-Za-z0-9_]{0,62}" ON "Tenant_A"\."Messages" \("session_id", "id"\)$/);
    expect(ddl.map(({ values }) => values)).toEqual([[], []]);
  });

  it("rejects unsafe names and a bad maxMessages before any query", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    for (const name of ["", "1start", "bad-name", "two.parts", 'bad"name', "a".repeat(64)]) {
      expect(() => new Store({ client, schema: name })).toThrow();
      expect(() => new Store({ client, table: name })).toThrow();
    }
    for (const maxMessages of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new Store({ client, maxMessages })).toThrow(RangeError);
    }
    expect(() => new Store({ client, schema: "_schema", table: "a".repeat(63), maxMessages: 0 })).not.toThrow();
    expect(client.calls).toEqual([]);
  });

  it("rejects unpaired session ID surrogates before any query, even for no-ops", async () => {
    const client = new FakeClient();
    const store = new PostgresThreadStore({ client });
    const error = new TypeError("sessionId must be a well-formed Unicode string");
    for (const id of ["private-\ud800", "\udfff-private"]) {
      await expect(store.load(id)).rejects.toThrow(error);
      await expect(store.append(id, pair("private"))).rejects.toThrow(error);
      await expect(store.append(id, [])).rejects.toThrow(error);
      await expect(store.popLast(id, 1)).rejects.toThrow(error);
      await expect(store.popLast(id, 0)).rejects.toThrow(error);
      await expect(store.clear(id)).rejects.toThrow(error);
    }
    expect(client.calls).toEqual([]);
  });

  it("preserves valid astral and replacement characters in session IDs", async () => {
    const client = new FakeClient();
    const store = new PostgresThreadStore({ client, createTable: false });
    const ids = ["\u{10000}", "�"];
    for (const id of ids) await store.append(id, pair(id));
    expect(client.calls.map(call => call.values[0])).toEqual(ids);
  });

  it("appends one batch in a single parameterized INSERT", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client });
    const session = "session'with-quotes";
    const messages: { role: Message["role"]; content: string }[] = [
      { role: "user", content: "content ' stays data" },
      { role: "assistant", content: "Answer to content ' stays data" }
    ];
    const snapshot = structuredClone(messages);
    const pending = store.append(session, messages);
    messages[0]!.content = "changed before initialization completes";
    await pending;
    const inserts = client.calls.filter(({ text }) => text.startsWith("INSERT"));
    expect(inserts).toEqual([{
      text: 'INSERT INTO "public"."omega_thread_messages" ("session_id", "message") VALUES ($1, $2::jsonb), ($1, $3::jsonb)',
      values: [session, ...snapshot.map((message) => JSON.stringify(message))]
    }]);
    expect(await store.load(session)).toEqual(snapshot);
  });

  it("skips the query for an empty batch", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    await new Store({ client }).append("a", []);
    expect(client.calls).toEqual([]);
  });

  it("loads a session's messages oldest first and never another session's", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client });
    await store.append("a", pair("first"));
    await store.append("b", pair("other"));
    await store.append("a", pair("second"));
    client.rows.reverse();
    expect(await store.load("a")).toEqual([...pair("first"), ...pair("second")]);
    expect(client.calls.at(-1)).toEqual({
      text: 'SELECT "message" FROM "public"."omega_thread_messages" WHERE "session_id" = $1 ORDER BY "id"',
      values: ["a"]
    });
    expect(await store.load("b")).toEqual(pair("other"));
    expect(await store.load("missing")).toEqual([]);
  });

  it("keeps only the newest maxMessages and drops a leading assistant message", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const writer = new Store({ client });
    await writer.append("a", [...pair("old"), { role: "assistant", content: "extra reply" }, ...pair("new")]);
    const reader = new Store({ client, maxMessages: 4 });
    expect(await reader.load("a")).toEqual(pair("new"));
    expect(client.calls.at(-1)).toEqual({
      text: 'SELECT "message" FROM "public"."omega_thread_messages" WHERE "session_id" = $1 ORDER BY "id" DESC LIMIT $2',
      values: ["a", 4]
    });
    expect(await new Store({ client, maxMessages: 1 }).load("a")).toEqual([]);
    expect(await writer.load("a")).toHaveLength(5);
  });

  it("returns copies, so mutating a loaded message changes nothing stored", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client });
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "original" }] }];
    await store.append("a", messages);
    const loaded = await store.load("a");
    expect(loaded[0]).not.toBe(client.rows[0]?.message);
    const content = loaded[0]!.content;
    if (!Array.isArray(content)) throw new Error("Expected content parts");
    content.splice(0, 1);
    loaded.push(...pair("local only"));
    expect(await store.load("a")).toEqual(messages);
  });

  it("parses string JSON message values", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    client.stringMessages = true;
    const store = new Store({ client });
    await store.append("a", pair("text response"));
    expect(await store.load("a")).toEqual(pair("text response"));
  });

  it("returns no messages for maxMessages zero", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    await new Store({ client }).append("a", pair("stored"));
    expect(await new Store({ client, maxMessages: 0 }).load("a")).toEqual([]);
    expect(client.calls.at(-1)?.values).toEqual(["a", 0]);
  });

  it("preserves leading assistant messages without a limit", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client });
    const messages: Message[] = [{ role: "assistant", content: "retained" }, ...pair("question")];
    await store.append("a", messages);
    expect(await store.load("a")).toEqual(messages);
  });

  it("does not create tables or indexes when createTable is false", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client, createTable: false });
    await store.append("a", pair("existing table"));
    expect(await store.load("a")).toEqual(pair("existing table"));
    expect(client.calls.map(({ text }) => text.split(" ")[0])).toEqual(["INSERT", "SELECT"]);
  });

  it("shares initialization across concurrent calls", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    const store = new Store({ client });
    await Promise.all([store.append("a", pair("first")), store.load("b"), store.append("c", pair("third"))]);
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE TABLE"))).toHaveLength(1);
    expect(client.calls.filter(({ text }) => text.startsWith("CREATE INDEX"))).toHaveLength(1);
  });

  it("database errors are replaced by a fixed message without private data", async () => {
    const Store = await storeClass();
    const session = "private-session-sentinel";
    const content = "private-message-sentinel";
    const sentinels = [session, content];
    for (const prefix of ["CREATE TABLE", "CREATE INDEX", "INSERT", "SELECT"]) {
      const failure = Object.assign(new Error(`${session}: ${content}`), {
        code: "23505", detail: `${session}: ${content}`, where: `${content}: ${session}`,
        parameters: [session, content]
      });
      const backing = new FakeClient();
      let failed = false;
      const client: QueryClient = { query: async (text, values) => {
        if (!failed && text.startsWith(prefix)) {
          failed = true;
          throw failure;
        }
        return backing.query(text, values);
      } };
      const store = new Store({ client });
      const pending = prefix === "SELECT" ? store.load(session) : store.append(session, pair(content));
      const operation = prefix.startsWith("CREATE") ? "initialize" : prefix === "INSERT" ? "append" : "load";
      await expectPrivateFailure(pending, `Thread store ${operation} failed.`, "database_error", sentinels, "23505");
      expect(failed).toBe(true);
      expect(backing.rows).toEqual([]);
      await store.append(session, pair("retry"));
      expect(await store.load(session)).toEqual(pair("retry"));
    }
    const inherited: unknown = Object.create({ code: "23505", message: session });
    const accessor = Object.defineProperty(new Error(session), "code", { get() { throw new Error(content); } });
    for (const failure of [
      ...["lower", 23505, "23505\n", session].map((code) => Object.assign(new Error(content), { code })),
      inherited, accessor, session
    ]) {
      const client: QueryClient = { query: async () => { throw failure; } };
      const store = new Store({ client, createTable: false });
      await expectPrivateFailure(store.load(session), "Thread store load failed.", "database_error", sentinels);
    }
  });

  it("a corrupt stored message fails load with a fixed message", async () => {
    const Store = await storeClass();
    const sentinel = "private-corrupt-message-sentinel";
    for (const message of [`{not json ${sentinel}`, { role: "user", content: () => sentinel }]) {
      const client = new FakeClient();
      client.rows.push({ id: 1, sessionId: "a", message });
      const store = new Store({ client, createTable: false });
      await expectPrivateFailure(store.load("a"), "Thread store load failed.", "corrupt_message", [sentinel]);
    }
  });

  it.each(["CREATE TABLE", "CREATE INDEX"])("retries initialization after a failed %s", async (prefix) => {
    const Store = await storeClass();
    const client = new FakeClient();
    client.failOncePrefix = prefix;
    const store = new Store({ client });
    await expect(store.append("a", pair("failed"))).rejects.toThrow();
    expect(client.rows).toEqual([]);
    await store.append("a", pair("retry"));
    expect(await store.load("a")).toEqual(pair("retry"));
    expect(client.calls.filter(({ text }) => text.startsWith(prefix))).toHaveLength(2);
  });

  it("propagates insert errors without partially appending a batch", async () => {
    const Store = await storeClass();
    const client = new FakeClient();
    client.failOncePrefix = "INSERT";
    const store = new Store({ client });
    await expect(store.append("a", pair("failed"))).rejects.toThrow();
    expect(await store.load("a")).toEqual([]);
  });
});

// A PGlite database boots in 2 to 5 seconds on a loaded machine, past the default 5 second test timeout.
const PGLITE_TIMEOUT_MS = 30_000;

interface TestDatabase extends QueryClient {
  close(): Promise<void>;
}

async function withDatabase(run: (client: QueryClient) => Promise<void>): Promise<void> {
  const loaded: unknown = await import(process.env.OMEGA_TEST_PGLITE!);
  if (typeof loaded !== "object" || loaded === null || !("PGlite" in loaded) || typeof loaded.PGlite !== "function") {
    throw new Error("Expected a PGlite constructor");
  }
  const Database = loaded.PGlite as new () => TestDatabase;
  const database = new Database();
  const client: QueryClient = { query: async (text, values) => {
    const result = await database.query(text, values);
    return { rows: result.rows };
  } };
  try {
    await run(client);
  } finally {
    await database.close();
  }
}

describe.skipIf(!process.env.OMEGA_TEST_PGLITE)("against real PostgreSQL (PGlite)", () => {
  it("round trips messages across two store instances sharing one database", { timeout: PGLITE_TIMEOUT_MS }, async () => {
    const Store = await storeClass();
    await withDatabase(async (client) => {
      const writer = new Store({ client });
      const reader = new Store({ client });
      await writer.append("a", pair("first"));
      await reader.append("a", pair("second"));
      expect(await reader.load("a")).toEqual([...pair("first"), ...pair("second")]);
      expect(await writer.load("a")).toEqual([...pair("first"), ...pair("second")]);
    });
  });

  it("limits real rows to the newest maxMessages and drops leading assistant messages", { timeout: PGLITE_TIMEOUT_MS }, async () => {
    const Store = await storeClass();
    await withDatabase(async (client) => {
      await new Store({ client }).append("a", [...pair("old"), ...pair("new")]);
      expect(await new Store({ client, maxMessages: 3 }).load("a")).toEqual(pair("new"));
      expect(await new Store({ client, maxMessages: 0 }).load("a")).toEqual([]);
    });
  });

  it("isolates two sessions on real rows", { timeout: PGLITE_TIMEOUT_MS }, async () => {
    const Store = await storeClass();
    await withDatabase(async (client) => {
      const store = new Store({ client });
      await store.append("a", pair("first"));
      await store.append("b", pair("other"));
      await store.append("a", pair("last"));
      expect(await store.load("a")).toEqual([...pair("first"), ...pair("last")]);
      expect(await store.load("b")).toEqual(pair("other"));
      expect(await store.load("missing")).toEqual([]);
    });
  });
});

describe("PostgreSQL transcript edits", () => {
  it("bounds reads, validates counts before I/O and ignores accessor limits", async () => {
    const client = new FakeClient();
    const store = new PostgresThreadStore({ client, createTable: false, maxMessages: 3 });
    await store.append("rowan", [...pair("ember"), ...pair("moss")]);
    expect(await store.load("rowan", { limit: 1 })).toEqual([]);
    await store.load("rowan", { get limit(): number { throw new Error("getter called"); } });
    expect(client.calls.at(-1)?.values).toEqual(["rowan", 3]);
    await store.load("rowan", { limit: 4 });
    expect(client.calls.at(-1)?.values).toEqual(["rowan", 3]);
    const count = client.calls.length;
    for (const n of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(store.popLast("rowan", n)).rejects.toThrow(RangeError);
      await expect(store.load("rowan", { limit: n })).rejects.toThrow(RangeError);
    }
    expect(await store.popLast("rowan", 0)).toEqual([]);
    expect(client.calls).toHaveLength(count);
  });

  it("selects and deletes the suffix in one bound statement and scopes clear", async () => {
    const queries: { text: string; values?: unknown[] }[] = [];
    const removed = [pair("ember")[1]!, ...pair("moss")];
    const client: QueryClient = { async query(text, values) {
      queries.push({ text, values });
      return { rows: removed.map(message => ({ message: JSON.stringify(message) })) };
    } };
    const store = new PostgresThreadStore({ client, maxMessages: 1, createTable: false });
    const session = "rowan's-session";
    expect(await store.popLast(session, 3)).toEqual(removed);
    await store.clear(session);
    expect(queries).toHaveLength(2);
    expect(queries[0]?.values).toEqual([session, 3]);
    expect(queries[0]?.text).toMatch(/ORDER BY "id" DESC LIMIT \$2/i);
    expect(queries[0]?.text).toMatch(/DELETE FROM/i);
    expect(queries[0]?.text).toMatch(/RETURNING/i);
    expect(queries[0]?.text).toMatch(/ORDER BY "id"(?: ASC)?$/i);
    expect(queries[1]?.values).toEqual([session]);
    expect(queries[1]?.text).toMatch(/DELETE FROM .* WHERE "session_id" = \$1/i);
    expect(queries.every(q => !q.text.includes(session))).toBe(true);
  });

  it.skipIf(!process.env.OMEGA_TEST_PGLITE)("keeps the entire suffix when a stored message is not a JSONB object", { timeout: PGLITE_TIMEOUT_MS }, async () => {
    await withDatabase(async client => {
      const store = new PostgresThreadStore({ client });
      const session = "private-session-sentinel";
      const secret = "private-message-sentinel";
      const snapshot = async () => (await client.query(
        'SELECT id, session_id, message::text FROM omega_thread_messages ORDER BY id'
      )).rows;
      for (const invalid of [secret, JSON.stringify(pair(secret)[0]), [], null, 42, false]) {
        await store.clear(session);
        await store.append(session, pair("prefix"));
        await client.query('INSERT INTO omega_thread_messages (session_id, message) VALUES ($1, $2::jsonb)',
          [session, JSON.stringify(invalid)]);
        await store.append(session, pair("suffix"));
        const before = await snapshot();
        await expectPrivateFailure(store.popLast(session, 3), "Thread store popLast failed.", "corrupt_message", [session, secret]);
        expect(await snapshot()).toEqual(before);
        // A corrupt row outside the chosen suffix must not prevent a valid pop.
        expect(await store.popLast(session, 2)).toEqual(pair("suffix"));
        expect(await snapshot()).toEqual(before.slice(0, -2));
      }
    });
  });

  it.skipIf(!process.env.OMEGA_TEST_PGLITE)("persists edits in real PostgreSQL and isolates sessions", { timeout: PGLITE_TIMEOUT_MS }, async () => {
    await withDatabase(async client => {
      const store = new PostgresThreadStore({ client, maxMessages: 1 });
      const reader = new PostgresThreadStore({ client });
      const turns = [...pair("ember"), ...pair("moss")];
      await store.append("rowan", turns);
      await store.append("fern", pair("pond"));
      expect(await store.popLast("rowan", 3)).toEqual(turns.slice(1));
      expect(await reader.load("rowan")).toEqual(turns.slice(0, 1));
      await store.clear("rowan");
      await store.clear("rowan");
      expect(await reader.load("rowan")).toEqual([]);
      expect(await reader.load("fern")).toEqual(pair("pond"));
    });
  });
});
