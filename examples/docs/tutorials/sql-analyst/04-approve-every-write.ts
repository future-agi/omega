// Step 4: the analyst may change data, but only after a person says yes. run_write asks for
// approval on every call; the approval handler shows the statement in the terminal and waits.
import { createInterface } from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { runAgent, tool, type ToolApprovalHandler } from "@future-agi/omega-core";
import { describeDatabase, printRun } from "./01-describe-the-database.ts";
import { runQuery } from "./03-guard-the-query-tool.ts";
import { createShop } from "./shop.ts";

export function runWrite(path: string) {
  return tool({
    name: "run_write",
    description: "Run one INSERT, UPDATE or DELETE on the shop database. A person approves each.",
    inputSchema: { sql: "string", why: "string" }, // (1)
    annotations: {
      destructive: true,
      approval: { mode: "always", reason: "Changes data in the shop database." } // (2)
    },
    execute: ({ sql }: { sql: string; why: string }) => {
      const db = new DatabaseSync(path);
      try {
        return { changes: Number(db.prepare(sql).run().changes) };
      } finally {
        db.close();
      }
    }
  });
}

export function terminalApproval(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): ToolApprovalHandler {
  return async (request) => { // (3)
    const { sql, why } = request.arguments;
    output.write(`${request.toolName} wants to change the shop database:\n`);
    output.write(`  ${sql}\n  why: ${why}\n`);
    const terminal = createInterface({ input, output });
    try {
      const answer = await terminal.question("Approve? [y/N] ");
      return answer.trim().toLowerCase() === "y"
        ? { approved: true, reviewerId: "terminal" }
        : { approved: false, reason: "The reviewer declined this change.", reviewerId: "terminal" };
    } finally {
      terminal.close();
    }
  };
}

export async function main(db = createShop(), approveTool = terminalApproval()) {
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about the shop database with SQL, and change it " +
        "with run_write when asked. Revenue counts pending and shipped orders only.",
      model: "openai:gpt-6-luna",
      tools: [describeDatabase(db), runQuery(db), runWrite(db)]
    },
    "Order 1003 came back. Mark it refunded.",
    { approveTool } // (1)
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
