/**
 * Model-picker presentation logic — the SHARED, pure helpers both onboarding surfaces use to turn the flat
 * vendor list into a scannable, grouped, recommended-first picker (borrowing Hermes' grouped picker without
 * its faked live pricing — Omega has no price catalog, so we show honest TIER hints instead of invented $).
 *
 * A vendor's TIER: `native` (own API protocol — Anthropic Messages/OpenAI Responses) > `compatible`
 * (OpenAI-compatible cloud endpoints) > `local` (keyless servers you must run: Ollama/LM Studio). The tier
 * both groups the list and ranks the quick-start recommendation.
 */
import { VENDOR_PROFILES } from "../connect/backend.js";
import type { ConnectVendor } from "../connect/store.js";

export type ModelVendorTier = "native" | "compatible" | "local";

/** The tier a vendor belongs to. Custom/unknown vendors are treated as `compatible`. Pure. */
export function modelVendorTier(vendor: string): ModelVendorTier {
  const profile = (VENDOR_PROFILES as Record<string, (typeof VENDOR_PROFILES)[ConnectVendor] | undefined>)[vendor];
  if (profile === undefined) {
    return "compatible";
  }
  if (profile.keyless === true) {
    return "local";
  }
  return profile.kind === "anthropic" || profile.kind === "openai-responses" ? "native" : "compatible";
}

/** Recommendation rank, low = better default (native < compatible < local < dummy echo). Pure. */
export function modelRecommendationRank(vendor: string): number {
  if (vendor === "echo") {
    return 3;
  }
  const tier = modelVendorTier(vendor);
  return tier === "native" ? 0 : tier === "compatible" ? 1 : 2;
}

/** Ordered tiers + their human group labels (the honest tier hint, in place of faked pricing). */
export const MODEL_TIER_ORDER: readonly ModelVendorTier[] = ["native", "compatible", "local"];
export const MODEL_TIER_LABEL: Readonly<Record<ModelVendorTier, string>> = {
  native: "Native (first-class · sign-in or key)",
  compatible: "OpenAI-compatible (API key)",
  local: "Local (needs a running server)"
};

/** The minimal vendor shape the picker helpers operate on (both `ProviderStatus` and `TuiModelOption` satisfy it). */
export interface PickerVendor {
  readonly vendor: string;
  readonly configured: boolean;
}

export interface ModelVendorGroup<T extends PickerVendor> {
  readonly tier: ModelVendorTier;
  readonly label: string;
  readonly vendors: readonly T[];
}

/**
 * Group vendors by tier (native → compatible → local), CONFIGURED-first within each tier (stable otherwise).
 * Empty tiers are omitted. Pure — the caller's order is preserved among equally-ranked vendors.
 */
export function groupModelVendors<T extends PickerVendor>(providers: readonly T[]): readonly ModelVendorGroup<T>[] {
  const groups: ModelVendorGroup<T>[] = [];
  for (const tier of MODEL_TIER_ORDER) {
    const inTier = providers.filter((p) => modelVendorTier(p.vendor) === tier);
    if (inTier.length === 0) {
      continue;
    }
    // configured-first, stable: partition preserves original order within each partition.
    const configured = inTier.filter((p) => p.configured);
    const rest = inTier.filter((p) => !p.configured);
    groups.push({ tier, label: MODEL_TIER_LABEL[tier], vendors: [...configured, ...rest] });
  }
  return groups;
}

/** The recommended vendor: the highest-ranked CONFIGURED real vendor (native > compatible > local), else undefined. */
export function recommendedModelVendor<T extends PickerVendor>(providers: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const p of providers) {
    if (!p.configured || p.vendor === "echo") {
      continue;
    }
    const rank = modelRecommendationRank(p.vendor);
    if (rank < bestRank) {
      best = p;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Fuzzy filter for the `/`-search: keep vendors whose id or label contains ALL of the query's tokens
 * (case-insensitive, order-independent). An empty query returns everything. Pure.
 */
export function filterModelVendors<T extends PickerVendor & { readonly label?: string }>(
  providers: readonly T[],
  query: string
): readonly T[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return providers;
  }
  return providers.filter((p) => {
    const haystack = `${p.vendor} ${p.label ?? ""}`.toLowerCase();
    return tokens.every((t) => haystack.includes(t));
  });
}
