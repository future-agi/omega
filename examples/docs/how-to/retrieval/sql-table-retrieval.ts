import { DatabaseSync } from "node:sqlite";
import { createProviderFromModel, createSqlTableRetrieverQueryEngine, type ModelProvider, type SqlQueryClient } from "@omega/core";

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

/** A shop plus 30 warehouse tables: too many tables for one small schema prompt. */
export function openLargeShop(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL);
    INSERT INTO customers (name, country) VALUES ('Ada', 'UK'), ('Grace', 'US'), ('Linus', 'FI');
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, total REAL NOT NULL);
    INSERT INTO orders (customer_id, total) VALUES (1, 10.5), (1, 4.5), (2, 99), (3, 1);`);
  for (let n = 1; n <= 30; n += 1) {
    const id = String(n).padStart(2, "0");
    db.exec(`CREATE TABLE warehouse_zone_${id} (id INTEGER PRIMARY KEY, shelf_${id} TEXT, pallet_${id} TEXT,
      bay_${id} TEXT, aisle_${id} TEXT, rack_${id} TEXT, slot_${id} TEXT, zone_code_${id} TEXT);`);
  }
  return db;
}

/** Build the engine over the large shop. */
export function createShopEngine(db: DatabaseSync, model: ModelProvider) {
  return createSqlTableRetrieverQueryEngine({
    client: sqliteClient(db), // (1)
    dialect: "sqlite",
    model, // (2)
    topK: 2, // (3) tables retrieved per question
    maxSchemaChars: 1_500, // (4) the whole schema would not fit; the retrieved tables do
    tableContext: { customers: "people who buy from the shop", orders: "what each customer bought" }, // (5)
  });
}

/** Ask one question and print the retrieved tables, the statement and the answer. */
export async function main(model: ModelProvider, question = "Which customer has spent the most?") {
  const engine = createShopEngine(openLargeShop(), model);
  const result = await engine.ask(question);
  console.log(`tables: ${result.tables.join(", ")}`);
  console.log(`sql: ${result.sql}`);
  console.log(`answer: ${result.answer}`);
  return result;
}

/** Uses OPENAI_API_KEY; the test replays scripted replies instead. */
if (process.argv[1] === import.meta.filename) await main(createProviderFromModel("openai:gpt-4o-mini"));
