// How-to: read the tokens each run used, price them, and add them up across runs. Each `### Step`
// of the page includes one range of this file, in order.
// Step 1, with the imports: an agent, and a budget that prices its tokens.
import {
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  runAgent,
  tool,
  type ModelUsage,
  type OmegaSpendBudgetPolicy
} from "@omega/core";

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const support = {
  name: "Support",
  instructions: "Answer in one sentence. Use lookup_order for order questions.",
  model: "openai:gpt-4o-mini",
  tools: [lookupOrder]
};

export const BUDGET: OmegaSpendBudgetPolicy = {
  maxRunUsd: 0.05, // (1)
  priceTable: { "openai:gpt-4o-mini": { inputPerMillionUsd: 5, outputPerMillionUsd: 20 } } // (2)
};

// Step 2: read each run's usage, and keep a running total.
export async function main(questions = ["Where is order A-1042?", "How long do refunds take?"]) {
  let total: ModelUsage = {};
  for (const question of questions) {
    const result = await runAgent(support, question, { spendBudget: BUDGET });
    console.log(`${question} ${JSON.stringify(result.usage)}`); // (1)
    total = addUsage(total, result.usage);
  }
  console.log(`total: ${JSON.stringify(total)}`);
  return total;
}

// Step 3: add one run's usage to a total.
const FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "totalTokens", "costUsd"
] as const;

export function addUsage(total: ModelUsage, usage: ModelUsage | undefined): ModelUsage {
  if (usage === undefined) return total; // (1)
  const sum: Partial<Record<(typeof FIELDS)[number], number>> = { ...total };
  for (const field of FIELDS) {
    const value = usage[field];
    if (value !== undefined) sum[field] = (sum[field] ?? 0) + value; // (2)
  }
  return sum;
}

// Variation: a ledger counts every call, including the calls of runs that fail.
export async function countWithALedger(questions: readonly string[]) {
  const ledger = createSpendBudgetLedger({ id: "support-usage", policy: BUDGET });
  const model = createSpendBudgetedModelProvider(
    createProviderFromModel("openai:gpt-4o-mini"),
    ledger // (1)
  );
  for (const question of questions) {
    await runAgent({ ...support, model: model.id }, question, { providers: [model] }).catch(
      (error: unknown) => console.log(`failed: ${(error as Error).message}`)
    );
  }
  return ledger.snapshot(); // (2)
}

if (process.argv[1] === import.meta.filename) await main();
