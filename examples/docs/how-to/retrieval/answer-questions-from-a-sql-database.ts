import { DatabaseSync } from "node:sqlite";
import { createProviderFromModel, createSqlQuestionAnswerer, type ModelProvider, type SqlQueryClient } from "@omega/core";

/** A node:sqlite database behind the structural client the SQL tools call. */
export function sqliteClient(db: DatabaseSync): SqlQueryClient {
  return {
    async query(text, values = []) {
      const statement = db.prepare(text);
      const params = values as (string | number | null)[];
      if (statement.columns().length > 0) return { rows: statement.all(...params) as Record<string, unknown>[] };
      const info = statement.run(...params);
      return { rows: [], rowCount: Number(info.changes) };
    },
  };
}

/** A small shop: customers and their orders. */
export function openShop(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL);
    INSERT INTO customers (name, country) VALUES ('Ada', 'UK'), ('Grace', 'US'), ('Linus', 'FI');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers (id), total REAL NOT NULL);
    INSERT INTO orders (customer_id, total) VALUES (1, 10.5), (1, 4.5), (2, 99), (3, 1);`);
  return db;
}

/** Build the chain over the shop database. */
export function createShopAnswerer(db: DatabaseSync, model: ModelProvider) {
  return createSqlQuestionAnswerer({
    client: sqliteClient(db), // (1)
    dialect: "sqlite",
    model, // (2)
    sampleRows: 2, // (3) rows per table shown to the model; 0 shows none
    maxRows: 20, // (4) rows kept from the result
    maxAttempts: 2, // (5) a refused or failed statement gets one retry
  });
}

/** Ask one question and print the statement, the rows and the answer. */
export async function main(model: ModelProvider, question = "Which customer has spent the most?") {
  const qa = createShopAnswerer(openShop(), model);
  const result = await qa.ask(question);
  console.log(`sql: ${result.sql}`);
  console.log(`rows: ${JSON.stringify(result.rows)}`);
  console.log(`answer: ${result.answer}`);
  console.log(`attempts: ${result.attempts}`);
  return result;
}

/** Uses OPENAI_API_KEY; the test replays scripted replies instead. */
if (process.argv[1] === import.meta.filename) await main(createProviderFromModel("openai:gpt-4o-mini"));
