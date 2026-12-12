// OmegaSpendBudgetPolicy: `priceTable`. A table you pass is the only source of prices: a model it
// does not list is refused, even one the built-in table knows.
import {
  OMEGA_KNOWN_MODEL_PRICES,
  knownModelPrice,
  type OmegaSpendBudgetPolicy
} from "@omega/core";
import { runUnder } from "./run-under.ts";

const rates = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 }; // placeholder rates

export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "listed": { maxRunUsd: 0.05, priceTable: { "openai:gpt-4o-mini": rates } },
  "not listed": { maxRunUsd: 0.05, priceTable: { "anthropic:claude-sonnet-4-6": rates } }, // (1)
  "no table": { maxRunUsd: 0.05 } // (2)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, budget] of Object.entries(BUDGETS)) {
    lines.push(`${`${label}:`.padEnd(12)}${await runUnder(budget)}`);
  }
  lines.push(`built-in:   ${Object.keys(OMEGA_KNOWN_MODEL_PRICES).length} models (including openai:gpt-4o-mini, vertex:gemini-3.5-flash)`);
  const regional = knownModelPrice("vertex:gemini-3.5-flash@europe-west4"); // (3)
  lines.push(`regional:   ${JSON.stringify(regional)}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
