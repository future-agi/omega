// Challenge 2: put the schema in the instructions, so the model can write SQL on its first turn
// and needs no describe_database call.
import { DatabaseSync } from "node:sqlite";
import { runAgent } from "@future-agi/omega-core";
import { printRun } from "../01-describe-the-database.ts";
import { runQuery } from "../03-guard-the-query-tool.ts";
import { createShop } from "../shop.ts";

export function schemaOf(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table'").all();
    return tables.map(({ sql }) => `${String(sql)};`).join("\n");
  } finally {
    db.close();
  }
}

export async function main(db = createShop()) {
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about this SQLite database with SQL. " +
        `Revenue counts pending and shipped orders only.\n\n${schemaOf(db)}`,
      model: "openai:gpt-6-luna",
      tools: [runQuery(db)]
    },
    "Which product earns the most?"
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
