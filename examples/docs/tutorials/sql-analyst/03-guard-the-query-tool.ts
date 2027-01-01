// Step 3: the same query tool, made safe to hand to a model. It refuses anything but a read with
// a clear message, returns at most 50 rows, and turns a SQLite error into advice the model can use.
import { DatabaseSync } from "node:sqlite";
import { runAgent, tool } from "@future-agi/omega-core";
import { describeDatabase, printRun } from "./01-describe-the-database.ts";
import { jsonRow } from "./02-run-read-only-queries.ts";
import { createShop } from "./shop.ts";

export const MAX_ROWS = 50;

export function runQuery(path: string) {
  return tool({
    name: "run_query",
    description: `Run one SQLite SELECT on the shop database. Returns ${MAX_ROWS} rows at most.`,
    inputSchema: { sql: "string" },
    annotations: { readOnly: true },
    execute: ({ sql }: { sql: string }) => {
      const query = sql.trim().replace(/;\s*$/, "");
      if (!/^(select|with)\b/i.test(query)) {
        throw new Error("run_query only reads. Send one SELECT statement."); // (1)
      }
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = db.prepare(`SELECT * FROM (${query}) LIMIT ${MAX_ROWS + 1}`).all(); // (2)
        return { rows: rows.slice(0, MAX_ROWS).map(jsonRow), truncated: rows.length > MAX_ROWS };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${reason}. Check the tables with describe_database, then retry.`); // (3)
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
        "Revenue counts pending and shipped orders only. If a query fails, fix it and retry.",
      model: "openai:gpt-6-luna",
      tools: [describeDatabase(db), runQuery(db)]
    },
    "Which product earns the most?"
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
