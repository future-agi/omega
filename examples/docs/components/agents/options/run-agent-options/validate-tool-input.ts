// RunAgentOptions: `validateToolInput`. By default a call whose arguments break the tool's input
// schema is refused before `execute` runs, and the model is told why. `false` lets it through.
import { runAgent, tool } from "@omega/core";

export async function main() {
  const received: unknown[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => {
      received.push(orderId);
      return { orderId, status: "shipped" };
    }
  });
  const support = {
    name: "Support",
    instructions: "Call lookup_order.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };

  const question = "Where is order 1042?";
  const checked = await runAgent(support, question); // (1)
  const unchecked = await runAgent(support, question, { validateToolInput: false }); // (2)
  return { checked, unchecked, received };
}

if (process.argv[1] === import.meta.filename) await main();
