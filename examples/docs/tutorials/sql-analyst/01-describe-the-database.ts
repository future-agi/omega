// Step 1: an analyst agent that can see what the database holds. One read-only tool lists every
// table with its CREATE TABLE statement and its row count.
import { DatabaseSync } from "node:sqlite";
import { runAgent, tool, type RunOutput } from "@future-agi/omega-core";
import { createShop } from "./shop.ts";

export function describeDatabase(path: string) {
  return tool({
    name: "describe_database",
    description: "List the shop database's tables, each with its CREATE TABLE and row count.",
    inputSchema: {}, // (1)
    annotations: { readOnly: true }, // (2)
    execute: () => {
      const db = new DatabaseSync(path, { readOnly: true }); // (3)
      try {
        const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").all();
        return tables.map(({ name, sql }) => ({
          table: String(name),
          definition: String(sql),
          rows: Number(db.prepare(`SELECT count(*) AS n FROM "${String(name)}"`).get()?.n)
        }));
      } finally {
        db.close();
      }
    }
  });
}

/** Print each tool call the model made, whether it worked, and the answer. */
export function printRun(result: RunOutput) {
  for (const call of result.messages.flatMap((message) => message.toolCalls ?? [])) {
    const outcome = result.toolResults.find((toolResult) => toolResult.id === call.id);
    console.log(`${call.name} ${outcome?.ok ? "ok" : `failed: ${outcome?.error}`}`);
    if (typeof call.arguments.sql === "string") console.log(`  ${call.arguments.sql}`);
  }
  console.log(`answer: ${result.content}`);
}

export async function main(db = createShop()) {
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about the shop database. Look at its tables first.",
      model: "openai:gpt-6-luna",
      tools: [describeDatabase(db)]
    },
    "What data is in the shop database?"
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
