// ToolApprovalRequest: what the handler is told about each gated call.
import { runAgent, tool, type ToolApprovalRequest } from "@omega/core";

export const refund = tool({
  name: "refund",
  description: "Refund part of an order.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: { risk: "medium", approval: { mode: "on-risk" } },
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    orderId,
    refundedUsd: amountUsd
  })
});

export async function main() {
  const seen: ToolApprovalRequest[] = [];
  await runAgent(
    {
      name: "Support agent",
      instructions: "Refund when the customer is owed money.",
      model: "openai:gpt-4o-mini",
      tools: [refund]
    },
    "Refund $30 on order A-7.",
    {
      approvalRiskThreshold: "medium",
      approveTool: (request) => {
        seen.push(request); // (1)
        return { approved: Number(request.arguments.amountUsd) <= 50 }; // (2)
      }
    }
  );
  return seen;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
