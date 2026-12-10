// OmegaSpendBudgetPolicy: `reserveOutputTokens`, the output each call's worst case reserves. In
// block mode it is also the call's output cap, lowered when the budget cannot pay for all of it.
import type { OmegaSpendBudgetPolicy } from "@omega/core";
import { PRICES, runUnder } from "./run-under.ts";

export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "$0.05, default (1024)": { maxRunUsd: 0.05, priceTable: PRICES }, // (1)
  "$0.05, 256": { maxRunUsd: 0.05, reserveOutputTokens: 256, priceTable: PRICES },
  "1600 tokens, default": { maxRunTokens: 1600, priceTable: PRICES }, // (2)
  "1600 tokens, 256": { maxRunTokens: 1600, reserveOutputTokens: 256, priceTable: PRICES }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, budget] of Object.entries(BUDGETS)) {
    lines.push(`${`${label}:`.padEnd(23)}${await runUnder(budget)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
