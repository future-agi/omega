import type { OmegaModelPrice, OmegaSpendEstimate, SettledTokenUsage } from "./spend-budget.js";
import type { ModelUsage } from "./types.js";

export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.ceil(value) : undefined;
}

/** Visible output and separately reported reasoning are both generated, billed output. */
export function reportedBilledOutput(usage: ModelUsage | undefined): number | undefined {
  const output = tokenCount(usage?.outputTokens);
  const reasoning = tokenCount(usage?.reasoningTokens);
  return output === undefined && reasoning === undefined ? undefined : (output ?? 0) + (reasoning ?? 0);
}

/** Output that counts against a call's `maxOutputTokens`: the billed output less what a compaction pass wrote (`compactionOutputTokens`). */
export function outputAgainstCap(usage: ModelUsage | undefined, output: number): number {
  const compaction = tokenCount(usage?.compactionOutputTokens) ?? 0;
  return Math.max(0, output - compaction);
}

/**
 * Keep the proven cache components separate from an inferred input/output split. Pricing a guessed
 * split as ordinary input/output and then clamping cache counts to it loses both their lower bounds
 * and the premium tariff on the unexplained remainder. Both settlement APIs use this one calculation.
 */
export function normalizeUsageForSettlement(
  usage: ModelUsage | undefined,
  estimate: OmegaSpendEstimate,
  price: OmegaModelPrice | undefined
): { usage: SettledTokenUsage; usedEstimate: boolean; usd: number | undefined } {
  const reportedInput = tokenCount(usage?.inputTokens);
  const outputLowerBound = reportedBilledOutput(usage) ?? 0;
  // A reasoning count alone does not say how much visible output was generated. It is a lower
  // bound, not a complete output side from which input can be inferred by subtraction.
  const reportedOutput = tokenCount(usage?.outputTokens) === undefined ? undefined : outputLowerBound;
  const reportedTotal = tokenCount(usage?.totalTokens);
  const read = tokenCount(usage?.cacheReadInputTokens) ?? 0;
  const write = tokenCount(usage?.cacheWriteInputTokens) ?? 0;
  const write1h = Math.min(tokenCount(usage?.cacheWrite1hInputTokens) ?? 0, write);
  const premiumInputRate = price === undefined ? 0 : Math.max(
    price.inputPerMillionUsd, price.cacheReadPerMillionUsd ?? 0, price.cacheWritePerMillionUsd ?? 0,
    write1h > 0 ? oneHourWriteRate(price) : 0
  );
  const outputIsDearer = price !== undefined && price.outputPerMillionUsd > 0 && price.outputPerMillionUsd >= premiumInputRate;
  const completeSplit = reportedInput !== undefined && reportedOutput !== undefined;
  let inputTokens: number;
  let outputTokens: number;
  let usedEstimate = !completeSplit;

  if (completeSplit) {
    inputTokens = reportedInput;
    outputTokens = reportedOutput;
  } else if (reportedInput !== undefined && reportedTotal !== undefined) {
    inputTokens = reportedInput;
    outputTokens = Math.max(outputLowerBound, reportedTotal - reportedInput);
  } else if (reportedOutput !== undefined && reportedTotal !== undefined) {
    outputTokens = reportedOutput;
    inputTokens = Math.max(0, reportedTotal - reportedOutput);
  } else if (reportedTotal !== undefined) {
    // A cache breakdown proves input even when no aggregate input count was reported. Only the
    // remainder is ambiguous; known cache tokens must never be reassigned to cheap output.
    inputTokens = read + write;
    outputTokens = outputLowerBound;
    const remainder = Math.max(0, reportedTotal - inputTokens - outputTokens);
    if (outputIsDearer) outputTokens += remainder;
    else inputTokens += remainder;
  } else {
    inputTokens = reportedInput ?? Math.max(estimate.inputTokens, read + write);
    outputTokens = reportedOutput ?? Math.max(estimate.reservedOutputTokens, outputLowerBound);
  }

  const unexplained = Math.max(0, (reportedTotal ?? 0) - inputTokens - outputTokens);
  if (unexplained > 0) {
    if (outputIsDearer) outputTokens += unexplained;
    else inputTokens += unexplained;
    usedEstimate = true;
  }
  return {
    usage: { inputTokens, outputTokens, totalTokens: Math.max(reportedTotal ?? 0, inputTokens + outputTokens) },
    usedEstimate,
    usd: price === undefined
      // A model the table cannot price: the call's reservation estimate is the floor, so a reported cost cannot charge less.
      ? estimate.usd === undefined ? undefined : Math.max(billedUsd(usage) ?? 0, estimate.usd)
      // A priced model: the larger of the table price and the reported cost.
      : Math.max(billedUsd(usage) ?? 0, settlementUsd(
        inputTokens, outputTokens, completeSplit ? reportedInput : 0, read, write, write1h, price, premiumInputRate
      ))
  };
}

/**
 * The charge OpenRouter reported for the call (`providerReportedCost`), when the usage carries a finite one from 0 to 1e6 and the
 * call did not use the caller's own provider key. A BYOK call reports OpenRouter's fee only, so it is priced from the table.
 * It does not lower a charge: the ledger takes the larger of this figure and its own price or reservation estimate.
 */
export function billedUsd(usage: ModelUsage | undefined): number | undefined {
  const cost = usage?.providerReportedCost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 || cost > 1e6) return undefined;
  return usage?.providerReportedByok === true ? undefined : cost;
}

function settlementUsd(
  inputTokens: number,
  outputTokens: number,
  exactInputTokens: number,
  read: number,
  write: number,
  write1h: number,
  price: OmegaModelPrice,
  premiumInputRate: number
): number {
  // A complete split can settle at its actual ordinary/cache rates. Inferred or estimated input,
  // including any unexplained total, retains the highest applicable tariff until classified.
  let exactRemaining = exactInputTokens;
  let uncertainRemaining = inputTokens - exactInputTokens;
  let inputUsd = 0;
  const classes = [
    { tokens: read, rate: price.cacheReadPerMillionUsd ?? price.inputPerMillionUsd },
    { tokens: write - write1h, rate: price.cacheWritePerMillionUsd ?? price.inputPerMillionUsd },
    { tokens: write1h, rate: oneHourWriteRate(price) }
  ].sort((a, b) => b.rate - a.rate);
  for (const { tokens, rate } of classes) {
    // Preserve the existing malformed-report safeguard: a cache breakdown cannot discount more
    // than an explicitly reported/derived input count, and the dearer cache class is retained first.
    const exact = Math.min(tokens, exactRemaining);
    const uncertain = Math.min(tokens - exact, uncertainRemaining);
    exactRemaining -= exact;
    uncertainRemaining -= uncertain;
    inputUsd += ((exact + uncertain) / 1_000_000) * rate;
  }
  return inputUsd + (exactRemaining / 1_000_000) * price.inputPerMillionUsd +
    (uncertainRemaining / 1_000_000) * premiumInputRate + (outputTokens / 1_000_000) * price.outputPerMillionUsd;
}

/** The one-hour cache-write rate: the price's own, else twice the input rate (as `cacheWrite1hRate` in spend-budget.ts; no import, to avoid a cycle). */
function oneHourWriteRate(price: OmegaModelPrice): number {
  return price.cacheWrite1hPerMillionUsd ?? price.inputPerMillionUsd * 2;
}

/**
 * Usage whose provider reported more cached tokens than input. Its reader capped the counts at the input, which is what
 * the settled cost uses; a record must not state them as reported. Kept by identity, so the usage itself does not change.
 */
const cappedCacheReports = new WeakSet<ModelUsage>();

/** Returns `usage`, noted when `reportedCached`, the cached tokens before the cap, is more than its input. */
export function noteCappedCacheReport(usage: ModelUsage, reportedCached: number): ModelUsage {
  if (reportedCached > (usage.inputTokens ?? 0)) cappedCacheReports.add(usage);
  return usage;
}

/** Returns `usage`, a copy or a sum of `parts`, noted when one of them is. */
export function carryCappedCacheReport(parts: readonly (ModelUsage | undefined)[], usage: ModelUsage): ModelUsage {
  if (parts.some((part) => part !== undefined && cappedCacheReports.has(part))) cappedCacheReports.add(usage);
  return usage;
}

/**
 * The cache counts the provider reported, for a record that carries `inputTokens` as its input count. They are a
 * breakdown of that count: a report that is not (more cached than input, negative, not a whole number) gives
 * undefined, as does one with no cache count. A caller never fails the call over it.
 */
export function cachedInputUsage(
  usage: ModelUsage | undefined,
  inputTokens: number | undefined
): Pick<ModelUsage, "cacheReadInputTokens" | "cacheWriteInputTokens" | "cacheWrite1hInputTokens"> | undefined {
  if (usage !== undefined && cappedCacheReports.has(usage)) return undefined;
  const read = usage?.cacheReadInputTokens;
  const write = usage?.cacheWriteInputTokens;
  const write1h = usage?.cacheWrite1hInputTokens;
  const reported = [read, write, write1h].filter((count) => count !== undefined);
  if (reported.length === 0 || inputTokens === undefined || !reported.every((count) => Number.isSafeInteger(count) && count >= 0) ||
    (read ?? 0) + (write ?? 0) > inputTokens || (write1h ?? 0) > (write ?? 0)) {
    return undefined;
  }
  return {
    ...(read !== undefined ? { cacheReadInputTokens: read } : {}),
    ...(write !== undefined ? { cacheWriteInputTokens: write } : {}),
    ...(write1h !== undefined ? { cacheWrite1hInputTokens: write1h } : {})
  };
}
