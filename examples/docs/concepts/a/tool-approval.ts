// Two checks every tool call passes, in order: its arguments are validated against the tool's
// input schema, then a tool marked destructive goes to your approval handler. A call that fails
// either check never runs; the model gets a failed tool result that says why.
import { runAgent, tool } from "@omega/core";

export async function main() {
  const issued: string[] = [];
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string", amount: "number" }, // (1)
    annotations: { destructive: true }, // (2)
    execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
      issued.push(orderId);
      return { orderId, refunded: amount };
    }
  });

  const result = await runAgent(
    {
      name: "Refund desk",
      instructions: "Refund the order the customer names, then tell them what happened.",
      model: "openai:gpt-4o-mini",
      tools: [refundOrder]
    },
    "Please refund order 42. It cost 900 dollars.",
    {
      approveTool: (request) => { // (3)
        console.log(`approval asked: ${request.toolName} ${JSON.stringify(request.arguments)}`);
        return Number(request.arguments.amount) <= 100
          ? { approved: true }
          : { approved: false, reason: "Refunds over 100 dollars need a manager." };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name} ok=${call.ok}: ${call.error}`);
  console.log(`refunds issued: ${issued.length}`);
  return { result, issued };
}

if (process.argv[1] === import.meta.filename) await main();
