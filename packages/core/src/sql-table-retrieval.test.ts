import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlQueryClient } from "./connectors/sql.js";
import { SqlQuestionError } from "./sql-question-answering.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ToolExecutionContext } from "./types.js";
import type { Doc, VectorStore } from "./vector-store.js";

// Loaded dynamically so that, before the module exists, each test fails by name.
const mod = (await import("./sql-table-retrieval.js").catch(() => ({}))) as Partial<typeof import("./sql-table-retrieval.js")>;
const readSqlTableSchemas = (...args: Parameters<typeof import("./sql-table-retrieval.js").readSqlTableSchemas>) =>
  mod.readSqlTableSchemas!(...args);
const createSqlTableIndex = (...args: Parameters<typeof import("./sql-table-retrieval.js").createSqlTableIndex>) =>
  mod.createSqlTableIndex!(...args);
const createSqlTableRetrieverQueryEngine = (...args: Parameters<typeof import("./sql-table-retrieval.js").createSqlTableRetrieverQueryEngine>) =>
  mod.createSqlTableRetrieverQueryEngine!(...args);
const sqlTableRetrievalTool = (...args: Parameters<typeof import("./sql-table-retrieval.js").sqlTableRetrievalTool>) =>
  mod.sqlTableRetrievalTool!(...args);
const SqlTableRetrievalError = mod.SqlTableRetrievalError ?? class MissingSqlTableRetrievalError extends Error {};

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

const SECRET_EMAIL = "grace-private@example.com";
const FILLERS = 40;
const pad = (n: number) => String(n).padStart(2, "0");

/** A shop (customers, orders) plus 40 filler tables that share no words with it. */
function shop(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, country TEXT);
    INSERT INTO customers (name, email, country) VALUES
      ('Ada', 'ada@example.com', 'UK'), ('Grace', '${SECRET_EMAIL}', 'US'), ('Linus', 'linus@example.com', 'FI');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, total REAL NOT NULL);
    INSERT INTO orders (customer_id, total) VALUES (1, 10.5), (1, 4.5), (2, 99), (3, 1);`);
  for (let n = 1; n <= FILLERS; n += 1) {
    db.exec(`CREATE TABLE warehouse_zone_${pad(n)} (id INTEGER PRIMARY KEY, zone_code_${pad(n)} TEXT, shelf_${pad(n)} TEXT,
      pallet_${pad(n)} TEXT, bay_${pad(n)} TEXT, aisle_${pad(n)} TEXT, rack_${pad(n)} TEXT, slot_${pad(n)} TEXT);`);
  }
  return db;
}

const promptOf = (request: { messages?: readonly { content: unknown }[] } | undefined) =>
  (request?.messages ?? []).map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");

async function failure(work: Promise<unknown> | (() => unknown)): Promise<{ code?: string; stage?: string; message: string; [key: string]: unknown }> {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as { code?: string; stage?: string; message: string };
  }
  throw new Error("expected a rejection");
}

const UK_REPLIES = ["SELECT name FROM customers WHERE country = 'UK'", "Ada is the only customer in the UK."];

/** A store that records its calls and answers searches from a fixed list of document ids. */
function fakeStore(answer: (docs: Doc[]) => Doc[]) {
  const added: Doc[][] = [];
  const searches: { query: string; k: number | undefined }[] = [];
  let all: Doc[] = [];
  const store: VectorStore = {
    async addDocuments(docs) { added.push(docs); all = docs; return docs.map((doc) => doc.id ?? ""); },
    async delete() {},
    async similaritySearch(query, k) { searches.push({ query, k }); return answer(all).slice(0, k); },
    async similaritySearchWithScore() { return []; },
    async maxMarginalRelevanceSearch() { return []; }
  };
  return { store, added, searches };
}

describe("sql table retrieval", () => {
  it("reads table schemas with read-only statements only", async () => {
    const { client, statements } = sqliteClient(shop());
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    expect(tables).toHaveLength(2 + FILLERS);
    const customers = tables.find((table) => table.name === "customers");
    expect(customers?.columns?.some((column) => column.startsWith("email"))).toBe(true);
    expect(customers?.schema).toBeUndefined();
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) expect(statement).toMatch(/^SELECT/);
    // No sample rows: no table is ever read.
    expect(statements.some((statement) => statement.includes("FROM \"customers\""))).toBe(false);
    const filtered = await readSqlTableSchemas({ client, dialect: "sqlite", includeTables: ["Customers"], excludeTables: ["orders"] });
    expect(filtered.map((table) => table.name)).toEqual(["customers"]);
    expect((await failure(readSqlTableSchemas({ client, dialect: "sqlite", maxTables: 5 }))).code).toBe("too_large");
  });

  it("indexes every table and retrieves the most relevant ones for a question", async () => {
    const { client } = sqliteClient(shop());
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    const index = await createSqlTableIndex({ tables });
    expect(index.size).toBe(2 + FILLERS);
    const matches = await index.retrieve("What is the total of orders for each customer country?", { topK: 2 });
    expect(matches.map((match) => match.qualified).sort()).toEqual(["customers", "orders"]);
    expect(matches[0]?.name).toBeDefined();
    expect(await index.retrieve("customers orders", {})).toHaveLength(5);
  });

  it("answers over a schema larger than maxSchemaChars by sending only retrieved tables", async () => {
    const { client } = sqliteClient(shop());
    const whole = scriptedModel({ turns: UK_REPLIES });
    const { createSqlQuestionAnswerer } = await import("./sql-question-answering.js");
    const plain = createSqlQuestionAnswerer({ client, dialect: "sqlite", model: whole, maxSchemaChars: 2_000 });
    expect((await failure(plain.ask("Which customers are in the UK?"))).code).toBe("schema_too_large");
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, topK: 3, maxSchemaChars: 2_000 });
    const result = await engine.ask("Which customers are in the UK?");
    expect(result.rows).toEqual([["Ada"]]);
    expect(result.answer).toBe("Ada is the only customer in the UK.");
  });

  it("the SQL prompt names only the retrieved tables and their columns", async () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, topK: 2 });
    await engine.ask("Which customers are in the UK by country?");
    const prompt = promptOf(model.requests[0]);
    expect(prompt).toContain("Table customers");
    expect(prompt).toContain("country");
    expect(prompt).not.toContain("warehouse_zone_07");
    expect(prompt.match(/^Table /gm)).toHaveLength(2);
  });

  it("returns the retrieved table names with the answer", async () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: ["SELECT COUNT(*) AS n FROM orders", "There are 4 orders."] });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, topK: 2 });
    const result = await engine.ask("How many orders are there?");
    expect(result.tables).toContain("orders");
    expect(result.tables).toHaveLength(2);
    expect(result.rows).toEqual([[4]]);
    expect(result.answer).toBe("There are 4 orders.");
    expect(result.attempts).toBe(1);
    const sqlOnly = createSqlTableRetrieverQueryEngine({
      client, dialect: "sqlite", model: scriptedModel({ turns: ["SELECT COUNT(*) AS n FROM orders"] }), answer: false
    });
    expect((await sqlOnly.ask("How many orders are there?")).answer).toBeUndefined();
  });

  it("passes qualified schema.table names on postgres", async () => {
    const seen: { text: string; values: unknown[] | undefined }[] = [];
    const client: SqlQueryClient = {
      async query(text, values) {
        seen.push({ text, values });
        if (text.includes("information_schema.tables")) {
          return {
            fields: [{ name: "table_schema" }, { name: "table_name" }, { name: "table_type" }],
            rows: [
              { table_schema: "hr", table_name: "orders", table_type: "BASE TABLE" },
              { table_schema: "hr", table_name: "people", table_type: "BASE TABLE" },
              { table_schema: "sales", table_name: "orders", table_type: "BASE TABLE" }
            ]
          };
        }
        if (text.includes("information_schema.columns")) {
          const table = (values ?? [])[1];
          return {
            fields: [{ name: "column_name" }, { name: "data_type" }, { name: "is_nullable" }, { name: "column_default" }],
            rows: [{ column_name: table === "people" ? "full_name" : "revenue", data_type: "text", is_nullable: "YES", column_default: null }]
          };
        }
        if (text.startsWith("SELECT revenue")) return { fields: [{ name: "revenue" }], rows: [{ revenue: 7 }] };
        return { rows: [] };
      }
    };
    const model = scriptedModel({ turns: ["SELECT revenue FROM sales.orders", "Revenue is 7."] });
    const engine = createSqlTableRetrieverQueryEngine({
      client, dialect: "postgres", model, topK: 1, tableContext: { "sales.orders": "revenue from sales" }
    });
    const result = await engine.ask("What is the revenue of sales orders?");
    expect(result.tables).toEqual(["sales.orders"]);
    const prompt = promptOf(model.requests[0]);
    expect(prompt).toContain("Table sales.orders");
    expect(prompt).not.toContain("hr.orders");
    expect(prompt).not.toContain("hr.people");
    expect(seen.some((call) => (call.values ?? [])[0] === "hr" && (call.values ?? [])[1] === "people" && call.text.includes("information_schema.columns"))).toBe(true);
    // Only the retrieved table is described again and sampled by the inner chain.
    expect(seen.filter((call) => call.text.includes("\"hr\"")).length).toBe(0);
    expect(seen.some((call) => call.text.includes("\"sales\".\"orders\""))).toBe(true);
  });

  it("uses a caller VectorStore with similaritySearch at topK", async () => {
    const { client } = sqliteClient(shop());
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    const { store, added, searches } = fakeStore((docs) => {
      const wanted = docs.filter((doc) => doc.id === "orders" || doc.id === "customers");
      return [{ id: "not-a-table", pageContent: "Table ghost", metadata: {} }, ...wanted];
    });
    const index = await createSqlTableIndex({ tables, store });
    expect(added).toHaveLength(1);
    expect(added[0]).toHaveLength(2 + FILLERS);
    const orders = added[0]!.find((doc) => doc.id === "orders")!;
    expect(orders.metadata).toMatchObject({ table: "orders", qualified: "orders" });
    expect(orders.pageContent).toMatch(/^Table orders\nColumns: /);
    expect(orders.pageContent.length).toBeLessThanOrEqual(8_000);
    expect(orders.pageContent).not.toContain("99");
    const matches = await index.retrieve("who ordered", { topK: 3 });
    expect(searches).toEqual([{ query: "who ordered", k: 3 }]);
    expect(matches.map((match) => match.qualified)).toEqual(["customers", "orders"]);
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model: scriptedModel({ turns: UK_REPLIES }), index, topK: 4 });
    const result = await engine.ask("Which customers are in the UK?");
    expect(searches.at(-1)?.k).toBe(4);
    expect(result.tables).toEqual(["customers", "orders"]);
  });

  it("table context strings are indexed and change which tables are retrieved", async () => {
    const plain = await createSqlTableIndex({ tables: [{ name: "t_a", columns: ["x"] }, { name: "t_b", columns: ["y"] }] });
    expect((await plain.retrieve("refunds", { topK: 1 }))[0]?.qualified).toBe("t_a");
    const described = await createSqlTableIndex({
      tables: [{ name: "t_a", columns: ["x"] }, { name: "t_b", columns: ["y"], context: "holds invoices and refunds" }]
    });
    expect((await described.retrieve("refunds", { topK: 1 }))[0]?.qualified).toBe("t_b");
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: ["SELECT 1 AS one", "One."] });
    const engine = createSqlTableRetrieverQueryEngine({
      client, dialect: "sqlite", model, topK: 1, tableContext: { WAREHOUSE_ZONE_05: "zebra quarantine area" }
    });
    expect((await engine.ask("zebra quarantine")).tables).toEqual(["warehouse_zone_05"]);
  });

  it("an empty index or a question with no tokens fails with no_tables", async () => {
    const empty = sqliteClient(new DatabaseSync(":memory:"));
    const emptyModel = scriptedModel({ turns: ["SELECT 1"] });
    const emptyEngine = createSqlTableRetrieverQueryEngine({ client: empty.client, dialect: "sqlite", model: emptyModel });
    expect((await failure(emptyEngine.ask("anything at all"))).code).toBe("no_tables");
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model });
    const tokenless = await failure(engine.ask("?!... ---"));
    expect(tokenless.code).toBe("no_tables");
    expect(tokenless.stage).toBe("retrieve");
    expect(model.calls).toBe(0);
    const { store } = fakeStore(() => []);
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    const index = await createSqlTableIndex({ tables, store });
    expect((await failure(index.retrieve("customers"))).code).toBe("no_tables");
  });

  it("a question longer than maxQuestionChars fails with too_large before any call", async () => {
    const { client, statements } = sqliteClient(shop());
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, maxQuestionChars: 10 });
    const error = await failure(engine.ask("x".repeat(11)));
    expect(error.code).toBe("too_large");
    expect(statements).toEqual([]);
    expect(model.calls).toBe(0);
    expect(error.message).not.toContain("xxxx");
  });

  it("schema_too_large from the inner chain passes through unchanged", async () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, topK: 3, maxSchemaChars: 10 });
    const error = await failure(engine.ask("Which customers are in the UK?"));
    expect(error).toBeInstanceOf(SqlQuestionError);
    expect(error.code).toBe("schema_too_large");
    expect(model.calls).toBe(0);
  });

  it("an aborted signal stops before the next database or model call", async () => {
    const { client, statements } = sqliteClient(shop());
    const model = scriptedModel({ turns: UK_REPLIES });
    const controller = new AbortController();
    controller.abort();
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model });
    expect((await failure(engine.ask("Which customers are in the UK?", { signal: controller.signal }))).code).toBe("aborted");
    expect((await failure(readSqlTableSchemas({ client, dialect: "sqlite", signal: controller.signal }))).code).toBe("aborted");
    expect(statements).toEqual([]);
    expect(model.calls).toBe(0);
    // Aborted while the store searches: the model is never called.
    const live = new AbortController();
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    const { store } = fakeStore((docs) => { live.abort(); return docs.filter((doc) => doc.id === "customers"); });
    const index = await createSqlTableIndex({ tables, store });
    const stopped = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, index });
    const before = statements.length;
    expect((await failure(stopped.ask("Which customers are in the UK?", { signal: live.signal }))).code).toBe("aborted");
    expect(statements.length).toBe(before);
    expect(model.calls).toBe(0);
  });

  it("errors carry no question, table names or row data", async () => {
    const secretQuestion = `where is ${SECRET_EMAIL} in secret_ledger`;
    const failing: SqlQueryClient = { async query() { throw Object.assign(new Error("relation secret_ledger holds grace-private"), { code: "42P01" }); } };
    const schemaError = await failure(readSqlTableSchemas({ client: failing, dialect: "postgres" }));
    expect(schemaError.code).toBe("schema_read_failed");
    expect(schemaError.stage).toBe("read_schema");
    expect(schemaError.errorCode).toBe("database_error");
    expect(schemaError.sqlState).toBe("42P01");
    const { client } = sqliteClient(shop());
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model: scriptedModel({ turns: ["SELECT 1"] }), maxQuestionChars: 5 });
    const tooLarge = await failure(engine.ask(secretQuestion));
    const empty = await failure(createSqlTableIndex({ tables: [{ name: "secret_ledger", columns: ["grace-private"] }, { name: "SECRET_LEDGER" }] }));
    for (const error of [schemaError, tooLarge, empty]) {
      const text = JSON.stringify({ ...error, message: error.message });
      expect(text).not.toContain("secret_ledger");
      expect(text).not.toContain("grace-private");
      expect(text).not.toContain(SECRET_EMAIL);
    }
    expect(empty.code).toBe("invalid_option");
  });

  it("answer other than true or false throws a TypeError naming the factory", () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    for (const answer of ["yes", null, 0, 1]) {
      let thrown: unknown;
      try { createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, answer } as never); } catch (error) { thrown = error; }
      expect(thrown, String(answer)).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe("createSqlTableRetrieverQueryEngine: answer must be true or false.");
    }
    expect(() => createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, answer: false })).not.toThrow();
  });

  it("tableContext with more than 10,000 entries throws invalid_option", () => {
    const { client } = sqliteClient(shop());
    const tableContext = Object.fromEntries(Array.from({ length: 10_001 }, (_, n) => [`t${n}`, "x"]));
    let thrown: unknown;
    try {
      createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model: scriptedModel({ turns: ["SELECT 1"] }), tableContext });
    } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(SqlTableRetrievalError);
    expect((thrown as { code?: string }).code).toBe("invalid_option");
  });

  it("puts retrieved tables in the SQL prompt when they sort after the first maxRows catalog tables", async () => {
    const db = new DatabaseSync(":memory:");
    // 60 tables that sort before customers and orders, more than the inner chain's maxRows (50).
    for (let n = 1; n <= 60; n += 1) db.exec(`CREATE TABLE a_filler_${pad(n)} (id INTEGER PRIMARY KEY, bin_${pad(n)} TEXT);`);
    db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT);
      INSERT INTO customers (name, country) VALUES ('Ada', 'UK'), ('Grace', 'US');
      CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, total REAL NOT NULL);`);
    const { client } = sqliteClient(db);
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model, topK: 2 });
    const result = await engine.ask("Which customers are in the UK by country?");
    expect(result.tables).toContain("customers");
    const prompt = promptOf(model.requests[0]);
    expect(prompt).toContain("Table customers");
    expect(prompt.match(/^Table /gm)).toHaveLength(result.tables.length);
    expect(result.rows).toEqual([["Ada"]]);
  });

  it("cancelling the only waiting ask stops the default index build before its next database call", async () => {
    const { client: recorded, statements } = sqliteClient(shop());
    const controller = new AbortController();
    const client: SqlQueryClient = {
      async query(text, values) {
        if (statements.length === 3) controller.abort();
        return recorded.query(text, values);
      }
    };
    const model = scriptedModel({ turns: UK_REPLIES });
    const engine = createSqlTableRetrieverQueryEngine({ client, dialect: "sqlite", model });
    expect((await failure(engine.ask("Which customers are in the UK?", { signal: controller.signal }))).code).toBe("aborted");
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    // The shop has 42 tables: a build that kept going would describe every one of them.
    expect(statements.length).toBeLessThan(10);
    expect(model.calls).toBe(0);
  });

  it("the engine's timeoutMs reaches the default index's catalog read", async () => {
    const slow: SqlQueryClient = {
      query: () => new Promise<{ rows: Record<string, unknown>[] }>((resolve) => { setTimeout(() => resolve({ rows: [] }), 300); })
    };
    const engine = createSqlTableRetrieverQueryEngine({ client: slow, dialect: "sqlite", model: scriptedModel({ turns: ["SELECT 1"] }), timeoutMs: 20 });
    const error = await failure(engine.ask("Which customers are in the UK?"));
    expect(error.code).toBe("schema_read_failed");
    expect(error.errorCode).toBe("timeout");
    expect((await failure(readSqlTableSchemas({ client: slow, dialect: "sqlite", timeoutMs: -1 }))).code).toBe("invalid_option");
  });

  it("invalid topK, answer or table entries throw invalid_option", async () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: ["SELECT 1"] });
    const base = { client, dialect: "sqlite", model } as const;
    for (const bad of [{ topK: 0 }, { topK: 51 }, { topK: 1.5 }, { maxQuestionChars: 0 }, { maxQuestionChars: 100_001 }, { maxRows: 0 }, { tableContext: { a: 1 } }]) {
      let thrown: unknown;
      try { createSqlTableRetrieverQueryEngine({ ...base, ...bad } as never); } catch (error) { thrown = error; }
      expect(thrown, JSON.stringify(bad)).toBeInstanceOf(SqlTableRetrievalError);
      expect((thrown as { code?: string }).code).toBe("invalid_option");
    }
    const index = await createSqlTableIndex({ tables: [{ name: "a" }] });
    for (const topK of [0, 51, 1.5, Number.NaN]) {
      expect((await failure(index.retrieve("a", { topK }))).code).toBe("invalid_option");
    }
    const badTables = [
      [], [{ name: "" }], [{ name: "x".repeat(129) }], [{ name: "a", schema: "" }], [{ name: "a", context: "c".repeat(2_001) }],
      [{ name: "a", columns: Array.from({ length: 501 }, () => "c") }], [{ name: "a", columns: ["c".repeat(201)] }],
      [{ name: "a" }, { name: "A" }], [{ name: "a", schema: "s" }, { name: "A", schema: "S" }], [null], ["a"],
      Array.from({ length: 10_001 }, (_, n) => ({ name: `t${n}` }))
    ];
    for (const tables of badTables) {
      const error = await failure(createSqlTableIndex({ tables: tables as never }));
      expect(error.code, JSON.stringify(tables).slice(0, 60)).toBe("invalid_option");
    }
    expect((await failure(readSqlTableSchemas({ client, dialect: "sqlite", maxTables: 0 }))).code).toBe("invalid_option");
    expect((await failure(readSqlTableSchemas({ client, dialect: "oracle" } as never))).code).toBe("invalid_option");
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { client } = sqliteClient(shop());
    const model = scriptedModel({ turns: UK_REPLIES });
    // A client held only by the base is not the caller's.
    const inheritedClient = Object.create({ client, dialect: "sqlite", model });
    expect(() => createSqlTableRetrieverQueryEngine(inheritedClient)).toThrow(SqlTableRetrievalError);
    // Inherited answer and topK do not apply.
    const options = Object.assign(Object.create({ answer: false, topK: 1 }), { client, dialect: "sqlite", model });
    const engine = createSqlTableRetrieverQueryEngine(options);
    const result = await engine.ask("Which customers are in the UK?");
    expect(result.answer).toBe("Ada is the only customer in the UK.");
    expect(result.tables).toHaveLength(5);
    const inheritedName = await failure(createSqlTableIndex({ tables: [Object.create({ name: "inherited" })] }));
    expect(inheritedName.code).toBe("invalid_option");
    const index = await createSqlTableIndex({ tables: [{ name: "a" }, { name: "b" }] });
    const inheritedTopK = await index.retrieve("a b", Object.create({ topK: 1 }));
    expect(inheritedTopK).toHaveLength(2);
  });

  it("the find-tables tool is read-only and returns table names", async () => {
    const { client } = sqliteClient(shop());
    const tables = await readSqlTableSchemas({ client, dialect: "sqlite" });
    const index = await createSqlTableIndex({ tables });
    const tool = sqlTableRetrievalTool(index);
    expect(tool.name).toBe("sql_find_tables");
    expect(tool.annotations?.readOnly).toBe(true);
    expect(tool.annotations?.idempotent).toBe(true);
    expect(tool.annotations?.destructive).not.toBe(true);
    const output = await tool.execute({ question: "customers and their orders" }, {} as unknown as ToolExecutionContext);
    const names = (output as { tables: string[] }).tables;
    expect(names).toEqual(expect.arrayContaining(["customers", "orders"]));
    expect(sqlTableRetrievalTool(index, { name: "find_relevant_tables" }).name).toBe("find_relevant_tables");
    expect(() => sqlTableRetrievalTool({} as never)).toThrow(SqlTableRetrievalError);
  });
});
