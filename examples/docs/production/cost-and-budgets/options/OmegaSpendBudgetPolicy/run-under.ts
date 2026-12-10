// OmegaSpendBudgetPolicy examples: run the order-support agent under one budget and describe, from
// the run's trace, what the budget did to each call. Shared by the option examples in this folder.
import {
  InMemoryTraceSink,
  OmegaSpendBudgetExceededError,
  runAgent,
  tool,
  type OmegaSpendBudgetPolicy
} from "@omega/core";

export const PRICES = { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } };

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

/** What one budget did: the cap each call was reserved with, and the refusal, if any. */
export async function runUnder(spendBudget: OmegaSpendBudgetPolicy): Promise<string> {
  const trace = new InMemoryTraceSink();
  const agent = {
    name: "Order support",
    instructions: "Call lookup_order, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [lookupOrder]
  };
  const caps = () =>
    trace.events
      .filter((event) => event.kind === "model.spend_budget.reserved")
      .map((event) => event.data.maxOutputTokens)
      .join(", ");
  try {
    const result = await runAgent(agent, "Where is order A-1042?", { spendBudget, trace });
    const cost = result.usage?.costUsd;
    const warned = trace.events.filter((e) => e.kind === "model.spend_budget.warned").length;
    const parts = ["answered", caps() === "" ? "no caps" : `caps ${caps()}`];
    if (warned > 0) parts.push(`${warned} warnings`);
    parts.push(cost === undefined ? "no cost" : `cost $${cost.toFixed(6)}`);
    return parts.join("; ");
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
    const call = trace.events.filter((e) => e.kind === "model.spend_budget.reserved").length + 1;
    const { dimension, limit, projected } = error;
    return `refused before call ${call}: ${dimension}, limit ${limit}, projected ${projected}`;
  }
}

export async function main() {
  return runUnder({ maxRunUsd: 0.01, priceTable: PRICES });
}

if (process.argv[1] === import.meta.filename) await main();
