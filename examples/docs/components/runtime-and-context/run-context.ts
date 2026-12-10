// Pass an object, such as a database client, to a tool for one run through the `runContext` run option.
// The tool reads it from its context; the run's identity fields still come from the same context.
import { runAgent, tool } from "@omega/core";

export interface OrdersClient {
  openOrders(userId: string): Promise<string[]>;
}

export interface RunDeps {
  orders: OrdersClient;
}

export const openOrdersTool = tool({
  name: "open_orders",
  description: "List the user's open orders.",
  inputSchema: {},
  execute: async (_input, context) => {
    const deps = context.runContext as RunDeps; // (1)
    return { orders: await deps.orders.openOrders(context.userId ?? "anonymous") };
  }
});

export async function main(deps: RunDeps) {
  const result = await runAgent(
    {
      name: "Orders",
      instructions: "Use open_orders.",
      model: "openai:gpt-4o-mini",
      tools: [openOrdersTool] // (2)
    },
    "What orders do I have open?",
    { run: { userId: "user-7", runContext: deps } } // (3)
  );
  console.log(`answer: ${result.content}`);
  return result;
}
