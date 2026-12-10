/**
 * native-protocol-routes.ts — the `vendor:model` prefixes of `createProviderFromModel` whose vendor
 * speaks its own wire format: not OpenAI's Chat Completions or Responses, not Anthropic Messages and
 * not Gemini. Each prefix builds that vendor's native provider.
 *
 * Loading this module records the routes in `native-protocol-registry.ts`, which `models.ts` asks
 * before it throws `Unknown model vendor`, so a hand-written route there always wins, and this table
 * only answers for prefixes nothing else claims. The package index and `framework.ts` load this module.
 */
import { createOllamaProviderFromModelSpec, createVertexProviderFromModelSpec } from "./model-spec-routes.js";
import { COHERE_API_KEY_ENV, COHERE_DEFAULT_BASE_URL, COHERE_SDK_API_KEY_ENV, createCohereProviderFromModelSpec } from "./cohere-chat.js";
import {
  nativeProtocolRoute,
  registerNativeProtocolRoute,
  type NativeProtocolRoute,
  type NativeProtocolRouteOptions
} from "./native-protocol-registry.js";
import { VERTEX_ANTHROPIC_LOCATION_ENV, VERTEX_ANTHROPIC_PROJECT_ENV, createVertexAnthropicProviderFromModelSpec } from "./vertex-anthropic-chat.js";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "./vertex-credentials.js";
import { SAP_AI_CORE_RESOURCE_GROUP_ENV, SAP_AI_CORE_SERVICE_KEY_ENV, createSapAiCoreProviderFromModelSpec } from "./sap-ai-core-chat.js";
import {
  WATSONX_API_KEY_ENV,
  WATSONX_DEFAULT_BASE_URL,
  WATSONX_PROJECT_ID_ENV,
  WATSONX_URL_ENV,
  createWatsonxProviderFromModelSpec
} from "./watsonx-chat.js";
import type { ModelProvider } from "./types.js";

export type { NativeProtocolRouteOptions } from "./native-protocol-registry.js";

const NATIVE_ROUTES: Readonly<Record<string, NativeProtocolRoute>> = Object.freeze({
  cohere: createCohereProviderFromModelSpec,
  "sap-ai-core": createSapAiCoreProviderFromModelSpec,
  "vertex-anthropic": createVertexAnthropicProviderFromModelSpec,
  watsonx: createWatsonxProviderFromModelSpec
});

// `vertex-anthropic:` builds an Anthropic Messages provider, which sends `output_config.format`, and `cohere:`
// builds a provider that sends `response_format` with a `json_schema`, so their routes take
// `nativeStructuredOutput`; `createProviderFromModel` refuses `true` for the others in this file.
const NATIVE_STRUCTURED_OUTPUT_VENDORS: ReadonlySet<string> = new Set(["cohere", "vertex-anthropic"]);
for (const [vendor, route] of Object.entries(NATIVE_ROUTES)) {
  registerNativeProtocolRoute(vendor, route, { nativeStructuredOutput: NATIVE_STRUCTURED_OUTPUT_VENDORS.has(vendor) });
}

// `ollama:` and `vertex:` live in the same table so `models.ts` need not import their providers (they
// import `models.ts` back, a module cycle). They are not in NATIVE_PROTOCOL_VENDORS or the info list:
// describeModelRoute and the docs name them as hand-written routes.
registerNativeProtocolRoute("ollama", createOllamaProviderFromModelSpec, { nativeStructuredOutput: true });
registerNativeProtocolRoute("vertex", createVertexProviderFromModelSpec);

/** The `vendor:` prefixes this module builds providers for, in alphabetical order. */
export const NATIVE_PROTOCOL_VENDORS: readonly string[] = Object.freeze(Object.keys(NATIVE_ROUTES).sort());

/**
 * What one native-protocol prefix speaks and reads, for listings and pre-flight checks: the docs
 * generators and `agent-harness models` read it. `createProviderFromModel` reads the same variables.
 */
export interface NativeProtocolVendorInfo {
  /** The lower-case `vendor:` prefix, without the colon. */
  readonly vendor: string;
  /** The class of the provider the prefix builds. */
  readonly providerClass: string;
  /** The vendor API the provider speaks. */
  readonly wire: string;
  /** The API root requests go to when no variable names another; absent when the credential names it. */
  readonly defaultBaseUrl?: string;
  /**
   * What a call needs, as groups of variable names: one variable of each group must be set, and the
   * first set one of a group is read. `createProviderFromModel`'s `apiKey` option stands in for the
   * first group. A watsonx.ai or SAP AI Core provider is not built without them; a Cohere provider is,
   * and Cohere refuses its first request.
   */
  readonly requiredEnv: readonly (readonly string[])[];
  /** Variables read when they are set. */
  readonly optionalEnv: readonly string[];
}

/** One entry per native-protocol prefix, in the order of {@link NATIVE_PROTOCOL_VENDORS}. */
export const NATIVE_PROTOCOL_VENDOR_INFO: readonly NativeProtocolVendorInfo[] = Object.freeze([
  Object.freeze({
    vendor: "cohere",
    providerClass: "CohereChatProvider",
    wire: "Cohere v2 Chat",
    defaultBaseUrl: COHERE_DEFAULT_BASE_URL,
    requiredEnv: Object.freeze([Object.freeze([COHERE_API_KEY_ENV, COHERE_SDK_API_KEY_ENV])]),
    optionalEnv: Object.freeze([])
  }),
  Object.freeze({
    vendor: "sap-ai-core",
    providerClass: "SapAiCoreChatProvider",
    wire: "SAP AI Core orchestration",
    requiredEnv: Object.freeze([Object.freeze([SAP_AI_CORE_SERVICE_KEY_ENV])]),
    optionalEnv: Object.freeze([SAP_AI_CORE_RESOURCE_GROUP_ENV])
  }),
  Object.freeze({
    vendor: "vertex-anthropic",
    providerClass: "AnthropicMessagesProvider",
    wire: "Anthropic Messages on Vertex AI rawPredict",
    defaultBaseUrl: "https://aiplatform.googleapis.com/v1",
    requiredEnv: Object.freeze([Object.freeze([...VERTEX_CREDENTIAL_ENV_KEYS])]),
    optionalEnv: Object.freeze([...VERTEX_ANTHROPIC_PROJECT_ENV, VERTEX_ANTHROPIC_LOCATION_ENV])
  }),
  Object.freeze({
    vendor: "watsonx",
    providerClass: "WatsonxChatProvider",
    wire: "watsonx.ai text chat",
    defaultBaseUrl: WATSONX_DEFAULT_BASE_URL,
    requiredEnv: Object.freeze([Object.freeze([WATSONX_API_KEY_ENV]), Object.freeze([WATSONX_PROJECT_ID_ENV])]),
    optionalEnv: Object.freeze([WATSONX_URL_ENV])
  })
]);

/**
 * The native provider for `vendor` (already lower-cased), or `undefined` when no native route is
 * recorded for the prefix. The provider id is `modelSpec`; `model` is what the vendor receives. It
 * reads the same table `createProviderFromModel` does.
 */
export function createNativeProtocolProviderFromModelSpec(
  vendor: string,
  modelSpec: string,
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  options: NativeProtocolRouteOptions
): ModelProvider | undefined {
  return nativeProtocolRoute(vendor)?.(modelSpec, model, env, options);
}
