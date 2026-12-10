// Migrate from the OpenAI Agents SDK: `needsApproval` and `state.approve()` / `state.reject()`. The
// tool declares that it asks, and the run's approval handler decides each call before its body runs.
import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order by its id.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: {
    approval: { mode: "always", reason: "Cancelling refunds the customer." } // (1)
  },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, cancelled: true })
});

export const decide: ToolApprovalHandler = async (request) => { // (2)
  if (Number(request.arguments.amountUsd) <= 50) return { approved: true, reviewerId: "policy" };
  const reason = "Orders over 50 USD need a manager.";
  return { approved: false, reason, reviewerId: "policy" }; // (3)
};

export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Cancel the orders you are asked to, then report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [cancelOrder]
    },
    "Cancel order A-1 (20 USD) and order B-2 (400 USD).",
    { approveTool: decide } // (4)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ${JSON.stringify(call.content)}`);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
