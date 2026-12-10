import type { AuthProviderId, MultiProviderKeyring, PublicProviderSummary } from "./keyring.js";

export interface ModelSubscriptionBacking {
  readonly badge: string;
  readonly provider: AuthProviderId | "none";
  readonly mode: "future-agi-credits" | "byok-oauth" | "byok-key" | "unconnected";
}

function normalizeModelVendor(modelId: string, explicitProvider?: string): AuthProviderId | undefined {
  const raw = (explicitProvider ?? (modelId.includes("/") ? modelId.slice(0, modelId.indexOf("/")) : "")).toLowerCase();
  if (raw === "openai" || modelId.toLowerCase().startsWith("gpt-") || modelId.toLowerCase().startsWith("o3") || modelId.toLowerCase().startsWith("o4")) {
    return "openai";
  }
  if (raw === "anthropic" || modelId.toLowerCase().includes("claude")) {
    return "anthropic";
  }
  if (raw === "google" || modelId.toLowerCase().includes("gemini")) {
    return "google";
  }
  if (raw === "github" || raw === "github-copilot" || raw === "copilot") {
    return "github-copilot";
  }
  if (raw === "openrouter") {
    return "openrouter";
  }
  return undefined;
}

function methodSuffix(authMethod: string | undefined): string {
  if (authMethod === "oauth_pkce" || authMethod === "oauth_device") return "OAuth";
  if (authMethod === "bearer_token") return "Token";
  return "Key";
}

function providerShortName(provider: AuthProviderId): string {
  switch (provider) {
    case "future-agi":
      return "Future AGI";
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "google":
      return "Google";
    case "github-copilot":
      return "GitHub Copilot";
    case "openrouter":
      return "OpenRouter";
    case "custom":
      return "Custom";
  }
}

/**
 * Determine which connected subscription backs a given model in `/model` picker:
 *   - `Future AGI Credits` when routed through connected Future AGI Gateway
 *   - `BYOK · OpenAI OAuth` / `BYOK · Anthropic` / `BYOK · Google OAuth` / `BYOK · OpenRouter` etc.
 */
export function resolveModelSubscriptionBacking(
  modelId: string,
  modelProvider: string | undefined,
  summaries: readonly PublicProviderSummary[],
  activeProvider?: AuthProviderId
): ModelSubscriptionBacking {
  const byId = new Map<AuthProviderId, PublicProviderSummary>();
  for (const s of summaries) {
    if (s.connected) byId.set(s.provider, s);
  }

  const vendor = normalizeModelVendor(modelId, modelProvider);

  // If the user explicitly switched activeProvider to a direct BYOK provider matching this model, honor it first.
  if (activeProvider && activeProvider !== "future-agi") {
    const active = byId.get(activeProvider);
    if (active && (activeProvider === vendor || activeProvider === "openrouter" || activeProvider === "custom" || activeProvider === "github-copilot")) {
      const isOAuth = active.authMethod === "oauth_pkce" || active.authMethod === "oauth_device";
      const suffix = isOAuth ? " OAuth" : "";
      return {
        badge: `BYOK · ${providerShortName(activeProvider)}${suffix}`,
        provider: activeProvider,
        mode: isOAuth ? "byok-oauth" : "byok-key"
      };
    }
  }

  // Otherwise if Future AGI Gateway is connected, all Gateway frontier models are backed by Future AGI Credits.
  if (byId.has("future-agi")) {
    return {
      badge: "Future AGI Credits",
      provider: "future-agi",
      mode: "future-agi-credits"
    };
  }

  // Fallback to matching connected vendor BYOK credential.
  if (vendor && byId.has(vendor)) {
    const conn = byId.get(vendor)!;
    const isOAuth = conn.authMethod === "oauth_pkce" || conn.authMethod === "oauth_device";
    return {
      badge: `BYOK · ${providerShortName(vendor)} ${methodSuffix(conn.authMethod)}`,
      provider: vendor,
      mode: isOAuth ? "byok-oauth" : "byok-key"
    };
  }

  // Fallback to OpenRouter / GitHub Copilot / Custom if connected.
  for (const multi of ["openrouter", "github-copilot", "custom"] as const) {
    const conn = byId.get(multi);
    if (conn) {
      const isOAuth = conn.authMethod === "oauth_pkce" || conn.authMethod === "oauth_device";
      return {
        badge: `BYOK · ${providerShortName(multi)}${isOAuth ? " OAuth" : ""}`,
        provider: multi,
        mode: isOAuth ? "byok-oauth" : "byok-key"
      };
    }
  }

  return {
    badge: "Sign in (/login)",
    provider: "none",
    mode: "unconnected"
  };
}

/** Convenience helper computing backing directly from a loaded keyring. */
export function resolveBackingFromKeyring(
  modelId: string,
  modelProvider: string | undefined,
  keyring: MultiProviderKeyring
): ModelSubscriptionBacking {
  const summaries: PublicProviderSummary[] = Object.values(keyring.providers)
    .filter((c): c is NonNullable<typeof c> => c !== undefined)
    .map((c) => ({
      provider: c.provider,
      label: c.label,
      connected: true,
      active: c.provider === keyring.activeProvider,
      authMethod: c.authMethod,
      hasRefreshToken: Boolean(c.refreshToken),
      expired: false
    }));
  return resolveModelSubscriptionBacking(modelId, modelProvider, summaries, keyring.activeProvider);
}
