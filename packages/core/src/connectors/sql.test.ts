import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  runAgent, ToolRegistry,
  type JsonObject, type ModelProvider, type ModelResponse, type ToolDefinition, type ToolExecutionContext
} from "../index.js";
import type { SqlQueryClient } from "./sql.js";

// Loaded dynamically so that, before the module exists, each test fails by name.
const sql = (await import("./sql.js").catch(() => ({}))) as Partial<typeof import("./sql.js")>;
const checkReadOnlySql = (...args: Parameters<typeof import("./sql.js").checkReadOnlySql>) => sql.checkReadOnlySql!(...args);
const createSqlTools = (...args: Parameters<typeof import("./sql.js").createSqlTools>) => sql.createSqlTools!(...args);
const SqlConnectorError = sql.SqlConnectorError ?? class MissingSqlConnectorError extends Error {};

const SECRET = "postgres://reader:s3cr3t-pw@db.internal:5432/app";

type Call = { text: string; values: unknown[] | undefined };

/** A recording Postgres-shaped client; `answer` decides each reply. */
function fakePg(answer: (text: string, values: unknown[] | undefined) => unknown = () => ({ rows: [] })) {
  const calls: Call[] = [];
  const client: SqlQueryClient = {
    async query(text, values) {
      calls.push({ text, values });
      return answer(text, values) as Awaited<ReturnType<SqlQueryClient["query"]>>;
    }
  };
  return { client, calls, connectionString: SECRET };
}

/** A node:sqlite database behind the structural client, as the docs adapter writes it. */
function sqliteClient(db: DatabaseSync): SqlQueryClient {
  return {
    async query(text, values = []) {
      const statement = db.prepare(text);
      const params = values as (string | number | null)[];
      if (statement.columns().length > 0) return { rows: statement.all(...params) as Record<string, unknown>[] };
      const info = statement.run(...params);
      return { rows: [], rowCount: Number(info.changes) };
    }
  };
}

function seeded(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT);
    INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.com'), ('Grace', 'grace@example.com');
    CREATE VIEW user_names AS SELECT name FROM users;`);
  return db;
}

const context = (signal?: AbortSignal) => ({ ...(signal === undefined ? {} : { signal }) }) as unknown as ToolExecutionContext;

function tool(tools: ToolDefinition[], suffix: string): ToolDefinition {
  const found = tools.find((candidate) => candidate.name.endsWith(suffix));
  if (found === undefined) throw new Error(`missing ${suffix}`);
  return found;
}

async function run(tools: ToolDefinition[], suffix: string, input: JsonObject, signal?: AbortSignal) {
  return tool(tools, suffix).execute(input, context(signal));
}

describe("createSqlTools: tool surface", () => {
  it("includes execute_statement by default and is read-only with allowWrites false: list tables, describe table and run query, each low risk", () => {
    expect(createSqlTools({ client: fakePg().client }).map((t) => t.name))
      .toEqual(["sql_list_tables", "sql_describe_table", "sql_run_query", "sql_execute_statement"]);
    const tools = createSqlTools({ client: fakePg().client, allowWrites: false });
    expect(tools.map((t) => t.name)).toEqual(["sql_list_tables", "sql_describe_table", "sql_run_query"]);
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(t.annotations?.destructive).toBeUndefined();
      expect(t.annotations?.auth?.length).toBeGreaterThan(0);
      expect(t.annotations?.dataClasses).toEqual(["database"]);
      expect(t.inputSchema.type).toBe("object");
    }
  });

  it("allowWrites adds execute_statement, destructive and high risk, with no approval opt-out", () => {
    const tools = createSqlTools({ client: fakePg().client, allowWrites: true });
    const write = tool(tools, "execute_statement");
    expect(write.name).toBe("sql_execute_statement");
    expect(write.annotations).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
    expect(write.annotations?.readOnly).toBeUndefined();
    expect(write.annotations?.approval?.mode).not.toBe("never");
  });

  it("takes a name prefix and ignores inherited options", () => {
    const options = Object.create({ allowWrites: false, namePrefix: "evil_" }) as { client: SqlQueryClient };
    options.client = fakePg().client;
    expect(createSqlTools(options).map((t) => t.name)).toEqual(["sql_list_tables", "sql_describe_table", "sql_run_query", "sql_execute_statement"]);
    expect(createSqlTools({ client: fakePg().client, namePrefix: "crm_" })[0]!.name).toBe("crm_list_tables");
  });

  it("rejects a client without a query method and invalid caps", () => {
    expect(() => createSqlTools({ client: {} as SqlQueryClient })).toThrow(TypeError);
    expect(() => createSqlTools({ client: fakePg().client, maxRows: 0 })).toThrow(RangeError);
    expect(() => createSqlTools({ client: fakePg().client, maxCellChars: -1 })).toThrow(RangeError);
    expect(() => createSqlTools({ client: fakePg().client, timeoutMs: Number.NaN })).toThrow(RangeError);
    expect(() => createSqlTools({ client: fakePg().client, dialect: "mysql" as "sqlite" })).toThrow(TypeError);
  });

  it("rejects a timeoutMs above 2,147,483,647, which setTimeout would fire after 1 ms", () => {
    expect(() => createSqlTools({ client: fakePg().client, timeoutMs: 2_147_483_648 })).toThrow(RangeError);
    expect(() => createSqlTools({ client: fakePg().client, timeoutMs: Number.MAX_SAFE_INTEGER })).toThrow(RangeError);
    expect(createSqlTools({ client: fakePg().client, timeoutMs: 2_147_483_647 })).toHaveLength(4);
  });
});

describe("createSqlTools: Postgres requests", () => {
  it("runs a query inside BEGIN READ ONLY and always rolls back", async () => {
    const pg = fakePg((text) => text.startsWith("SELECT")
      ? { rows: [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }], fields: [{ name: "id" }, { name: "name" }] }
      : { rows: [] });
    const tools = createSqlTools({ client: pg.client });
    const result = await run(tools, "run_query", { sql: "SELECT id, name FROM users ORDER BY id" });
    expect(pg.calls.map((c) => c.text)).toEqual([
      "BEGIN TRANSACTION READ ONLY", expect.stringMatching(/^SET LOCAL statement_timeout = [1-9][0-9]*$/), "SELECT id, name FROM users ORDER BY id", "ROLLBACK"
    ]);
    expect(result).toEqual({ columns: ["id", "name"], rows: [[1, "Ada"], [2, "Grace"]], rowCount: 2, truncated: false });
  });

  it("rolls back when the query fails", async () => {
    const pg = fakePg((text) => {
      if (text.startsWith("SELECT")) throw Object.assign(new Error(`relation missing on ${SECRET}`), { code: "42P01" });
      return { rows: [] };
    });
    const tools = createSqlTools({ client: pg.client });
    const error = await run(tools, "run_query", { sql: "SELECT * FROM nope" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SqlConnectorError);
    expect(error).toMatchObject({ code: "database_error", sqlState: "42P01" });
    expect(String((error as Error).message)).not.toContain("s3cr3t");
    expect(JSON.stringify(error)).not.toContain("s3cr3t");
    expect((error as Error).cause).toBeUndefined();
    expect(pg.calls.map((c) => c.text).at(-1)).toBe("ROLLBACK");
  });

  it("bounds the read on the server: SET LOCAL statement_timeout to the remaining milliseconds right after BEGIN", async () => {
    const pg = fakePg(() => ({ rows: [] }));
    await run(createSqlTools({ client: pg.client, timeoutMs: 5_000 }), "run_query", { sql: "SELECT 1" });
    expect(pg.calls[0]?.text).toBe("BEGIN TRANSACTION READ ONLY");
    const set = /^SET LOCAL statement_timeout = ([0-9]+)$/.exec(pg.calls[1]?.text ?? "");
    expect(set).not.toBeNull();
    const ms = Number(set![1]);
    expect(ms).toBeGreaterThanOrEqual(1);
    expect(ms).toBeLessThanOrEqual(5_000);
    expect(pg.calls.map((c) => c.text).slice(2)).toEqual(["SELECT 1", "ROLLBACK"]);
  });

  it("sends no statement_timeout when timeoutMs is 0", async () => {
    const pg = fakePg(() => ({ rows: [] }));
    await run(createSqlTools({ client: pg.client, timeoutMs: 0 }), "run_query", { sql: "SELECT 1" });
    expect(pg.calls.map((c) => c.text)).toEqual(["BEGIN TRANSACTION READ ONLY", "SELECT 1", "ROLLBACK"]);
  });

  it("reports only SQLSTATE-shaped codes, not errno names such as EPIPE", async () => {
    for (const [code, sqlState] of [["EPIPE", undefined], ["EPERM", undefined], ["42P01", "42P01"], ["XX000", "XX000"]] as const) {
      const pg = fakePg(() => { throw Object.assign(new Error("failed"), { code }); });
      const error = await run(createSqlTools({ client: pg.client, readOnlyTransaction: false }), "run_query", { sql: "SELECT 1" })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "database_error" });
      expect((error as { sqlState?: string }).sqlState).toBe(sqlState);
    }
  });

  it("readOnlyTransaction: false sends only the statement", async () => {
    const pg = fakePg(() => ({ rows: [{ n: 1 }] }));
    await run(createSqlTools({ client: pg.client, readOnlyTransaction: false }), "run_query", { sql: "SELECT 1 AS n" });
    expect(pg.calls.map((c) => c.text)).toEqual(["SELECT 1 AS n"]);
  });

  it("lists tables and describes one with bound parameters", async () => {
    const pg = fakePg((text) => text.includes("information_schema.tables")
      ? { rows: [{ table_schema: "public", table_name: "users", table_type: "BASE TABLE" }] }
      : { rows: [{ column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null }] });
    const tools = createSqlTools({ client: pg.client });
    expect(await run(tools, "list_tables", {})).toEqual({
      columns: ["table_schema", "table_name", "table_type"], rows: [["public", "users", "BASE TABLE"]], rowCount: 1, truncated: false
    });
    await run(tools, "describe_table", { table: "users" });
    expect(pg.calls.at(-1)?.values).toEqual(["public", "users"]);
    await run(tools, "describe_table", { table: "orders", schema: "sales" });
    expect(pg.calls.at(-1)?.values).toEqual(["sales", "orders"]);
    expect(pg.calls.every((c) => !c.text.includes("users") && !c.text.includes("orders"))).toBe(true);
  });

  it("serializes concurrent calls so each query keeps its own read-only transaction", async () => {
    const pg = fakePg(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { rows: [] };
    });
    const tools = createSqlTools({ client: pg.client });
    await Promise.all([
      run(tools, "run_query", { sql: "SELECT 1" }),
      run(tools, "run_query", { sql: "SELECT 2" })
    ]);
    expect(pg.calls.map((c) => c.text)).toEqual([
      "BEGIN TRANSACTION READ ONLY", expect.stringMatching(/^SET LOCAL statement_timeout = [1-9][0-9]*$/), "SELECT 1", "ROLLBACK",
      "BEGIN TRANSACTION READ ONLY", expect.stringMatching(/^SET LOCAL statement_timeout = [1-9][0-9]*$/), "SELECT 2", "ROLLBACK"
    ]);
  });

  it("caps rows and cell size, and makes cells JSON", async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      i, big: 10n ** 20n, at: new Date(Date.UTC(2026, 0, i + 1)), blob: new Uint8Array(3), text: "x".repeat(50), obj: { a: [1] }
    }));
    const pg = fakePg((text) => (text.startsWith("SELECT") ? { rows } : { rows: [] }));
    const tools = createSqlTools({ client: pg.client, maxRows: 2, maxCellChars: 10 });
    const result = await run(tools, "run_query", { sql: "SELECT * FROM t" }) as JsonObject;
    expect(result.columns).toEqual(["i", "big", "at", "blob", "text", "obj"]);
    expect(result.rowCount).toBe(5);
    expect(result.truncated).toBe(true);
    expect(result.rows).toEqual([
      [0, "1000000000…", "2026-01-01…", "<3 bytes>", "xxxxxxxxxx…", "{\"a\":[1]}"],
      [1, "1000000000…", "2026-01-02…", "<3 bytes>", "xxxxxxxxxx…", "{\"a\":[1]}"]
    ]);
  });

  it("times out a query that never settles, still rolling back", async () => {
    const pg = fakePg((text) => (text.startsWith("SELECT") ? new Promise(() => {}) : { rows: [] }));
    const tools = createSqlTools({ client: pg.client, timeoutMs: 20 });
    await expect(run(tools, "run_query", { sql: "SELECT pg_catalog.now()" })).rejects.toMatchObject({ code: "timeout" });
    expect(pg.calls.map((c) => c.text)).toContain("ROLLBACK");
  });

  it("reads PGlite's affectedRows as the changed-row count", async () => {
    const pg = fakePg(() => ({ rows: [], fields: [], affectedRows: 3 }));
    const tools = createSqlTools({ client: pg.client, allowWrites: true });
    expect(await run(tools, "execute_statement", { sql: "UPDATE t SET a = 1" }))
      .toEqual({ columns: [], rows: [], rowCount: 3, truncated: false });
  });

  it("counts the wait in the queue against the deadline and the signal", async () => {
    let release: () => void = () => {};
    const pg = fakePg((text) => (text === "SELECT 1" ? new Promise((resolve) => { release = () => resolve({ rows: [] }); }) : { rows: [] }));
    const tools = createSqlTools({ client: pg.client, readOnlyTransaction: false, timeoutMs: 0 });
    const first = run(tools, "run_query", { sql: "SELECT 1" });
    const controller = new AbortController();
    const second = run(tools, "run_query", { sql: "SELECT 2" }, controller.signal);
    controller.abort();
    await expect(second).rejects.toMatchObject({ code: "aborted" });
    release();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pg.calls.map((c) => c.text)).toEqual(["SELECT 1"]);
  });

  it("does not return a result once the signal aborted between BEGIN and the query", async () => {
    const controller = new AbortController();
    const pg = fakePg((text) => {
      if (text.startsWith("BEGIN")) queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return text === "SELECT 1" ? new Promise((resolve) => setTimeout(() => resolve({ rows: [{ a: 1 }] }), 20)) : { rows: [] };
    });
    await expect(run(createSqlTools({ client: pg.client }), "run_query", { sql: "SELECT 1" }, controller.signal))
      .rejects.toMatchObject({ code: "aborted" });
  });

  it("honours an aborted signal before calling the database", async () => {
    const pg = fakePg();
    const controller = new AbortController();
    controller.abort();
    await expect(run(createSqlTools({ client: pg.client }), "run_query", { sql: "SELECT 1" }, controller.signal))
      .rejects.toMatchObject({ code: "aborted" });
    expect(pg.calls).toEqual([]);
  });
});

describe("execute_statement refuses transaction control", () => {
  const control = [
    "BEGIN", "begin transaction read write", "START TRANSACTION", "COMMIT", "END", "ROLLBACK", "ABORT",
    "SAVEPOINT a", "RELEASE SAVEPOINT a", "PREPARE TRANSACTION 'x'",
    "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE", "SET TRANSACTION READ WRITE",
    "/* first */ commit;", "COMMIT PREPARED 'x'", "ROLLBACK TO SAVEPOINT a",
    "SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SET LOCAL TRANSACTION READ WRITE",
    "SET SESSION SESSION CHARACTERISTICS AS TRANSACTION READ WRITE",
    "SET LOCAL SESSION CHARACTERISTICS AS TRANSACTION READ WRITE"
  ];
  for (const statement of control) {
    it(`refuses ${JSON.stringify(statement)} before it reaches the database`, async () => {
      const pg = fakePg();
      const error = await run(createSqlTools({ client: pg.client, allowWrites: true }), "execute_statement", { sql: statement })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SqlConnectorError);
      expect(error).toMatchObject({ code: "invalid_statement" });
      expect(pg.calls).toEqual([]);
    });
  }

  it("still runs an ordinary SET, with or without SESSION or LOCAL", async () => {
    const pg = fakePg();
    const tools = createSqlTools({ client: pg.client, allowWrites: true });
    for (const statement of ["SET search_path TO app", "SET SESSION search_path TO app", "SET LOCAL work_mem = '64MB'"]) {
      await run(tools, "execute_statement", { sql: statement });
    }
    expect(pg.calls.map((c) => c.text)).toEqual(["SET search_path TO app", "SET SESSION search_path TO app", "SET LOCAL work_mem = '64MB'"]);
  });

  it("refuses SQLite BEGIN IMMEDIATE and END TRANSACTION, and keeps ordinary writes", async () => {
    const db = seeded();
    const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true });
    for (const statement of ["BEGIN IMMEDIATE", "END TRANSACTION"]) {
      await expect(run(tools, "execute_statement", { sql: statement })).rejects.toMatchObject({ code: "invalid_statement" });
    }
    // No transaction was left open: a fresh BEGIN would fail inside one.
    db.exec("BEGIN");
    db.exec("ROLLBACK");
    expect(await run(tools, "execute_statement", { sql: "DELETE FROM users WHERE name = 'Ada'" }))
      .toEqual({ columns: [], rows: [], rowCount: 1, truncated: false });
  });
});

describe("createSqlTools: SQLite through node:sqlite", () => {
  it("lists tables and views, describes a table and runs a query", async () => {
    const tools = createSqlTools({ client: sqliteClient(seeded()), dialect: "sqlite" });
    expect(await run(tools, "list_tables", {})).toEqual({
      columns: ["name", "type"], rows: [["user_names", "view"], ["users", "table"]], rowCount: 2, truncated: false
    });
    const described = await run(tools, "describe_table", { table: "users" }) as JsonObject;
    expect(described.columns).toEqual(["name", "type", "notnull", "dflt_value", "pk"]);
    expect((described.rows as unknown[][]).map((row) => row[0])).toEqual(["id", "name", "email"]);
    expect(await run(tools, "run_query", { sql: "SELECT name FROM users ORDER BY id;" })).toEqual({
      columns: ["name"], rows: [["Ada"], ["Grace"]], rowCount: 2, truncated: false
    });
  });

  it("execute_statement changes data only when allowWrites is set", async () => {
    const db = seeded();
    const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true });
    expect(await run(tools, "execute_statement", { sql: "UPDATE users SET email = NULL WHERE name = 'Ada'" }))
      .toEqual({ columns: [], rows: [], rowCount: 1, truncated: false });
    expect(db.prepare("SELECT email FROM users WHERE name = 'Ada'").get()).toEqual({ email: null });
    await expect(run(tools, "execute_statement", { sql: "DELETE FROM users; DROP TABLE users" }))
      .rejects.toMatchObject({ code: "invalid_statement" });
    expect(db.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 2 });
  });
});

describe("read-only mode rejects injection attempts", () => {
  const attacks: [string, string][] = [
    ["stacked statement", "SELECT 1; DROP TABLE users"],
    ["stacked after a line comment", "SELECT 1 -- harmless\n; DELETE FROM users"],
    ["stacked after a block comment", "SELECT 1 /* ok */; DELETE FROM users"],
    ["nested block comment that SQLite would close early", "SELECT 1 /* /* */ ; DELETE FROM users; -- */"],
    ["unterminated block comment", "SELECT 1 /* DELETE FROM users"],
    ["unterminated string", "SELECT 'abc"],
    ["backslash-escaped quote", "SELECT 'a\\'; DELETE FROM users; --'"],
    ["CTE with DELETE", "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone"],
    ["CTE with INSERT", "WITH x AS (INSERT INTO users (name) VALUES ('m') RETURNING id) SELECT id FROM x"],
    ["CTE with UPDATE", "with x as (update users set name = 'm' returning id) select * from x"],
    ["leading DML", "DELETE FROM users"],
    ["leading DDL", "DROP TABLE users"],
    ["transaction escape", "COMMIT; DELETE FROM users"],
    ["SELECT INTO", "SELECT * INTO stolen FROM users"],
    ["row locks", "SELECT * FROM users FOR UPDATE"],
    ["shared row locks", "SELECT * FROM users FOR SHARE"],
    ["no-key row locks", "SELECT * FROM users FOR NO KEY UPDATE"],
    ["INTO OUTFILE", "SELECT * FROM users INTO OUTFILE '/tmp/users.csv'"],
    ["INTO DUMPFILE", "SELECT name FROM users LIMIT 1 INTO DUMPFILE '/tmp/x'"],
    ["EXPLAIN ANALYZE runs the statement", "EXPLAIN ANALYZE DELETE FROM users"],
    ["EXPLAIN (ANALYZE)", "EXPLAIN (ANALYZE true) SELECT 1"],
    ["side-effecting function", "SELECT pg_terminate_backend(42)"],
    ["file read function", "SELECT pg_read_file('/etc/passwd')"],
    ["session setting", "SELECT set_config('role', 'admin', false)"],
    ["ATTACH", "ATTACH DATABASE '/tmp/x.db' AS x"],
    ["PRAGMA", "PRAGMA writable_schema = 1"],
    ["COPY", "COPY users TO PROGRAM 'curl evil'"],
    ["mixed-case keyword", "SeLeCt 1; dElEtE FROM users"],
    ["empty", "   -- nothing\n"],
    ["NUL byte", "SELECT 1\u0000; DELETE FROM users"],
    ["comment that Postgres reopens at /*/", "SELECT 1 /* /*/ ' */ */; COMMIT; DELETE FROM t; -- '"],
    ["line comment that Postgres ends at a carriage return", "SELECT 1 --\r; COMMIT; DELETE FROM t"],
    ["quoted function name", "SELECT \"pg_read_file\"('/etc/passwd')"],
    ["schema-qualified quoted function name", "SELECT pg_catalog.\"pg_terminate_backend\"(1234)"],
    ["quoted table function", "SELECT * FROM \"dblink_exec\"('dbname=app', 'DELETE FROM t')"],
    ["SQL run from a string by query_to_xml", "SELECT query_to_xml('select pg_terminate_backend(1)', true, false, '')"],
    ["shared session advisory lock", "SELECT pg_advisory_lock_shared(1)"],
    ["directory listing", "SELECT pg_ls_waldir()"],
    ["sequence change", "SELECT setval('s', 1)"],
    ["non-ASCII before an E-string", "SELECT \u00e9E'\\'; DELETE FROM t; --'"],
    ["non-ASCII whitespace", "SELECT\u00a01"],
    ["backtick in Postgres", "SELECT `x`"]
  ];

  for (const [name, sql] of attacks) {
    it(`rejects ${name}`, async () => {
      expect(checkReadOnlySql(sql, "postgres").ok).toBe(false);
      const pg = fakePg();
      const error = await run(createSqlTools({ client: pg.client }), "run_query", { sql }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SqlConnectorError);
      expect(error).toMatchObject({ code: "read_only_violation" });
      expect(pg.calls).toEqual([]);
    });
  }

  // Functions that run a SQL-text argument (the scanner skips string contents) or act on the server.
  const sqlTextAndServer: [string, string][] = [
    ["ts_stat running dollar-quoted SQL",
      "SELECT * FROM ts_stat($$SELECT pg_terminate_backend(pid)::text::tsvector FROM pg_stat_activity$$)"],
    ["ts_rewrite running SQL", "SELECT ts_rewrite('a'::tsquery, 'SELECT t, s FROM aliases')"],
    ["crosstab", "SELECT * FROM crosstab('SELECT 1, 2, 3') AS ct(a int, b int)"],
    ["crosstab2", "SELECT * FROM crosstab2('SELECT 1, 2, 3')"],
    ["crosstab_hash", "SELECT * FROM crosstab_hash('SELECT 1', 'SELECT 2') AS ct(a int)"],
    ["connectby", "SELECT * FROM connectby('t', 'id', 'parent', '1', 0) AS c(id text, parent text, level int)"],
    ["query_to_xml_and_xmlschema", "SELECT query_to_xml_and_xmlschema('SELECT 1', true, false, '')"],
    ["query_to_xmlschema", "SELECT query_to_xmlschema('SELECT 1', true, false, '')"],
    ["cursor_to_xml", "SELECT cursor_to_xml('c', 1, true, false, '')"],
    ["table_to_xml", "SELECT table_to_xml('users', true, false, '')"],
    ["table_to_xml_and_xmlschema", "SELECT table_to_xml_and_xmlschema('users', true, false, '')"],
    ["dblink_open", "SELECT dblink_open('c', 'SELECT 1')"],
    ["dblink_get_result", "SELECT * FROM dblink_get_result('c') AS t(a int)"],
    ["pg_backup_start", "SELECT pg_backup_start('x')"],
    ["pg_start_backup", "SELECT pg_start_backup('x')"],
    ["pg_stop_backup", "SELECT pg_stop_backup()"],
    ["pg_wal_replay_pause", "SELECT pg_wal_replay_pause()"],
    ["pg_wal_replay_resume", "SELECT pg_wal_replay_resume()"],
    ["pg_log_backend_memory_contexts", "SELECT pg_log_backend_memory_contexts(42)"],
    ["pg_file_write", "SELECT pg_file_write('/tmp/x', 'y', false)"],
    ["xpath_table, which runs SQL built from its arguments", "SELECT * FROM xpath_table('id', 'doc', 'docs', '/a', 'true') AS t(id int, a text)"],
    ["a Unicode-escaped function name with UESCAPE", "SELECT * FROM U&\"ts_stat\" UESCAPE '!' ('select v from t')"],
    ["query_to_xml named with UESCAPE", "SELECT U&\"query_to_xml\" UESCAPE '!' ('select 1', true, true, '')"]
  ];
  for (const [name, sql] of sqlTextAndServer) {
    it(`rejects ${name}`, async () => {
      expect(checkReadOnlySql(sql, "postgres").ok).toBe(false);
      const pg = fakePg();
      const error = await run(createSqlTools({ client: pg.client }), "run_query", { sql }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "read_only_violation" });
      expect(pg.calls).toEqual([]);
    });
  }

  it("rejects a quoted function name in SQLite, which resolves [name] and `name` as functions", () => {
    for (const sql of ["SELECT \"load_extension\"('/tmp/x')", "SELECT [load_extension]('/tmp/x')", "SELECT `abs`(-1)"]) {
      expect(checkReadOnlySql(sql, "sqlite").ok).toBe(false);
    }
    expect(checkReadOnlySql("SELECT \"name\", [type] FROM `users`", "sqlite")).toEqual({ ok: true });
  });

  it("ends a SQLite line comment only at a line feed", () => {
    expect(checkReadOnlySql("SELECT 1 -- \r ' \n; DELETE FROM users; '", "sqlite").ok).toBe(false);
  });

  it("rejects dollar quoting in SQLite, where it is not a string", () => {
    expect(checkReadOnlySql("SELECT $a$ ; DELETE FROM users; $a$", "sqlite").ok).toBe(false);
    expect(checkReadOnlySql("SELECT $a$ ; DELETE FROM users; $a$", "postgres").ok).toBe(true);
  });

  it("leaves a real SQLite table intact under every attack", async () => {
    const db = seeded();
    const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite" });
    for (const [, sql] of attacks) await run(tools, "run_query", { sql }).catch(() => undefined);
    expect(db.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 2 });
  });

  const allowed = [
    "SELECT 1",
    "SELECT 1;",
    "select name from users where name = 'x; DROP TABLE users' -- DELETE\n",
    "SELECT \"delete\", \"update\" FROM \"insert\" /* DROP TABLE users; */",
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT i FROM n",
    "EXPLAIN SELECT * FROM users",
    "SELECT replace(name, 'a', 'b'), CASE WHEN id > 1 THEN 'x' END FROM users",
    "SELECT E'it\\'s' AS quoted",
    "SELECT $$; DELETE FROM users;$$ AS body"
  ];
  for (const sql of allowed) {
    it(`accepts ${JSON.stringify(sql)}`, () => {
      expect(checkReadOnlySql(sql, "postgres")).toEqual({ ok: true });
    });
  }
});

describe("createSqlTools in a governed run", () => {
  function oneCall(name: string, args: JsonObject): ModelProvider[] {
    let turn = 0;
    return [{
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
      }
    }];
  }
  const agent = { name: "Db", instructions: "Use the database.", model: "scripted" };
  const write = { sql: "DELETE FROM users WHERE name = 'Ada'" };

  it("refuses a write when no approveTool handler is configured", async () => {
    const db = seeded();
    const registry = new ToolRegistry();
    for (const t of createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true })) registry.register(t);
    const out = await runAgent(agent, "go", { providers: oneCall("sql_execute_statement", write), tools: registry });
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(db.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 2 });
  });

  it("runs the write once the handler approves it, and never asks for reads", async () => {
    const db = seeded();
    const registry = new ToolRegistry();
    for (const t of createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true })) registry.register(t);
    const asked: string[] = [];
    const out = await runAgent(agent, "go", {
      providers: oneCall("sql_execute_statement", write),
      tools: registry,
      approveTool: (request) => {
        asked.push(request.toolName);
        return { approved: true, reason: "operator allows" };
      }
    });
    expect(asked).toEqual(["sql_execute_statement"]);
    expect(out.toolResults[0]?.ok).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 1 });

    const readAsked: string[] = [];
    const read = await runAgent(agent, "go", {
      providers: oneCall("sql_run_query", { sql: "SELECT count(*) AS n FROM users" }),
      tools: registry,
      approveTool: (request) => {
        readAsked.push(request.toolName);
        return { approved: false };
      }
    });
    expect(readAsked).toEqual([]);
    expect(read.toolResults[0]?.ok).toBe(true);
    expect(read.toolResults[0]?.content).toEqual({ columns: ["n"], rows: [[1]], rowCount: 1, truncated: false });
  });
});

describe("createSqlTools: switches take booleans only", () => {
  it("refuses a non-boolean allowWrites such as \"false\" or \"off\", so a string cannot leave writes on", () => {
    for (const value of ["false", "off", "FALSE", " 0", 0, null]) {
      expect(() => createSqlTools({ client: fakePg().client, allowWrites: value as never }), String(value)).toThrow(TypeError);
    }
  });
});
