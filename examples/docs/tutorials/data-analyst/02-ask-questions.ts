// Step 2: an analyst agent over the table. It reads the columns, writes its own SQL, runs it on a
// read-only connection, and is told to quote only figures SQLite returned.
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import {
  createProviderFromModel,
  runAgent,
  tool,
  type JsonValue,
  type ModelProvider,
  type RunOutput
} from "@future-agi/omega-core";
import { loadSales, type ImportedTable } from "./01-load-the-csv.ts";

export const MAX_ROWS = 50;
export type Row = Record<string, JsonValue>;

const json = (value: SQLOutputValue): JsonValue =>
  typeof value === "bigint" ? Number(value) : value instanceof Uint8Array ? "<blob>" : value;

/** Run one SELECT on a read-only connection: at most MAX_ROWS rows, and whether there were more. */
export function query(path: string, sql: string): { rows: Row[]; truncated: boolean } {
  const select = sql.trim().replace(/;\s*$/, "");
  if (!/^(select|with)\b/i.test(select)) throw new Error("Send one SELECT: this tool only reads.");
  const db = new DatabaseSync(path, { readOnly: true }); // (1)
  try {
    const rows = db.prepare(`SELECT * FROM (${select}) LIMIT ${MAX_ROWS + 1}`).all();
    const jsonRows = rows.map((row) => Object.fromEntries(
      Object.entries(row).map(([column, value]) => [column, json(value)])
    ));
    return { rows: jsonRows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS };
  } catch (error) {
    throw new Error(`${(error as Error).message}. Check the columns with describe_table.`); // (2)
  } finally {
    db.close();
  }
}

export function describeTable(data: ImportedTable) {
  return tool({
    name: "describe_table",
    description: `List the ${data.table} table's columns, its row count and three sample rows.`,
    inputSchema: {},
    annotations: { readOnly: true },
    execute: () => ({
      table: data.table,
      columns: data.columns.map(({ name, type }) => ({ name, type })),
      rows: data.rows,
      sample: query(data.path, `SELECT * FROM "${data.table}" LIMIT 3`).rows
    })
  });
}

export function runQuery(data: ImportedTable) {
  return tool({
    name: "run_query",
    description: `Run one SELECT on the ${data.table} table. Returns ${MAX_ROWS} rows at most.`,
    inputSchema: { sql: "string" },
    annotations: { readOnly: true }, // (1)
    execute: ({ sql }: { sql: string }) => query(data.path, sql)
  });
}

/** The analyst's instructions: work out every figure in SQL, and quote only what came back. */
export function analystInstructions(table: string) {
  return `You answer questions about the ${table} table with SQL. Look at the table first. ` +
    "Compute every figure in SQL, and quote only figures run_query returned."; // (2)
}

/** Print each tool call the model made, whether it worked, its SQL, and the answer. */
export function printRun(result: RunOutput) {
  for (const call of result.messages.flatMap((message) => message.toolCalls ?? [])) {
    const outcome = result.toolResults.find((toolResult) => toolResult.id === call.id);
    console.log(`${call.name} ${outcome?.ok ? "ok" : `failed: ${outcome?.error}`}`);
    if (typeof call.arguments.sql === "string") console.log(`  ${call.arguments.sql}`);
  }
  console.log(`answer: ${result.content}`);
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  sales = loadSales()
) {
  const result = await runAgent(
    {
      name: "Data analyst",
      instructions: analystInstructions(sales.table),
      model: provider.id,
      tools: [describeTable(sales), runQuery(sales)]
    },
    "Which region grew the most from January to June?",
    { providers: [provider] }
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
