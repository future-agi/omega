// Provider portability: one agent definition, three vendors. Only the model string changes; the
// instructions, the tool and the run code stay the same, and each vendor gets its own wire format.
import { runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order's shipping status by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", carrier: "DHL" })
});

export async function main(
  models = ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "groq:openai/gpt-oss-120b"]
) {
  const results = [];
  for (const model of models) {
    const result = await runAgent(
      {
        name: "Order desk",
        instructions: "Call lookup_order, then answer in one sentence.",
        model, // (1)
        tools: [lookupOrder]
      },
      "Where is order A-17?"
    );
    console.log(`${model}: ${result.content}`);
    results.push(result);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv.length > 2 ? process.argv.slice(2) : undefined);
}
