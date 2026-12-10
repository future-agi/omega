// How-to "Cap spend": a run that may not spend more than a set number of US dollars. Each
// `### Step` of the page (docs/public-docs/how-to/models/cap-spend.md) includes one range, in
// page order.
import { InMemoryTraceSink, OmegaSpendBudgetExceededError, runAgent, tool } from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const orderSupport = {
  name: "Order support",
  instructions: "Call lookup_order, then answer in one sentence.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder]
};

// Step 1: price the model, under the id the agent names.
const PRICES = {
  "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } // (1)
};

// Step 2: put the cap on the run, and read what the run spent.
export async function ask(question: string, maxRunUsd: number) {
  const result = await runAgent(orderSupport, question, {
    spendBudget: { maxRunUsd, priceTable: PRICES } // (1)
  });
  console.log(`answer: ${result.content}`);
  console.log(`spent: $${result.usage?.costUsd?.toFixed(6)}`); // (2)
  return result;
}

// Step 3: catch the refusal.
export async function main(maxRunUsd = 0.01) {
  try {
    return await ask("Where is order A-1042?", maxRunUsd);
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error; // (1)
    console.log(`refused (${error.dimension}): ${error.message}`); // (2)
    return error;
  }
}

// Variation: a token cap. A paid model still needs its price, or the first call is refused.
export async function tokenCapped(maxRunTokens: number) {
  return runAgent(orderSupport, "Where is order A-1042?", {
    spendBudget: { maxRunTokens, priceTable: PRICES }
  });
}

// Variation: warn instead of refuse. Every call is sent, and the trace records each warning.
export async function warnOnly(maxRunUsd: number) {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(orderSupport, "Where is order A-1042?", {
    spendBudget: { maxRunUsd, priceTable: PRICES, mode: "warn" }, // (1)
    trace
  });
  const warned = trace.events.filter((event) => event.kind === "model.spend_budget.warned"); // (2)
  console.log(`answer: ${result.content} (${warned.length} warnings)`);
  return { result, warned };
}

if (process.argv[1] === import.meta.filename) await main(Number(process.argv[2] ?? 0.01));
