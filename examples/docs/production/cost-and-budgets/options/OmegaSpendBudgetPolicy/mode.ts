// OmegaSpendBudgetPolicy: `mode`. "block" refuses the call that would pass a limit; "warn" lets
// every call through with no output cap and records a warning for each overrun instead.
import type { OmegaSpendBudgetPolicy } from "@omega/core";
import { PRICES, runUnder } from "./run-under.ts";

export const BUDGETS: Record<string, OmegaSpendBudgetPolicy> = {
  "block": { maxRunTokens: 400, priceTable: PRICES }, // (1)
  "warn": { maxRunTokens: 400, priceTable: PRICES, mode: "warn" }, // (2)
  "warn, within the limit": { maxRunUsd: 1, priceTable: PRICES, mode: "warn" }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, budget] of Object.entries(BUDGETS)) {
    lines.push(`${`${label}:`.padEnd(24)}${await runUnder(budget)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
