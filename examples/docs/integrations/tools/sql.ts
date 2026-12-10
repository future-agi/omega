import { DatabaseSync } from "node:sqlite";
import { createSqlTools, runAgent, type SqlQueryClient, type ToolApprovalHandler } from "@omega/core";

/** Adapt a `node:sqlite` database to the `{ query(text, values) }` client the tools call. */
export function sqliteClient(db: DatabaseSync): SqlQueryClient {
  return {
    async query(text, values = []) {
      const statement = db.prepare(text);
      const params = values as (string | number | null)[];
      if (statement.columns().length > 0) {
        return { rows: statement.all(...params) as Record<string, unknown>[] };
      }
      return { rows: [], rowCount: Number(statement.run(...params).changes) }; // (1)
    },
  };
}

/** A small orders database for the example. */
export function ordersDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT, status TEXT);
    INSERT INTO orders (customer, status) VALUES
      ('Ada', 'open'), ('Grace', 'shipped'), ('Linus', 'open'), ('Barbara', 'open');`);
  return db;
}

/** Answer a question from the database with the read-only tools. */
export async function main(db = ordersDatabase()) {
  const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite", maxRows: 50, allowWrites: false }); // (1)
  const result = await runAgent({
    name: "Analyst",
    instructions: "Answer from the orders database. Use sql_run_query with one SELECT.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "How many orders are still open?");
  console.log(result.content);
  return result;
}

/** Let the agent change rows; the approval handler decides on every statement. */
export async function closeOrder(db: DatabaseSync, approveTool: ToolApprovalHandler) {
  const tools = createSqlTools({ client: sqliteClient(db), dialect: "sqlite", allowWrites: true });
  return runAgent({
    name: "Operator",
    instructions: "Change the orders database only with sql_execute_statement.",
    model: "openai:gpt-4o-mini",
    tools,
  }, "Mark order 3 as shipped.", { approveTool }); // (1)
}

/** Open a SQLite file read-only, so the database itself refuses any write the agent attempts. */
export function openReadOnly(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true }); // (1)
}

if (process.argv[1] === import.meta.filename) await main();
