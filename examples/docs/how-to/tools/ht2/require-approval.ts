// How-to: require a person to approve a risky tool call. Each `### Step` on the page includes one
// range of this file, in page order.
import { createInterface } from "node:readline/promises";
import { runAgent, tool, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";

// Step 1: annotate the risky tool.
export const refundOrder = tool({
  name: "refund_order",
  description: "Refund part or all of an order to the customer's card.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: {
    risk: "high",
    approval: { mode: "always", reason: "Refunds move money." } // (1)
  },
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});

// Step 2: ask a person.
export type Ask = (question: string) => Promise<string>;

// One line reader for the whole run, so answers typed or piped ahead are kept in order, also when the
// model asks for two approvals at once.
let terminal: ReturnType<typeof createInterface> | undefined;
let lines: AsyncIterator<string> | undefined;
export async function askOnTerminal(question: string): Promise<string> {
  terminal ??= createInterface({ input: process.stdin });
  lines ??= terminal[Symbol.asyncIterator]();
  process.stdout.write(question);
  const next = await lines.next();
  return next.done === true ? "" : next.value;
}

export function askAPerson(ask: Ask) {
  return async (request: ToolApprovalRequest): Promise<ToolApprovalDecision> => {
    const call = `${request.toolName} ${JSON.stringify(request.arguments)}`;
    const answer = await ask(`Approve ${call}? ${request.reason} [y/N] `); // (1)
    if (answer.trim().toLowerCase() === "y") return { approved: true, reviewerId: "on-call" };
    return { approved: false, reason: "Refused by the reviewer.", reviewerId: "on-call" }; // (2)
  };
}

// Step 3: pass the handler to the run.
export async function main(ask: Ask = askOnTerminal) {
  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Refund what you are asked to, then say what happened in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [refundOrder]
    },
    "Refund order A-17 ($40) and order B-22 ($900).",
    { approveTool: askAPerson(ask) } // (1)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ${call.ok ? "ran" : "refused"}: ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  terminal?.close();
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
