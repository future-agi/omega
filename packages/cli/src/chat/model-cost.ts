/**
 * W3-10 — cost-aware model picking: turn the operator's OWN metered token volume into a projected
 * `≈ $/day` per candidate model, so the picker quotes *your* usage instead of anonymous list prices.
 *
 * Pure + injectable: the caller supplies a {@link UsageVolume} (a token total over a window — in
 * production the last-7-day slice of the metered usage feed) and, optionally, a rate table. Nothing
 * here touches the network or the billing service; tests inject a fixed volume.
 *
 * HONESTY RULES this module enforces:
 *  - A model gets a `$/day` label ONLY when the rate table has a REAL rate for it (see
 *    {@link findModelRate}). An unknown/unpriced model shows no number — we never quote the house
 *    fallback rate as if it were that model's price.
 *  - With no metered volume there is nothing to project, so every estimate is `undefined` — the guard
 *    quotes your meter or it stays silent; it never invents a figure.
 *  - {@link CLI_MODEL_RATES} holds vendor list prices only: `@omega/core`'s `OMEGA_MODEL_LIST_PRICES`,
 *    each read from the vendor's price page on a recorded date, keyed by the bare model id the picker
 *    lists. They are not provisional. A rate from the models.dev catalog (`model-catalog.ts`) is.
 */
import { knownModelPrice, OMEGA_MODEL_LIST_PRICES } from "@omega/core";
import { chatModelPrice } from "./turn-cost.js";

/** A per-model token rate (USD per 1,000,000 tokens). `provisional` marks a rate that is not a vendor list price. */
export interface ModelRate {
  readonly inputPer1MUsd: number;
  readonly outputPer1MUsd: number;
  readonly provisional: boolean;
}

/** A `modelId → rate` lookup. Injectable, so a caller can price against its own negotiated rates. */
export type ModelRateTable = Readonly<Record<string, ModelRate>>;

/** The house model (Omega runs Vertex Gemini). A volume with no explicit model prices against this. */
export const DEFAULT_COST_MODEL_ID = "gemini-3.5-flash";

/**
 * The documented, owner-reviewable input:output mix used to blend a TOTAL-only token count into one
 * rate. Agent workloads are input-heavy.
 */
export const DEFAULT_TOKEN_BLEND = { input: 0.8, output: 0.2 } as const;

/** Default window the metered volume covers when a caller omits {@link UsageVolume.windowDays}. */
export const DEFAULT_USAGE_WINDOW_DAYS = 7;

/**
 * The vendor list prices `@omega/core` carries (`OMEGA_MODEL_LIST_PRICES`), by the bare model id the
 * picker lists: `gemini-3.5-flash` is Vertex AI's global price, `google/gemini-3.5-flash` OpenRouter's.
 * A model whose entries disagree (none today) is left out rather than given one vendor's price.
 */
export const CLI_MODEL_RATES: ModelRateTable = Object.freeze(Object.fromEntries(
  [...new Set(OMEGA_MODEL_LIST_PRICES.flatMap((listed) => listed.ids)
    .filter((id) => !id.includes("@"))
    .map((id) => id.slice(id.indexOf(":") + 1)))]
    .flatMap((model) => {
      const price = chatModelPrice(model);
      return price === undefined ? []
        : [[model, { inputPer1MUsd: price.inputPerMillionUsd, outputPer1MUsd: price.outputPerMillionUsd, provisional: false }] as const];
    })
));

/**
 * The list prices of one vendor's own route (`<vendor>:<model>` ids), by bare model id: what the picker
 * layers over the models.dev catalog for that vendor's rows, so a row is never given another vendor's price.
 */
export function cliModelRatesForVendor(vendor: string): ModelRateTable {
  const rows: Record<string, ModelRate> = {};
  for (const listed of OMEGA_MODEL_LIST_PRICES) {
    for (const id of listed.ids) {
      if (!id.startsWith(`${vendor}:`) || id.includes("@")) continue;
      rows[id.slice(vendor.length + 1)] = {
        inputPer1MUsd: listed.price.inputPerMillionUsd,
        outputPer1MUsd: listed.price.outputPerMillionUsd,
        provisional: false
      };
    }
  }
  return rows;
}

/** Hard fallback so {@link resolveModelRate} never returns undefined: the house model's Vertex AI list price. */
const HOUSE_PRICE = knownModelPrice(`vertex:${DEFAULT_COST_MODEL_ID}`)!;
const HOUSE_FALLBACK_RATE: ModelRate = { inputPer1MUsd: HOUSE_PRICE.inputPerMillionUsd, outputPer1MUsd: HOUSE_PRICE.outputPerMillionUsd, provisional: false };

/** The operator's OWN token usage over a window — in production, the last-7-day slice of the meter. */
export interface UsageVolume {
  /** INPUT (prompt) tokens over the window. */
  readonly inputTokens?: number;
  /** OUTPUT (completion) tokens over the window. */
  readonly outputTokens?: number;
  /** TOTAL tokens over the window — used with {@link DEFAULT_TOKEN_BLEND} when no split is supplied. */
  readonly totalTokens?: number;
  /** How many days the totals cover (default {@link DEFAULT_USAGE_WINDOW_DAYS}). Clamped to ≥1. */
  readonly windowDays?: number;
}

/** A priced projection for one model at the operator's volume. */
export interface ModelCostEstimate {
  readonly modelId: string;
  /** Projected USD per day at the operator's windowed volume. Finite, ≥0. */
  readonly dailyUsd: number;
  /** Rendered label, e.g. `≈ $3.10/day`. */
  readonly label: string;
  /** True when the underlying rate is not a vendor list price (a models.dev catalog rate). */
  readonly provisional: boolean;
}

/** A cheaper same-vendor model to suggest instead of an expensive pick (the "did-you-mean"). */
export interface CheaperAlternative {
  readonly modelId: string;
  readonly dailyUsd: number;
  /** USD/day saved versus the target at the operator's volume. */
  readonly savingUsd: number;
  readonly label: string;
}

/** Minimum fractional saving for a model to qualify as a "did-you-mean cheaper" suggestion (40%). */
export const CHEAPER_MIN_FRACTION = 0.4;

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Days the volume covers, clamped to a sane floor of 1 (never divide by 0 / a bogus window). */
export function usageWindowDays(volume: UsageVolume): number {
  const raw = volume.windowDays;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return raw;
  }
  return DEFAULT_USAGE_WINDOW_DAYS;
}

/** True when the volume carries any positive token count worth projecting. */
export function hasUsageVolume(volume: UsageVolume | undefined): volume is UsageVolume {
  if (volume === undefined) {
    return false;
  }
  return nonNegative(volume.inputTokens) + nonNegative(volume.outputTokens) + nonNegative(volume.totalTokens) > 0;
}

/**
 * Exact rate for a model, or `undefined` when the table has no REAL rate for it (never a fallback). Only the table's own
 * entries are rates, so a name such as `toString` or `__proto__` names no model.
 */
export function findModelRate(modelId: string, table: ModelRateTable = CLI_MODEL_RATES): ModelRate | undefined {
  return Object.hasOwn(table, modelId) ? table[modelId] : undefined;
}

/** Resolve a rate to price against: {@link findModelRate}, else the house model, else a hard fallback. Never undefined. */
export function resolveModelRate(modelId: string | undefined, table: ModelRateTable = CLI_MODEL_RATES): ModelRate {
  const exact = modelId !== undefined ? findModelRate(modelId, table) : undefined;
  return exact ?? table[DEFAULT_COST_MODEL_ID] ?? HOUSE_FALLBACK_RATE;
}

/**
 * Project USD/day for `modelId` at the operator's windowed volume. Uses the input/output split when
 * present, else the blended total. Pure + total: identical inputs → identical output. Prices against
 * {@link resolveModelRate} (fallback allowed here — this is a raw projection used for comparisons; the
 * *displayed* estimate is gated on a known rate by {@link estimateModelDailyCost}).
 */
export function projectedDailyCostUsd(
  modelId: string | undefined,
  volume: UsageVolume,
  table: ModelRateTable = CLI_MODEL_RATES
): number {
  const rate = resolveModelRate(modelId, table);
  const days = usageWindowDays(volume);
  const input = nonNegative(volume.inputTokens);
  const output = nonNegative(volume.outputTokens);
  let windowUsd: number;
  if (input > 0 || output > 0) {
    windowUsd = (input * rate.inputPer1MUsd + output * rate.outputPer1MUsd) / 1_000_000;
  } else {
    const total = nonNegative(volume.totalTokens);
    const blendedPer1M = DEFAULT_TOKEN_BLEND.input * rate.inputPer1MUsd + DEFAULT_TOKEN_BLEND.output * rate.outputPer1MUsd;
    windowUsd = (total * blendedPer1M) / 1_000_000;
  }
  return windowUsd / days;
}

/** Format a USD/day figure: `≈ $3.10/day`, `≈ <$0.01/day` for tiny positive, `≈ $0.00/day` for zero. */
export function formatDailyCost(usd: number): string {
  if (!(usd > 0)) {
    return "≈ $0.00/day";
  }
  if (usd < 0.01) {
    return "≈ <$0.01/day";
  }
  return `≈ $${usd.toFixed(2)}/day`;
}

/**
 * A displayed cost estimate for `modelId`, or `undefined` when there is nothing HONEST to show:
 * no metered volume, or no REAL rate for that model (we never label an unpriced model with the house
 * fallback). This is the value the picker renders per row.
 */
export function estimateModelDailyCost(
  modelId: string,
  volume: UsageVolume | undefined,
  table: ModelRateTable = CLI_MODEL_RATES
): ModelCostEstimate | undefined {
  if (!hasUsageVolume(volume)) {
    return undefined;
  }
  const rate = findModelRate(modelId, table);
  if (rate === undefined) {
    return undefined;
  }
  const dailyUsd = projectedDailyCostUsd(modelId, volume, table);
  return { modelId, dailyUsd, label: formatDailyCost(dailyUsd), provisional: rate.provisional };
}

/**
 * The cheapest candidate that is at least {@link CHEAPER_MIN_FRACTION} cheaper than `targetModelId` at
 * the operator's volume — the "did-you-mean". Only candidates with a REAL rate are considered (a
 * fallback-priced unknown model must not masquerade as a cheaper option). Returns `undefined` when no
 * candidate clears the margin.
 */
export function cheaperAlternative(
  targetModelId: string,
  candidates: readonly string[],
  volume: UsageVolume | undefined,
  table: ModelRateTable = CLI_MODEL_RATES,
  minSavingFraction: number = CHEAPER_MIN_FRACTION
): CheaperAlternative | undefined {
  if (!hasUsageVolume(volume)) {
    return undefined;
  }
  const targetUsd = projectedDailyCostUsd(targetModelId, volume, table);
  const ceiling = targetUsd * (1 - minSavingFraction);
  let best: CheaperAlternative | undefined;
  for (const id of candidates) {
    if (id === targetModelId || findModelRate(id, table) === undefined) {
      continue;
    }
    const usd = projectedDailyCostUsd(id, volume, table);
    if (usd <= ceiling && (best === undefined || usd < best.dailyUsd)) {
      best = { modelId: id, dailyUsd: usd, savingUsd: targetUsd - usd, label: formatDailyCost(usd) };
    }
  }
  return best;
}
