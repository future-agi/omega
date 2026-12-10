import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlQueryClient } from "./connectors/sql.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ModelRequest } from "./types.js";

// Loaded dynamically so that, before the module exists, each test fails by name.
const mod = (await import("./sql-question-answering.js").catch(() => ({}))) as Partial<typeof import("./sql-question-answering.js")>;
const createSqlQuestionAnswerer = (...args: Parameters<typeof import("./sql-question-answering.js").createSqlQuestionAnswerer>) =>
  mod.createSqlQuestionAnswerer!(...args);
const SqlQuestionError = mod.SqlQuestionError ?? class MissingSqlQuestionError extends Error {};

/** A node:sqlite database behind the structural client, recording every statement it runs. */
function sqliteClient(db: DatabaseSync) {
  const statements: string[] = [];
  const client: SqlQueryClient = {
    async query(text, values = []) {
      statements.push(text);
      const statement = db.prepare(text);
      const params = values as (string | number | null)[];
      if (statement.columns().length > 0) return { rows: statement.all(...params) as Record<string, unknown>[] };
      const info = statement.run(...params);
      return { rows: [], rowCount: Number(info.changes) };
    }
  };
  return { client, statements };
}

// Row values that must never appear in an error message.
const SECRET_EMAIL = "grace-private@example.com";

function seeded(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, country TEXT);
    INSERT INTO customers (name, email, country) VALUES
      ('Ada', 'ada@example.com', 'UK'), ('Grace', '${SECRET_EMAIL}', 'US'), ('Linus', 'linus@example.com', 'FI');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, total REAL NOT NULL);
    INSERT INTO orders (customer_id, total) VALUES (1, 10.5), (1, 4.5), (2, 99), (3, 1);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, secret TEXT);
    INSERT INTO audit_log (secret) VALUES ('do-not-show');`);
  return db;
}

const count = (db: DatabaseSync, table: string) =>
  Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

const promptOf = (request: ModelRequest | undefined) =>
  (request?.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");

describe("createSqlQuestionAnswerer: question in, grounded answer out", () => {
  it("writes the SQL, runs it read-only and answers from the rows", async () => {
    const db = seeded();
    const { client } = sqliteClient(db);
    const model = scriptedModel({
      turns: [
        { content: "SELECT name FROM customers WHERE country = 'UK'", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } },
        { content: "Ada is the only customer in the UK.", usage: { inputTokens: 50, outputTokens: 8, totalTokens: 58 } }
      ]
    });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model });
    const result = await qa.ask("Which customers are in the UK?");
    expect(result.sql).toBe("SELECT name FROM customers WHERE country = 'UK'");
    expect(result.columns).toEqual(["name"]);
    expect(result.rows).toEqual([["Ada"]]);
    expect(result.truncated).toBe(false);
    expect(result.answer).toBe("Ada is the only customer in the UK.");
    expect(result.attempts).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 150, outputTokens: 18, totalTokens: 168 });
    // The SQL prompt names the dialect, the schema and the question; it calls no tools.
    const sqlPrompt = promptOf(model.requests[0]);
    expect(sqlPrompt).toContain("SQLite");
    expect(sqlPrompt).toContain("customers");
    expect(sqlPrompt).toContain("country");
    expect(sqlPrompt).toContain("Which customers are in the UK?");
    expect(model.requests[0]?.tools ?? []).toEqual([]);
    // The answer call sees the question, the SQL and the rows.
    const answerPrompt = promptOf(model.requests[1]);
    expect(answerPrompt).toContain("Which customers are in the UK?");
    expect(answerPrompt).toContain("SELECT name FROM customers WHERE country = 'UK'");
    expect(answerPrompt).toContain("Ada");
  });

  it("extracts the statement from a fenced reply", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({
      turns: ["Here is the query:\n```sql\nSELECT COUNT(*) AS n FROM orders;\n```\nIt counts orders.", "There are 4 orders."]
    });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model }).ask("How many orders are there?");
    expect(result.sql).toBe("SELECT COUNT(*) AS n FROM orders;");
    expect(result.rows).toEqual([[4]]);
  });

  it("includes sample rows in the schema prompt by default and none with sampleRows: 0", async () => {
    const withSamples = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(seeded()).client, dialect: "sqlite", model: withSamples, answer: false })
      .ask("anything");
    expect(promptOf(withSamples.requests[0])).toContain("Linus");
    const without = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(seeded()).client, dialect: "sqlite", model: without, answer: false, sampleRows: 0 })
      .ask("anything");
    expect(promptOf(without.requests[0])).not.toContain("Linus");
  });

  it("introspects the schema once per instance", async () => {
    const { client, statements } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT 1 AS one", "SELECT 2 AS two"] });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false });
    await qa.ask("first");
    const afterFirst = statements.length;
    await qa.ask("second");
    expect(statements.slice(afterFirst)).toEqual(["SELECT 2 AS two"]);
  });
});

describe("createSqlQuestionAnswerer: never writes", () => {
  it("refuses a DML reply without running it, and the table is unchanged", async () => {
    const db = seeded();
    const { client, statements } = sqliteClient(db);
    const model = scriptedModel({ turns: ["DELETE FROM customers"] });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1 });
    const error = await qa.ask("Remove every customer").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SqlQuestionError);
    expect(error).toMatchObject({ code: "refused", attempts: 1 });
    expect(statements.some((statement) => /DELETE/i.test(statement))).toBe(false);
    expect(count(db, "customers")).toBe(3);
  });

  it("refuses a multi-statement reply without running any part of it", async () => {
    const db = seeded();
    const { client, statements } = sqliteClient(db);
    const model = scriptedModel({ turns: ["SELECT * FROM customers; DROP TABLE orders"] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1 })
      .ask("List customers").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "refused" });
    expect(statements.some((statement) => /DROP/i.test(statement))).toBe(false);
    expect(count(db, "orders")).toBe(4);
  });

  it("retries after a refusal with only the reason code, then succeeds", async () => {
    const db = seeded();
    const { client } = sqliteClient(db);
    const model = scriptedModel({ turns: ["UPDATE customers SET name = 'x'", "SELECT name FROM customers ORDER BY id"] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false }).ask("Names?");
    expect(result.attempts).toBe(2);
    expect(result.rows).toEqual([["Ada"], ["Grace"], ["Linus"]]);
    expect(count(db, "customers")).toBe(3);
    expect(promptOf(model.requests[1])).toContain("not_read_only");
  });
});

describe("createSqlQuestionAnswerer: refusal codes and extraction", () => {
  it("names a second statement multiple_statements", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT 1; SELECT 2"] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1 })
      .ask("anything").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "refused", refusal: "multiple_statements" });
  });

  it("names a reply with no statement no_statement: empty, only a comment, or only ';'", async () => {
    for (const reply of ["", "```sql\n-- cannot answer from this schema\n```", ";", "/* none */"]) {
      const { client, statements } = sqliteClient(seeded());
      const model = scriptedModel({ turns: [reply] });
      const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1, sampleRows: 0 });
      const error = await qa.ask("anything").catch((caught: unknown) => caught);
      expect(error, JSON.stringify(reply)).toMatchObject({ code: "refused", refusal: "no_statement" });
      expect(statements.some((statement) => statement.includes("cannot answer"))).toBe(false);
    }
  });

  it("extracts the first fenced block whatever its language tag", async () => {
    for (const tag of ["", "SQL", "postgresql", "text"]) {
      const { client } = sqliteClient(seeded());
      const model = scriptedModel({ turns: [`Query:\n\`\`\`${tag}\nSELECT COUNT(*) AS n FROM orders\n\`\`\``] });
      const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false }).ask("How many orders?");
      expect(result.sql, tag).toBe("SELECT COUNT(*) AS n FROM orders");
    }
  });

  it("adds usage under any key without touching the prototype", async () => {
    const { client } = sqliteClient(seeded());
    const usage = JSON.parse('{"inputTokens":1,"__proto__":2,"constructor":3}') as Record<string, number>;
    const model = scriptedModel({ turns: [{ content: "SELECT 1 AS one", usage }, { content: "one", usage }] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model }).ask("anything");
    const total = result.usage as unknown as Record<string, unknown>;
    expect(Object.hasOwn(total, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(total, "__proto__")?.value).toBe(4);
    expect(Object.getOwnPropertyDescriptor(total, "constructor")?.value).toBe(6);
    expect(total.inputTokens).toBe(2);
    expect(Object.getPrototypeOf(total)).toBe(Object.prototype);
  });
});

describe("createSqlQuestionAnswerer: errors and retries", () => {
  it("retries a SQL error with the error code, not the database's message, and the retry fixes it", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT nme FROM customers", "SELECT name FROM customers WHERE id = 1"] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false }).ask("First customer?");
    expect(result.attempts).toBe(2);
    expect(result.rows).toEqual([["Ada"]]);
    const retry = promptOf(model.requests[1]);
    expect(retry).toContain("database_error");
    // SQLite's own message names the bad column; only the code is passed back.
    expect(retry).not.toMatch(/no such column/i);
  });

  it("gives up with attempts_exhausted when every attempt fails", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT nme FROM customers", "SELECT nam FROM customers", "SELECT nm FROM customers"] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 3 })
      .ask("Names?").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SqlQuestionError);
    expect(error).toMatchObject({ code: "attempts_exhausted", attempts: 3, lastFailure: "sql_error" });
    expect(model.calls).toBe(3);
  });

  it("reports sql_error when a single allowed attempt fails", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT nme FROM customers"] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1 })
      .ask("Names?").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "sql_error", attempts: 1 });
  });

  it("error messages hold no row values and no question text", async () => {
    const { client } = sqliteClient(seeded());
    const question = "Show the email of the customer called Grace";
    const model = scriptedModel({ turns: [`SELECT emial FROM customers WHERE email = '${SECRET_EMAIL}'`] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 1 })
      .ask(question).catch((caught: unknown) => caught) as Error;
    expect(error).toBeInstanceOf(SqlQuestionError);
    const surface = `${error.message} ${String(error.stack)} ${JSON.stringify(error)}`;
    expect(surface).not.toContain(SECRET_EMAIL);
    expect(surface).not.toContain("Grace");
    expect(surface).not.toContain(question);
  });

  it("refuses a schema larger than maxSchemaChars before calling the model", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxSchemaChars: 20 })
      .ask("anything").catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "schema_too_large" });
    expect(model.calls).toBe(0);
  });

  it("checks its options", () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    expect(() => createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxRows: 1001 })).toThrow(RangeError);
    expect(() => createSqlQuestionAnswerer({ client, dialect: "sqlite", model, sampleRows: 11 })).toThrow(RangeError);
    expect(() => createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 6 })).toThrow(RangeError);
    expect(() => createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxAttempts: 0 })).toThrow(RangeError);
    // Inherited options are ignored: the prototype's maxRows is not read.
    const inherited = Object.create({ maxRows: 5000 }) as Record<string, unknown>;
    Object.assign(inherited, { client, dialect: "sqlite", model });
    expect(() => createSqlQuestionAnswerer(inherited as never)).not.toThrow();
  });
});

describe("createSqlQuestionAnswerer: rows, tables and the answer call", () => {
  it("caps the rows at maxRows and sets truncated", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT id FROM orders ORDER BY id"] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, maxRows: 2, answer: false }).ask("Order ids?");
    expect(result.rows).toEqual([[1], [2]]);
    expect(result.truncated).toBe(true);
  });

  it("honours includeTables in the schema prompt", async () => {
    const model = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(seeded()).client, dialect: "sqlite", model, answer: false, includeTables: ["orders"] })
      .ask("anything");
    const prompt = promptOf(model.requests[0]);
    expect(prompt).toContain("orders");
    expect(prompt).not.toContain("customers");
    expect(prompt).not.toContain("audit_log");
  });

  it("honours excludeTables in the schema prompt", async () => {
    const model = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(seeded()).client, dialect: "sqlite", model, answer: false, excludeTables: ["audit_log"] })
      .ask("anything");
    const prompt = promptOf(model.requests[0]);
    expect(prompt).toContain("customers");
    expect(prompt).toContain("orders");
    expect(prompt).not.toContain("audit_log");
    expect(prompt).not.toContain("do-not-show");
  });

  it("matches includeTables and excludeTables without regard to case", async () => {
    const db = seeded();
    db.exec("CREATE TABLE Secrets (id INTEGER, ssn TEXT); INSERT INTO Secrets VALUES (1, '123-45-6789');");
    const excluded = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(db).client, dialect: "sqlite", model: excluded, answer: false, excludeTables: ["secrets", "AUDIT_LOG"] })
      .ask("anything");
    const prompt = promptOf(excluded.requests[0]);
    expect(prompt).not.toContain("Secrets");
    expect(prompt).not.toContain("123-45-6789");
    expect(prompt).not.toContain("audit_log");
    const included = scriptedModel({ turns: ["SELECT 1 AS one"] });
    await createSqlQuestionAnswerer({ client: sqliteClient(db).client, dialect: "sqlite", model: included, answer: false, includeTables: ["ORDERS"] })
      .ask("anything");
    expect(promptOf(included.requests[0])).toContain("Table orders");
  });

  it("answer: false skips the answer call", async () => {
    const { client } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT COUNT(*) AS n FROM customers"] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false }).ask("How many customers?");
    expect(model.calls).toBe(1);
    expect(result.answer).toBeUndefined();
    expect(result.rows).toEqual([[3]]);
  });
});

describe("createSqlQuestionAnswerer: cancellation", () => {
  it("rejects with aborted before any call when the signal is already aborted", async () => {
    const { client, statements } = sqliteClient(seeded());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    const controller = new AbortController();
    controller.abort();
    const error = await createSqlQuestionAnswerer({ client, dialect: "sqlite", model })
      .ask("anything", { signal: controller.signal }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SqlQuestionError);
    expect(error).toMatchObject({ code: "aborted" });
    expect(model.calls).toBe(0);
    expect(statements).toEqual([]);
  });

  it("rejects with aborted when the signal fires during the model call, and runs no SQL", async () => {
    const { client, statements } = sqliteClient(seeded());
    const controller = new AbortController();
    const model = scriptedModel({
      turns: [async () => {
        controller.abort();
        return "SELECT name FROM customers";
      }]
    });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, sampleRows: 0 });
    const error = await qa.ask("Names?", { signal: controller.signal }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "aborted" });
    expect(statements).not.toContain("SELECT name FROM customers");
  });
});

describe("createSqlQuestionAnswerer: cancelling the schema read", () => {
  /** A client whose first statement waits until `release` is called. */
  function heldClient() {
    const { client: inner, statements } = sqliteClient(seeded());
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const client: SqlQueryClient = {
      async query(text, values) {
        if (first) {
          first = false;
          statements.push(text);
          await held;
          statements.pop();
        }
        return inner.query(text, values);
      }
    };
    return { client, statements, release: () => release() };
  }

  it("stops the read when its only waiting question is cancelled, and the next question reads again", async () => {
    const { client, statements, release } = heldClient();
    const model = scriptedModel({ turns: ["SELECT 1 AS one"] });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false });
    const controller = new AbortController();
    const pending = qa.ask("first", { signal: controller.signal }).catch((caught: unknown) => caught);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted", attempts: 0 });
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // No describe or sample statement ran after the cancel.
    expect(statements.filter((statement) => /pragma_table_info|LIMIT/.test(statement))).toEqual([]);
    const result = await qa.ask("second");
    expect(result.rows).toEqual([[1]]);
    expect(statements.some((statement) => /pragma_table_info/.test(statement))).toBe(true);
  });

  it("keeps the read going while another question still waits for it", async () => {
    const { client, release } = heldClient();
    const model = scriptedModel({ turns: ["SELECT 1 AS one"] });
    const qa = createSqlQuestionAnswerer({ client, dialect: "sqlite", model, answer: false });
    const controller = new AbortController();
    const cancelled = qa.ask("first", { signal: controller.signal }).catch((caught: unknown) => caught);
    const waiting = qa.ask("second");
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await cancelled).toMatchObject({ code: "aborted" });
    release();
    expect((await waiting).rows).toEqual([[1]]);
    expect(promptOf(model.requests[0])).toContain("Table customers");
  });
});

describe("createSqlQuestionAnswerer: Postgres", () => {
  it("runs the generated query inside BEGIN TRANSACTION READ ONLY and ROLLBACK", async () => {
    const calls: { text: string; values: unknown[] | undefined }[] = [];
    const client: SqlQueryClient = {
      async query(text, values) {
        calls.push({ text, values });
        if (text.startsWith("SELECT table_schema")) return { rows: [{ table_schema: "public", table_name: "customers", table_type: "BASE TABLE" }] };
        if (text.startsWith("SELECT column_name")) return { rows: [{ column_name: "name", data_type: "text", is_nullable: "NO", column_default: null }] };
        if (text === "SELECT count(*) AS n FROM customers") return { rows: [{ n: 3 }], fields: [{ name: "n" }] };
        return { rows: [] };
      }
    };
    const model = scriptedModel({ turns: ["SELECT count(*) AS n FROM customers"] });
    const result = await createSqlQuestionAnswerer({ client, dialect: "postgres", model, answer: false, sampleRows: 0 }).ask("How many?");
    expect(result.rows).toEqual([[3]]);
    expect(promptOf(model.requests[0])).toContain("PostgreSQL");
    const texts = calls.map((call) => call.text);
    const index = texts.indexOf("SELECT count(*) AS n FROM customers");
    expect(index).toBeGreaterThan(0);
    expect(texts.slice(index - 2, index + 2)).toEqual([
      "BEGIN TRANSACTION READ ONLY", expect.stringMatching(/^SET LOCAL statement_timeout = [1-9][0-9]*$/),
      "SELECT count(*) AS n FROM customers", "ROLLBACK"
    ]);
  });
});
