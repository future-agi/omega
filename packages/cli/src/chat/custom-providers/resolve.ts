import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  createOpenAIAdaptiveProvider,
  isResponsesPreferredModel,
  resolveOpenAIApiMode,
  type ModelProvider,
} from "@omega/core";
import { loadCustomProviders } from "./load.js";
import type { CustomProviderDef } from "./types.js";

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
  readonly read?: (path: string) => string;
}

export async function resolveCustomProviderBackend(
  options: ResolveCustomProviderBackendOptions,
): Promise<CustomProviderBackendResolution> {
  const env = options.env ?? process.env;
  const definition = loadCustomProviders(env, options.read)
    .find((provider) => provider.id.toLowerCase() === options.vendor.toLowerCase());
  if (definition === undefined) {
    return { ok: false, reason: `unknown custom provider: ${options.vendor}` };
  }
  const key = env[definition.apiKeyEnv]?.trim();
  if (!key) {
    return { ok: false, reason: `${definition.label} is not configured; set ${definition.apiKeyEnv}.` };
  }
  const model = options.model ?? definition.defaultModel;
  const apiMode = resolveOpenAIApiMode(env);
  const useAdaptiveResponses =
    definition.kind !== "anthropic" &&
    (apiMode === "responses" || (apiMode === "auto" && isResponsesPreferredModel(model)));
  const provider = definition.kind === "anthropic"
    ? new AnthropicMessagesProvider({
        id: model,
        model,
        authMode: "apiKey",
        token: () => key,
        ...(definition.baseUrl !== undefined ? { baseUrl: definition.baseUrl } : {}),
        // The provider refuses a named tool_choice and disable_parallel_tool_use unless baseUrl is Anthropic's own API.
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      })
    : useAdaptiveResponses
      ? createOpenAIAdaptiveProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key,
          apiMode,
          env,
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        })
      : new ChatCompletionsCompatibleProvider({
          id: model,
          model,
          baseUrl: definition.baseUrl ?? "",
          apiKey: key,
          // Gemini 3.x rejects replayed function calls whose first content block lacks a
          // thought_signature — Omega's synthesized workflow tool calls have none. The provider's
          // fallback fills the documented bypass sentinel for unsigned calls only; scoped to
          // gemini-model ids so other OpenAI-compatible endpoints see byte-identical requests.
          ...(/gemini/iu.test(model) ? { thoughtSignatureFallback: true } : {}),
          ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}), ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
  return {
    ok: true,
    provider,
    model,
    definition,
    source: "env",
  };
}
