// Ask the shop analyst two things: which product earns the most, and to mark a pending order shipped.
// With no key a scripted model plays the analyst, including one mistake: a DELETE sent to the read tool.
import { runAgent, type RunOutput, type ToolApprovalHandler } from "@omega/core";
import { toolOutputs, liveOrScripted } from "@omega/core/testing";
import { createShop } from "./shop.ts";
import { describeDatabase, runQuery, runWrite } from "./tools.ts";

const REVENUE =
  "SELECT p.name, SUM(o.quantity * p.price_usd) AS revenue FROM orders o JOIN products p ON p.id = o.product_id " +
  "WHERE o.status IN ('pending', 'shipped') GROUP BY p.name ORDER BY revenue DESC";
const WRITE = "UPDATE orders SET status = 'shipped' WHERE id = 1005";

export const QUESTION = "Which product earns the most? Also mark order 1005 as shipped.";

const call = (id: string, name: string, args: Record<string, string>) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });

export function createModel() {
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8),
    scripted: {
      id: "scripted-analyst",
      turns: [
        call("c1", "describe_database", {}),
        call("c2", "run_query", { sql: "DELETE FROM orders WHERE status = 'cancelled'" }),
        call("c3", "run_query", { sql: REVENUE }),
        call("c4", "run_write", { sql: WRITE, why: "The customer's parcel left the warehouse." }),
        (request) => {
          const rows = toolOutputs<{ rows?: { name: string; revenue: number }[] }>(request).find((entry) => entry.output.rows)?.output.rows ?? [];
          const write = toolOutputs(request).at(-1)?.output as { approval?: string; result?: { changes: number } };
          const done = write?.approval === "rejected" ? "I could not change order 1005: a reviewer declined it." : "Order 1005 is now marked shipped.";
          return { content: `${rows[0]?.name} earns the most, $${rows[0]?.revenue} of revenue from pending and shipped orders. ${done}` };
        }
      ]
    }
  });
}

/** Approves exactly one statement; declines everything else, with a reason the model can read. */
export const approveOnly = (statement: string): ToolApprovalHandler => (request) =>
  request.arguments.sql === statement ? { approved: true, reviewerId: "demo-reviewer" } : { approved: false, reason: "The reviewer declined this change.", reviewerId: "demo-reviewer" };

export function summarize(result: RunOutput): string[] {
  const lines: string[] = [];
  for (const entry of result.messages.flatMap((message) => message.toolCalls ?? [])) {
    const outcome = result.toolResults.find((toolResult) => toolResult.id === entry.id);
    lines.push(`${entry.name} ${outcome?.ok ? "ok" : `failed: ${outcome?.error}`}`);
    if (typeof entry.arguments.sql === "string") lines.push(`  ${entry.arguments.sql}`);
  }
  lines.push(`answer: ${result.content}`);
  return lines;
}

export async function run(approveTool: ToolApprovalHandler = approveOnly(WRITE)) {
  const file = createShop();
  const model = createModel();
  const result = await runAgent(
    {
      name: "SQL analyst",
      instructions: "You answer questions about the shop database with SQL, and change it with run_write when asked. Revenue counts pending and shipped orders only. If a query fails, fix it and retry. Answer in one or two sentences.",
      model: model.id,
      tools: [describeDatabase(file), runQuery(file), runWrite(file)]
    },
    QUESTION,
    { providers: [model], approveTool, maxTurns: 8 }
  );
  return { file, result };
}

if (process.argv[1] === import.meta.filename) {
  console.log(`you: ${QUESTION}`);
  for (const line of summarize((await run()).result)) console.log(line);
}
