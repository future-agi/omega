/**
 * What a models.dev provider entry means to Omega: the wire protocol it speaks, the base URL an Omega
 * provider appends its own path to, and the variables its base URL and key come from.
 *
 * models.dev (https://models.dev/api.json) names, for every provider, the AI SDK package that talks to
 * it (`npm`), its API root (`api`, absent for providers whose SDK package carries its own default) and
 * the environment variables it reads (`env`). The package decides the protocol here; nothing else is
 * guessed, and a base URL is never invented: an entry with no `api` gets one only from Omega's own
 * endpoint table (see `models-dev-routes.ts`).
 *
 * Pure data in, pure data out: the snapshot generator (`packages/core/scripts/gen-models-dev-providers.mjs`)
 * stores the result of {@link classifyModelsDevProvider} next to the fields it read, and a test re-runs
 * it over the snapshot so the stored protocol can never drift from this rule.
 */

/** The fields Omega reads from one models.dev provider entry. */
export interface ModelsDevProviderSource {
  /** The provider id, which is also the `vendor:` prefix of `createProviderFromModel`. */
  readonly id: string;
  readonly name: string;
  /** The AI SDK package models.dev names for the provider. */
  readonly npm: string;
  /** The API root as models.dev publishes it; may hold `${VARIABLE}` placeholders. */
  readonly api?: string;
  /** The environment variables models.dev lists for the provider. */
  readonly env: readonly string[];
  readonly doc?: string;
}

/**
 * `openai-compatible`: Chat Completions, `POST <baseUrl>/chat/completions`.
 * `openai-responses`: the OpenAI Responses API, `POST <baseUrl>/responses`.
 * `anthropic`: Anthropic Messages, `POST <baseUrl>/v1/messages`.
 * `google`: the Gemini API (only Google itself, which has its own `google:` route).
 * `other`: a protocol Omega has no provider for (Azure, Bedrock, Vertex AI, Cohere, vendor SDKs).
 */
export type ModelsDevProtocol = "openai-compatible" | "openai-responses" | "anthropic" | "google" | "other";

/** One models.dev provider with Omega's reading of it. */
export interface ModelsDevProvider extends ModelsDevProviderSource {
  readonly protocol: ModelsDevProtocol;
  /**
   * The URL the Omega provider appends its path to, with `${VARIABLE}` placeholders kept. Absent when
   * models.dev lists no `api`, or when the protocol is one Omega cannot send to this URL.
   */
  readonly baseUrl?: string;
  /** The variables named in `baseUrl`'s placeholders, read when the provider is built. */
  readonly urlEnv: readonly string[];
  /** The variables the API key may come from, in order; the first one set wins. */
  readonly keyEnv: readonly string[];
  /** Why `baseUrl` is absent; absent when it is present. */
  readonly note?: string;
}

/**
 * AI SDK package → protocol. `@ai-sdk/openai` is the Responses API: it is what that package sends by
 * default, and what a provider that picked it over `@ai-sdk/openai-compatible` serves (Perplexity's
 * Agent API, for one). The vendor packages listed as `openai-compatible` are thin wrappers over
 * Chat Completions; Omega already reaches several of them that way (`groq:`, `xai:`, `mistral:`).
 * Every package not listed is `other`.
 */
export const MODELS_DEV_NPM_PROTOCOLS: Readonly<Record<string, ModelsDevProtocol>> = Object.freeze({
  "@ai-sdk/openai-compatible": "openai-compatible",
  "@openrouter/ai-sdk-provider": "openai-compatible",
  "@ai-sdk/groq": "openai-compatible",
  "@ai-sdk/cerebras": "openai-compatible",
  "@ai-sdk/togetherai": "openai-compatible",
  "@ai-sdk/xai": "openai-compatible",
  "@ai-sdk/mistral": "openai-compatible",
  "@ai-sdk/perplexity": "openai-compatible",
  "@ai-sdk/deepinfra": "openai-compatible",
  "@ai-sdk/vercel": "openai-compatible",
  "@ai-sdk/openai": "openai-responses",
  "@ai-sdk/anthropic": "anthropic",
  "@ai-sdk/google": "google"
});

/** Variables that configure where a request goes, not the key, when models.dev lists them in `env`. */
const CONFIG_VARIABLE = /_(ENDPOINT|BASE_URL|URL|HOST|ACCOUNT|ACCOUNT_ID|PROJECT|PROJECT_ID|PRODUCT_ID|REGION|LOCATION|GATEWAY_ID|RESOURCE_NAME)$/;

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The variable names in a URL's `${VARIABLE}` placeholders, in order, without repeats. */
export function modelsDevUrlVariables(url: string | undefined): string[] {
  if (url === undefined) return [];
  return [...new Set([...url.matchAll(PLACEHOLDER)].map((match) => match[1]!))];
}

/** Omega's base URL for an entry, or why there is none. */
function baseUrlOf(source: ModelsDevProviderSource, protocol: ModelsDevProtocol): { baseUrl?: string; note?: string } {
  if (protocol === "other") return { note: `speaks the protocol of ${source.npm}, which Omega has no provider for` };
  if (source.api === undefined || source.api.trim() === "") return { note: "models.dev lists no base URL" };
  const api = source.api.trim().replace(/\/+$/, "");
  if (protocol === "google") return { note: "Omega reaches the Gemini API only through its google: route" };
  if (protocol === "anthropic") {
    // The AI SDK appends `/messages` to a root that ends in `/v1`; AnthropicMessagesProvider appends `/v1/messages`.
    if (!api.endsWith("/v1")) return { note: "its Anthropic base URL does not end in /v1" };
    return { baseUrl: api.slice(0, -"/v1".length) };
  }
  return { baseUrl: api };
}

/** Classify one models.dev entry: protocol from its package, base URL and variables from its fields. */
export function classifyModelsDevProvider(source: ModelsDevProviderSource): ModelsDevProvider {
  const protocol = MODELS_DEV_NPM_PROTOCOLS[source.npm] ?? "other";
  const { baseUrl, note } = baseUrlOf(source, protocol);
  const urlEnv = modelsDevUrlVariables(source.api);
  const keyEnv = source.env.filter((name) => !urlEnv.includes(name) && !CONFIG_VARIABLE.test(name));
  return {
    id: source.id,
    name: source.name,
    npm: source.npm,
    ...(source.api !== undefined ? { api: source.api } : {}),
    env: [...source.env],
    ...(source.doc !== undefined ? { doc: source.doc } : {}),
    protocol,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    urlEnv,
    keyEnv,
    ...(note !== undefined ? { note } : {})
  };
}

/** The raw models.dev api.json shape, reduced to the provider fields Omega reads. */
export type ModelsDevApi = Readonly<Record<string, {
  readonly id?: string;
  readonly name?: string;
  readonly npm?: string;
  readonly api?: string;
  readonly env?: readonly string[];
  readonly doc?: string;
}>>;

/** Every provider of a models.dev api.json payload, classified and sorted by id. Entries with no `npm` are `other`. */
export function classifyModelsDevApi(api: ModelsDevApi): ModelsDevProvider[] {
  return Object.entries(api)
    .map(([key, entry]) => classifyModelsDevProvider({
      id: (entry.id ?? key).toLowerCase(),
      name: entry.name ?? key,
      npm: entry.npm ?? "",
      ...(typeof entry.api === "string" ? { api: entry.api } : {}),
      env: Array.isArray(entry.env) ? entry.env.filter((name): name is string => typeof name === "string") : [],
      ...(typeof entry.doc === "string" ? { doc: entry.doc } : {})
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The fields of a classified entry that come from models.dev, for a test that re-classifies it. */
export function modelsDevProviderSource(provider: ModelsDevProvider): ModelsDevProviderSource {
  return {
    id: provider.id,
    name: provider.name,
    npm: provider.npm,
    ...(provider.api !== undefined ? { api: provider.api } : {}),
    env: provider.env,
    ...(provider.doc !== undefined ? { doc: provider.doc } : {})
  };
}

/**
 * The text of the generated snapshot module: one provider per line, so a refresh reads as a diff of
 * the providers that changed. The generator writes it; a test checks the checked-in file still equals it.
 */
export function renderModelsDevProvidersModule(providers: readonly ModelsDevProvider[], generatedAt: string): string {
  const lines = providers.map((provider) => `  ${JSON.stringify(provider)},`);
  if (lines.length > 0) lines[lines.length - 1] = lines[lines.length - 1]!.replace(/,$/, "");
  return [
    "/**",
    " * The models.dev provider catalog, as Omega reads it: every provider in https://models.dev/api.json with",
    " * the fields Omega uses and its classification (`models-dev-protocol.ts`).",
    " *",
    " * GENERATED by `node packages/core/scripts/gen-models-dev-providers.mjs` — do not edit by hand. Tests read",
    " * this snapshot and never the network.",
    " */",
    'import type { ModelsDevProvider } from "./models-dev-protocol.js";',
    "",
    "/** The day the snapshot was taken from models.dev. */",
    `export const MODELS_DEV_PROVIDERS_GENERATED_AT = ${JSON.stringify(generatedAt)};`,
    "",
    "/** Every models.dev provider, sorted by id. */",
    "export const MODELS_DEV_PROVIDERS: readonly ModelsDevProvider[] = Object.freeze([",
    ...lines,
    "]);",
    ""
  ].join("\n");
}
