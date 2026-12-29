import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createOpenAIAdaptiveProvider,
  isResponsesPreferredModel,
  resolveOpenAIApiMode,
  type ModelProvider,
} from "@omega/core";
import { noteConnectedAddress } from "./connected-address.js"; import { noteAddedProviderAddress } from "../managed-settings.js";
import { loadModelRegistry } from "../../connect/model-registry-overlay.js";
import { loadCustomProviders } from "./with-overlay.js";
import { liveOverlayModelLimits, nameUnlistedModels, overlayBackendUnavailable, overlayModelRoute, overlayProviderHeaders, overlayProviderKey } from "../../connect/model-registry-providers.js";
import type { CustomProviderDef } from "./types.js";
import { providerAccountHeld, withProviderCredential } from "../../connect/provider-credential.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";

export type CustomProviderBackendResolution =
  | {
      readonly ok: true;
      readonly provider: ModelProvider;
      readonly model: string;
      readonly definition: CustomProviderDef;
      readonly source: "env";
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export interface ResolveCustomProviderBackendOptions {
  readonly vendor: string;
  readonly model?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  /** The wall-clock limit of each model call (`totalTimeoutMs`); the chat passes its client default. */
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly read?: (path: string) => string;
}

export async function resolveCustomProviderBackend(
  options: ResolveCustomProviderBackendOptions,
): Promise<CustomProviderBackendResolution> {
  const env = options.env ?? process.env;
  // An own address that was saved without a model runs on the one that is named here.
  if (options.read === undefined && options.model !== undefined) nameUnlistedModels(options.vendor, [options.model], env);
  const definition = loadCustomProviders(env, options.read)
    .find((provider) => provider.id.toLowerCase() === options.vendor.toLowerCase());
  if (definition === undefined) {
    return { ok: false, reason: (options.read === undefined ? overlayBackendUnavailable(options.vendor, env) : undefined) ?? `unknown custom provider: ${options.vendor}` };
  }
  // A model registry overlay provider's key: its stored account, or none (keyless); an env-var key is read below. Never logged.
  const overlayKey = definition.source === "models.json" && (definition.keyless === true || definition.credentialRef !== undefined) ? await overlayProviderKey(definition, env) : undefined;
  if (overlayKey !== undefined && !overlayKey.ok) {
    return { ok: false, reason: overlayKey.reason };
  }
  const key = overlayKey !== undefined && overlayKey.ok ? overlayKey.key : env[definition.apiKeyEnv]?.trim();
  if (!key && definition.keyless !== true) {
    return { ok: false, reason: `${definition.label} is not configured; set ${definition.apiKeyEnv}.` };
  }
  const defaultHeaders = overlayProviderHeaders(definition, env);
  // The overlay entry for this model: its window and output limit become the route's limits (so budgets and
  // /compact size against them), and its default effort is sent when a request names none.
  const model = options.model === undefined ? definition.defaultModel : modelIdAsListed([definition.defaultModel, ...definition.models], options.model);
  const route = overlayModelRoute(definition.id, model, loadModelRegistry({ env }));
  const capabilities = { ...definition.capabilities, ...route?.capabilities };
  const apiMode = resolveOpenAIApiMode(env);
  const useAdaptiveResponses =
    definition.kind !== "anthropic" &&
    (apiMode === "responses" || (apiMode === "auto" && isResponsesPreferredModel(model)));
  const own = {
    ...options,
    model,
    baseUrl: definition.baseUrl ?? "",
    apiKey: key ?? "",
    ...(defaultHeaders !== undefined ? { headers: defaultHeaders } : {}),
    ...(definition.keyless !== true ? { customProxy: true as const } : {}),
  };
  noteSignInRoute(model); // a failure of this server is not one of the sign-in that sent the same model before
  const provider = definition.kind === "anthropic"
    ? new AnthropicMessagesProvider({
        id: model,
        model,
        authMode: "apiKey",
        token: () => key ?? "",
        ...(definition.baseUrl !== undefined ? { baseUrl: normalizeAnthropicBaseUrl(definition.baseUrl) } : {}),
        ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
        ...(route?.reasoningEffort !== undefined ? { thinkingEffort: route.reasoningEffort } : {}),
        // The provider refuses a named tool_choice and disable_parallel_tool_use unless baseUrl is Anthropic's own API.
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      })
    : useAdaptiveResponses
      ? createOpenAIAdaptiveProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key ?? "",
          apiMode,
          ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
          ...(route?.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
          ...(capabilities.temperature !== undefined ? { supportsTemperature: capabilities.temperature } : {}),
          ...(capabilities.tokenParameter !== undefined ? { outputTokenParameter: capabilities.tokenParameter } : {}),
          ...(capabilities.toolChoice !== undefined ? { supportsToolChoice: capabilities.toolChoice } : {}),
          ...(capabilities.strictTools !== undefined ? { strictTools: capabilities.strictTools } : {}),
          ...(capabilities.reasoningField !== undefined ? { reasoningField: capabilities.reasoningField } : {}),
          env,
          ...toolPictures(model, env),
          keepsTurnHints: true,
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}),
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        })
      : new ChatCompletionsCompatibleProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key ?? "",
          ...(defaultHeaders !== undefined ? { defaultHeaders } : {}),
          ...(route?.limits !== undefined ? { limits: liveOverlayModelLimits(definition.id, model, route.limits) } : {}), // read at each request: a /model edit reaches the next one
          ...(route?.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
          ...(capabilities.temperature !== undefined ? { supportsTemperature: capabilities.temperature } : {}),
          ...(capabilities.tokenParameter !== undefined ? { outputTokenParameter: capabilities.tokenParameter } : {}),
          ...(capabilities.toolChoice !== undefined ? { supportsToolChoice: capabilities.toolChoice } : {}),
          ...(capabilities.strictTools !== undefined ? { strictTools: capabilities.strictTools } : {}),
          ...(capabilities.reasoningField !== undefined ? { reasoningField: capabilities.reasoningField } : {}),
          keepsTurnHints: true,
          ...toolPictures(model, env),
          // Gemini 3.x rejects replayed function calls whose first content block lacks a
          // thought_signature — Omega's synthesized workflow tool calls have none. The provider's
          // fallback fills the documented bypass sentinel for unsigned calls only; scoped to
          // gemini-model ids so other OpenAI-compatible endpoints see byte-identical requests.
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
          ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
          ...localServerCallOptions(own), // none in place of a default: loading a model has no fixed time
        });
  noteConnectedAddress(definition.id, definition.baseUrl); noteAddedProviderAddress(definition.id, definition.baseUrl ?? (definition.kind === "anthropic" ? "https://api.anthropic.com" : undefined));
  if (provider instanceof AnthropicMessagesProvider && route?.limits !== undefined) {
    Object.defineProperty(provider, "limits", { value: liveOverlayModelLimits(definition.id, model, route.limits), enumerable: true, configurable: true });
  }
  // A local server states the window it really holds; the one the person wrote down for the model stays.
  if (provider instanceof ChatCompletionsCompatibleProvider && definition.baseUrl !== undefined && route?.limits?.contextTokens === undefined) {
    const limits = withServedContextWindow(provider.limits, own);
    if (limits !== undefined) Object.defineProperty(provider, "limits", { value: limits, enumerable: true, configurable: true });
  }
  const { credentialRef } = definition;
  return {
    ok: true,
    provider: noteAddedEndpoint(definition.id, withProviderCredential(
      provider instanceof ChatCompletionsCompatibleProvider ? withLocalServerPatience(provider, own) : provider,
      definition.keyless === true
        ? undefined
        : credentialRef === undefined || overlayKey === undefined
          ? { vendor: definition.id, source: "env", place: "env", held: async () => true }
          : {
              vendor: definition.id,
              source: "store",
              place: credentialRef,
              held: () => providerAccountHeld(new OmegaProviderStore({ env }), credentialRef, key),
            },
    )),
    model,
    definition,
    source: "env",
  };
}

/**
 * The secrets that a provider of {@link resolveCustomProviderBackend} sends, for masking them where its endpoint gives them
 * back: its key, stored or in a variable, and each header value read from a variable, also without its scheme (`Bearer`). A
 * header value written in the file is no secret: the overlay refuses one that carries a credential.
 */
export async function customProviderSecrets(definition: CustomProviderDef, env: NodeJS.ProcessEnv): Promise<string[]> {
  const stored = definition.credentialRef !== undefined ? await overlayProviderKey(definition, env) : undefined;
  const headers = Object.values(definition.headers ?? {}).flatMap((value) => (typeof value === "string" ? [] : [env[value.env] ?? ""]));
  return [
    stored?.ok === true ? stored.key : env[definition.apiKeyEnv] ?? "",
    ...headers.flatMap((value) => [value, regExpReplace(value.trim(), /^\S+\s+/gu, "")]),
  ];
}

// Imported last (imports are hoisted) so the lines above keep their numbers.
import { regExpReplace } from "../../own-fields.js";
import { normalizeAnthropicBaseUrl } from "../../connect/vendor-metadata.js"; import { withServedContextWindow } from "../../connect/served-context-window.js";
import { toolPictures } from "../../connect/tool-pictures.js";
import { localServerCallOptions, withLocalServerPatience } from "../../connect/local-server-patience.js"; import { noteAddedEndpoint } from "../../connect/added-endpoint.js";
import { noteSignInRoute } from "../../connect/proxy-discover.js"; import { modelIdAsListed } from "../../providers/typed-model-id.js";
