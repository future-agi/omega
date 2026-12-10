// RunAgentOptions: `approveTool`, `approvalRiskThreshold` and `approvalRequired`. A tool marked
// destructive, or at or above the risk threshold, runs only when approveTool says yes.
import { runAgent, tool } from "@omega/core";
import { lookupOrder, refundOrder } from "./order-tools.ts";

const support = {
  name: "Support",
  instructions: "Help with orders.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder, refundOrder]
};

export async function main() {
  const noHandler = await runAgent(support, "Refund order A-1042, 40 dollars."); // (1)

  const withHandler = await runAgent(support, "Refund order A-1042, 40 dollars.", {
    approveTool: (request) => ({ approved: Number(request.arguments.amountUsd) <= 50 }) // (2)
  });

  const emailCustomer = tool({
    name: "email_customer",
    description: "Email the customer.",
    inputSchema: { orderId: "string", text: "string" },
    annotations: { risk: "medium" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, sent: true })
  });
  const asked: string[] = [];
  const mediumGated = await runAgent(
    { ...support, tools: [emailCustomer] },
    "Tell the customer of A-1042 it shipped.",
    {
      approvalRiskThreshold: "medium", // (3)
      approveTool: (request) => {
        asked.push(request.toolName);
        return { approved: true };
      }
    }
  );

  const lookupAsked = await runAgent(support, "Where is order A-1042?", {
    approvalRequired: (tool) => {
      return tool?.name === "lookup_order" ? "order data is private" : undefined; // (4)
    },
    approveTool: (request) => {
      asked.push(`${request.toolName}: ${request.reason}`);
      return { approved: false, reason: "not during the audit" };
    }
  });

  return { noHandler, withHandler, mediumGated, lookupAsked, asked };
}

if (process.argv[1] === import.meta.filename) await main();
