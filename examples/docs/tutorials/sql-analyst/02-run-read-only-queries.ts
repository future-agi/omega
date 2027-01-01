// Step 2: the analyst writes its own SQL. run_query runs one query on a read-only connection, so
// whatever the model sends, SQLite refuses to change the file.
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { runAgent, tool, type JsonValue } from "@future-agi/omega-core";
import { describeDatabase, printRun } from "./01-describe-the-database.ts";
import { createShop } from "./shop.ts";

/** One row as JSON. A blob arrives as bytes; a bigint only when the statement reads BigInts. */
export function jsonRow(row: Record<string, SQLOutputValue>): Record<string, JsonValue> {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [
    column,
    typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? "<blob>" : value
  ]));
}

export function runQuery(path: string) {
  return tool({
    name: "run_query",
    description: "Run one SQLite SELECT query on the shop database and return the rows.",
    inputSchema: { sql: "string" },
    annotations: { readOnly: true },
    execute: ({ sql }: { sql: string }) => {
      const db = new DatabaseSync(path, { readOnly: true }); // (1)
      try {
        return { rows: db.prepare(sql).all().map(jsonRow) };
      } finally {
        db.close();
      }
    }
  });
}

export async function main(db = createShop()) {
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about the shop database with SQL. " +
        "Look at its tables first. Revenue counts pending and shipped orders only.", // (2)
      model: "openai:gpt-6-luna",
      tools: [describeDatabase(db), runQuery(db)]
    },
    "Who are our top three customers by revenue?"
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
