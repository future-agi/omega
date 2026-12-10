// Cost and budgets, smallest example: one run under a US-dollar cap, with the spend the budget
// recorded for each model call and the usage the run returns.
import { InMemoryTraceSink, runAgent, tool } from "@omega/core";

// Your vendor's price per million tokens. These are placeholder rates, not any vendor's.
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Order support",
      instructions: "Call lookup_order, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: [lookupOrder]
    },
    "Where is order A-1042?",
    {
      spendBudget: { maxRunUsd: 0.01, priceTable: { "openai:gpt-4o-mini": PRICE } }, // (1)
      trace
    }
  );
  for (const event of trace.events) {
    if (event.kind === "model.spend_budget.reserved") { // (2)
      console.log(`reserved: output cap ${event.data.maxOutputTokens}`);
    } else if (event.kind === "model.spend_budget.settled") { // (3)
      console.log(`settled:  charged $${Number(event.data.costUsd).toFixed(6)}`);
    }
  }
  console.log(`usage: ${JSON.stringify(result.usage)}`); // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
