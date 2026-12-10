// The smallest agent on the agents page: one tool, defined with agent() and run once with
// runAgent. The model is a `vendor:model` string, so runAgent builds OpenAI's provider and reads
// OPENAI_API_KEY.
import { agent, runAgent, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({
      orderId,
      status: "shipped",
      eta: "2 October"
    })
  });

  const support = agent({
    name: "Order support",
    instructions: "Answer questions about orders. Call lookup_order before you answer.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  });

  const result = await runAgent(support, "Where is order A-1042?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
