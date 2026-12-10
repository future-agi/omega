// What happens when a tool call cannot run: bad arguments, a body that throws, and a tool the agent
// was not given. None of them fails the run; each becomes a failed tool result the model reads.
import { runAgent, tool } from "@omega/core";

const ORDERS: Record<string, string> = { "A-1": "shipped" };

export const getOrder = tool({
  name: "get_order",
  description: "The status of an order.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => {
    const status = ORDERS[orderId];
    if (status === undefined) throw new Error(`Order ${orderId} not found.`); // (1)
    return { orderId, status };
  }
});

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
});

export async function main() {
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look orders up with get_order.",
      model: "openai:gpt-4o-mini",
      tools: [getOrder] // (2)
    },
    "Check orders 42, A-404 and A-1, and refund A-1.",
    { tools: [refundOrder] } // (3)
  );
  for (const call of result.toolResults) {
    console.log(`${call.id} ${call.name} ok=${call.ok}${call.ok ? "" : ` error=${call.error}`}`);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
