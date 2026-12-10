// OmegaSpendBudgetPolicy: `maxRunUsd` and `maxRunTokens`. Each limit is checked before every call
// against what the run has spent plus the call's worst case; with both set, the first crossed wins.
import type { OmegaSpendBudgetPolicy } from "@omega/core";
import { PRICES, runUnder } from "./run-under.ts";

export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "maxRunUsd 0.01": { maxRunUsd: 0.01, priceTable: PRICES }, // (1)
  "maxRunUsd 0.0035": { maxRunUsd: 0.0035, priceTable: PRICES },
  "maxRunTokens 2000": { maxRunTokens: 2000, priceTable: PRICES }, // (2)
  "maxRunTokens 800": { maxRunTokens: 800, priceTable: PRICES },
  "both": { maxRunUsd: 0.05, maxRunTokens: 800, priceTable: PRICES } // (3)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, budget] of Object.entries(BUDGETS)) {
    lines.push(`${`${label}:`.padEnd(19)}${await runUnder(budget)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
