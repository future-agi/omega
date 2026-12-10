import { ownField } from "./own-fields.js";

/** The billed figures OpenRouter reports in `usage` on the direct route. */
export interface OpenRouterBilledUsage {
  /** `usage.cost`: the charge in USD-denominated credits; a finite number from 0 to 1e6, or absent. */
  readonly providerReportedCost?: number;
  /** `usage.is_byok`: whether the call used the caller's own provider key; only a boolean is read. */
  readonly providerReportedByok?: boolean;
}

/** The largest charge in USD-denominated credits that a response may report. */
export const MAX_PROVIDER_REPORTED_COST = 1e6;

/**
 * Reads `cost` and `is_byok` from an OpenRouter `usage` object through own properties. A `cost` that is not a finite
 * number from 0 to 1e6, and an `is_byok` that is not a boolean, are left out.
 */
export function openRouterBilledUsage(usage: unknown): OpenRouterBilledUsage {
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return {};
  const cost = ownField(usage, "cost");
  const byok = ownField(usage, "is_byok");
  return {
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 && cost <= MAX_PROVIDER_REPORTED_COST ? { providerReportedCost: cost } : {}),
    ...(typeof byok === "boolean" ? { providerReportedByok: byok } : {})
  };
}
