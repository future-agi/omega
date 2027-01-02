/**
 * Thin CLI adapter over `@omega/core/effort-policy`: re-exports all core effort profile and role-aware
 * Pareto policy primitives while wiring CLI-local environment, model-registry overlay, custom
 * provider, and Codex cache readers.
 */
import {
  chatEffortProviderBindings as coreChatEffortProviderBindings,
  chatModelEffortProfile as coreChatModelEffortProfile,
  hasEffortLevels as coreHasEffortLevels,
  takesNoEffort as coreTakesNoEffort,
  type ChatEffortRoute,
  type ChatEffortSettings,
  type ChatModelEffortProfile,
  type ChatModelEffortProfileOptions,
} from "@omega/core/effort-policy";
import { codexModelReasoningCatalog } from "../connect/codex-catalog.js";
import { findOverlayModel, loadModelRegistry } from "../connect/model-registry-overlay.js";
import { anthropicBaseUrlFromEnv } from "../connect/vendor-metadata.js";
import { ownField } from "../own-fields.js";
import { loadCustomProviders as loadCustomProvidersFile } from "./custom-providers/load.js";

export {
  NO_LEVELS,
  chatEffortLevelGloss,
  chatEffortMenuChoices,
  chatEffortStartNotice,
  chatEffortSwitchNotice,
  chatFastTierOn,
  chatRequestSpeed,
  chatSpeed,
  describeResolvedEffort,
  effortKeptWords,
  effortLevelWarning,
  effortMemoryKey,
  effortModelKey,
  engineeringEffortDefault,
  fitEffortToProfile,
  formatChatEffortCard,
  formatEffortLadder,
  isChatNativeEffortLevel,
  isEchoEffortRoute,
  modelsWithFastTier,
  noLevelsOf,
  openAiAuthModeFromProvider,
  resolveChatEffort,
  resolveEngineeringEffort,
  type ChatEffortCodexCatalogLookup,
  type ChatEffortCodexCatalogRow,
  type ChatEffortFallback,
  type ChatEffortLevelWarning,
  type ChatEffortMenuChoice,
  type ChatEffortOverlayCapabilities,
  type ChatEffortOverlayModel,
  type ChatEffortRoute,
  type ChatEffortSettings,
  type ChatFastTier,
  type ChatModelEffortProfile,
  type ChatModelEffortProfileOptions,
  type ChatSpeed,
  type EffortOverlayReasoningField,
  type EffortOverlayReasoningLevel,
  type ResolvedChatEffort,
  type ResolvedEngineeringEffort,
} from "@omega/core/effort-policy";

/**
 * The Codex catalog row for `model`, re-read at most every few seconds: the profile is consulted on every model
 * request and status frame, and the cache file only changes when Codex CLI refreshes it.
 */
const CODEX_CATALOG_TTL_MS = 5_000;
const codexCatalogCache = new Map<
  string,
  {
    readonly at: number;
    readonly home: string;
    readonly row: ReturnType<typeof codexModelReasoningCatalog>;
  }
>();

function cachedCodexCatalog(model: string): ReturnType<typeof codexModelReasoningCatalog> {
  const home = process.env.CODEX_HOME ?? "";
  const now = Date.now();
  const hit = codexCatalogCache.get(model);
  if (hit !== undefined && hit.home === home && now - hit.at < CODEX_CATALOG_TTL_MS) return hit.row;
  const row = codexModelReasoningCatalog(model);
  codexCatalogCache.set(model, { at: now, home, row });
  return row;
}

function withCliCodexLookup(
  options?: ChatModelEffortProfileOptions,
): ChatModelEffortProfileOptions {
  if (options !== undefined && ownField(options, "lookupCodexCatalog") !== undefined) {
    return options;
  }
  return { ...options, lookupCodexCatalog: cachedCodexCatalog };
}

/**
 * The effort route for a CLI session: the model, its provider id and vendor, the auth mode when known,
 * custom overlay/provider capabilities, and whether the environment points the vendor at another base URL.
 */
export function chatEffortRouteFor(input: {
  readonly model: string;
  readonly providerId?: string;
  readonly vendor?: string;
  readonly authMode?: "oauth" | "apiKey" | "unknown";
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ChatEffortRoute {
  const env = (ownField(input, "env") ?? process.env) as Readonly<
    Record<string, string | undefined>
  >;
  const rawVendor = ownField(input, "vendor");
  const vendor = typeof rawVendor === "string" ? rawVendor.trim().toLowerCase() : undefined;
  const registry = vendor ? loadModelRegistry({ env: env as NodeJS.ProcessEnv }) : undefined;
  const customOverlay = registry?.providers.find((entry) => entry.id === vendor);
  const customFile = vendor
    ? loadCustomProvidersFile(env as NodeJS.ProcessEnv).find(
        (entry) => entry.id.toLowerCase() === vendor,
      )
    : undefined;
  const customProvider = customOverlay !== undefined || customFile !== undefined;
  // providers.json is authoritative over a shadowed same-ID entry in models.json (custom-providers/with-overlay.ts).
  const providerCapabilities =
    customFile !== undefined ? customFile.capabilities : customOverlay?.capabilities;
  const model = registry && findOverlayModel(input.model, vendor, registry);
  const customId = customFile?.id ?? customOverlay?.id;
  const overlay =
    providerCapabilities && customId !== undefined
      ? {
          provider: customId,
          id: input.model,
          ...model,
          capabilities: { ...providerCapabilities, ...model?.capabilities },
        }
      : model;
  const rawOpenAiBaseUrl = ownField(env, "OPENAI_BASE_URL");
  const customBaseUrl =
    vendor === "anthropic"
      ? anthropicBaseUrlFromEnv(env) !== undefined
      : vendor === "openai"
        ? (typeof rawOpenAiBaseUrl === "string" ? rawOpenAiBaseUrl.trim() : "").length > 0
        : false;
  const providerId = ownField(input, "providerId");
  const authMode = ownField(input, "authMode");
  return {
    model: input.model,
    ...(customProvider ? { customProvider: true } : {}),
    ...(overlay ? { overlay } : {}),
    ...(typeof providerId === "string" ? { providerId } : {}),
    ...(vendor !== undefined && vendor.length > 0 ? { vendor } : {}),
    ...(authMode !== undefined ? { authMode } : {}),
    ...(customBaseUrl ? { customBaseUrl } : {}),
  };
}

/** CLI wrapper over `@omega/core/effort-policy` `chatModelEffortProfile` with local Codex catalog lookup. */
export function chatModelEffortProfile(
  route: ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): ChatModelEffortProfile {
  return coreChatModelEffortProfile(route, withCliCodexLookup(options));
}

/** CLI wrapper over `@omega/core/effort-policy` `chatEffortProviderBindings` with local Codex catalog lookup. */
export function chatEffortProviderBindings(
  settings: ChatEffortSettings,
  route: () => ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): {
  readonly getEffort: () => string;
  readonly getEffortChosen: () => boolean;
  readonly getRoute: () => Omit<ChatEffortRoute, "model" | "providerId">;
  readonly getSpeed: () => "fast" | "standard" | undefined;
} {
  return coreChatEffortProviderBindings(settings, route, withCliCodexLookup(options));
}

/** CLI wrapper over `@omega/core/effort-policy` `hasEffortLevels` with local Codex catalog lookup. */
export const hasEffortLevels = (
  route: ChatEffortRoute | undefined,
  options?: ChatModelEffortProfileOptions,
): boolean => coreHasEffortLevels(route, withCliCodexLookup(options));

/** CLI wrapper over `@omega/core/effort-policy` `takesNoEffort` with local Codex catalog lookup. */
export function takesNoEffort(
  route: ChatEffortRoute,
  options?: ChatModelEffortProfileOptions,
): boolean {
  return coreTakesNoEffort(route, withCliCodexLookup(options));
}
