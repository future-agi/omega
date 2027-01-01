// Step 5: the finished analyst, run from the command line. It keeps its database between runs,
// takes the question and the model from the command line, and stops a run that goes on too long.
//   node --import tsx examples/docs/tutorials/sql-analyst/05-analyst.ts "<question>" [vendor:model]
import { runAgent, type ToolApprovalHandler } from "@future-agi/omega-core";
import { describeDatabase, printRun } from "./01-describe-the-database.ts";
import { runQuery } from "./03-guard-the-query-tool.ts";
import { runWrite, terminalApproval } from "./04-approve-every-write.ts";
import { openShop } from "./shop.ts";

export interface AnalystOptions {
  readonly db?: string;
  readonly approveTool?: ToolApprovalHandler;
}

export async function main(
  question = "Which product earns the most?",
  model = "openai:gpt-6-luna",
  { db = openShop(".omega/shop.sqlite"), approveTool = terminalApproval() }: AnalystOptions = {}
) {
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about the shop database with SQL, and change it " +
        "with run_write when asked. Revenue counts pending and shipped orders only. " +
        "If a query fails, fix it and retry. Answer in one or two sentences.",
      model, // (1)
      tools: [describeDatabase(db), runQuery(db), runWrite(db)]
    },
    question,
    { approveTool, maxTurns: 6 } // (2)
  );
  printRun(result);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
