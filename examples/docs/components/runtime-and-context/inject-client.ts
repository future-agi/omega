// Give a tool an object, such as a database client, through a closure when you create the tool.
// The per-user values still come from the run's context.
import { runAgent, tool } from "@omega/core";

export interface OrdersClient {
  openOrders(userId: string): Promise<string[]>;
}

export function openOrdersTool(client: OrdersClient) {
  return tool({
    name: "open_orders",
    description: "List the user's open orders.",
    inputSchema: {},
    execute: async (_input, context) => ({
      orders: await client.openOrders(context.userId ?? "anonymous") // (1)
    })
  });
}

export async function main(client: OrdersClient) {
  const result = await runAgent(
    {
      name: "Orders",
      instructions: "Use open_orders.",
      model: "openai:gpt-4o-mini",
      tools: [openOrdersTool(client)] // (2)
    },
    "What orders do I have open?",
    { run: { userId: "user-7" } } // (3)
  );
  console.log(`answer: ${result.content}`);
  return result;
}
