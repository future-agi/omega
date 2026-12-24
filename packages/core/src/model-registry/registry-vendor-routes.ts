/**
 * How a `vendor:` prefix that is neither a hand route nor a models.dev id resolves through Omega's own
 * provider table (`builtin-providers.ts`): the Connect names (`together`, `fireworks`, `qwen`, `kimi`,
 * `glm`, `nim`...) and the vendors the catalog does not list (SambaNova, AI/ML API...).
 *
 * Pure data and lookups, no I/O: `models.ts` builds the provider from what this module returns. The
 * alias data is the registry's, so the CLI's `--backend` name and the model-string prefix cannot drift;
 * `registry-vendor-routes.test.ts` holds every id and alias to its endpoint.
 */
import { BUILTIN_ENDPOINTS, BUILTIN_PROVIDERS } from "./builtin-providers.js";
import { fillBaseUrlTemplate, findModelsDevProvider, modelsDevRoute } from "./models-dev-routes.js";

/** A prefix that names a catalog provider under another name: `together:` is `togetherai:`. */
export interface RegistryCatalogAlias {
  readonly kind: "catalog";
  /** The models.dev provider id the prefix resolves to. */
  readonly catalogId: string;
}

/** A vendor Omega's table knows and the catalog does not: its own URL, key variables and auth style. */
export interface RegistryDirectRoute {
  readonly kind: "direct";
  /** The registry provider id (`sambanova`), whatever name the prefix used. */
  readonly vendor: string;
  readonly label: string;
  /** The base URL, with `${VARIABLE}` placeholders still in it; requests go to `<baseUrl>/chat/completions`. */
  readonly baseUrl: string;
  /** The variables the key may come from, in order. */
  readonly keyEnv: readonly string[];
  /** The variables the base URL's placeholders read. */
  readonly urlEnv: readonly string[];
  /** `bearer` sends `Authorization: Bearer <key>`; `api-key` sends the key in an `api-key` header. */
  readonly auth: "bearer" | "api-key";
  /** Turns the base URL after its placeholders are filled into the one requests go to (Foundry: the project endpoint's host plus `/openai/v1`). */
  /** `null`: send no `stream_options` on streamed requests (the vendor's docs list the field as unsupported). */
  readonly streamOptions?: null;
  readonly derive?: (resolved: string, modelSpec: string) => string;
}

/**
 * Vendors with a model-string prefix and no Connect entry: the base URL comes from variables the
 * vendor's account defines, or the key rides a header other than `Authorization`, neither of which
 * Connect's static table can say. Both are Chat Completions servers.
 */
const MODEL_STRING_ONLY_VENDORS: Readonly<Record<string, RegistryDirectRoute>> = Object.freeze({
  // Doc: https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle (v1 API: base_url
  // `https://<resource>.services.ai.azure.com/openai/v1/` or `.openai.azure.com/openai/v1/`, `api-key` header for a key,
  // Bearer for an Entra token; verified 2026-10-08). AZURE_AI_PROJECT_ENDPOINT is LangChain's (langchain-azure-ai);
  // the key variable is UNVERIFIED (Microsoft's REST example reads AZURE_OPENAI_API_KEY, which is tried second).
  "azure-foundry": Object.freeze({
    kind: "direct" as const,
    vendor: "azure-foundry",
    label: "Azure AI Foundry",
    baseUrl: "${AZURE_AI_PROJECT_ENDPOINT}",
    keyEnv: Object.freeze(["AZURE_AI_API_KEY", "AZURE_OPENAI_API_KEY"]),
    urlEnv: Object.freeze(["AZURE_AI_PROJECT_ENDPOINT"]),
    auth: "api-key" as const,
    derive: (resolved: string, modelSpec: string): string => {
      let origin: string;
      try {
        origin = new URL(resolved).origin;
      } catch {
        throw new Error(`Model vendor 'azure-foundry' in '${modelSpec}' needs AZURE_AI_PROJECT_ENDPOINT to be a URL such as https://<resource>.services.ai.azure.com/api/projects/<project>.`);
      }
      return `${origin}/openai/v1`;
    }
  }),
  // Doc: https://docs.runpod.io/serverless/vllm/openai-compatibility (base_url
  // `https://api.runpod.ai/v2/<ENDPOINT_ID>/openai/v1`, the Runpod API key as the key; verified 2026-10-08).
  // RUNPOD_API_KEY and RUNPOD_ENDPOINT_ID are LangChain's (langchain-runpod): the docs use placeholders.
  runpod: Object.freeze({
    kind: "direct" as const,
    vendor: "runpod",
    label: "Runpod Serverless (vLLM)",
    baseUrl: "https://api.runpod.ai/v2/${RUNPOD_ENDPOINT_ID}/openai/v1",
    keyEnv: Object.freeze(["RUNPOD_API_KEY"]),
    urlEnv: Object.freeze(["RUNPOD_ENDPOINT_ID"]),
    auth: "bearer" as const
  })
});

/** The vendors that only have a model-string prefix. */
export const MODEL_STRING_ONLY_VENDOR_IDS: readonly string[] = Object.freeze(Object.keys(MODEL_STRING_ONLY_VENDORS));

/**
 * The base URL a direct route posts to: its placeholders filled from `env`, then `derive`. Throws,
 * naming every unset variable, when one is missing.
 */
export function registryBaseUrl(route: RegistryDirectRoute, env: Readonly<Record<string, string | undefined>>, modelSpec: string): string {
  const missing = route.urlEnv.filter((name) => (env[name] ?? "").trim() === "");
  if (missing.length > 0) {
    throw new Error(`Model vendor '${route.vendor}' in '${modelSpec}' needs ${missing.join(" and ")} set: its base URL is ${route.baseUrl}.`);
  }
  const filled = fillBaseUrlTemplate(route.baseUrl, (name) => (env[name] ?? "").trim());
  return route.derive === undefined ? filled : route.derive(filled, modelSpec);
}

/** Vendors whose OpenAI-compatibility page lists `stream_options` as unsupported. Naver: https://api.ncloud-docs.com/docs/en/clovastudio-openaicompatibility (verified 2026-10-08). */
const NO_STREAM_OPTIONS: ReadonlySet<string> = new Set(["clova"]);

export type RegistryVendorRoute = RegistryCatalogAlias | RegistryDirectRoute;

/** The `${NAME}` placeholders in a URL. */
export function urlPlaceholders(url: string): string[] {
  return [...url.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1]!);
}

/**
 * The registry route for a lower-case `vendor:` prefix, or undefined when the registry has no provider of
 * that id or alias, or its endpoint is not Chat Completions. Hand routes and catalog ids are the caller's
 * to check first.
 */
export function registryVendorRoute(vendor: string): RegistryVendorRoute | undefined {
  const id = vendor.toLowerCase();
  if (Object.hasOwn(MODEL_STRING_ONLY_VENDORS, id)) return MODEL_STRING_ONLY_VENDORS[id];
  const provider = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id || (candidate.aliases ?? []).includes(id));
  if (provider === undefined) return undefined;
  // The provider's own id wins when the catalog lists it (`zai`): its aliases (`glm`, `zhipu`) must reach the
  // same host and key as `--backend zai`, not a sibling catalog entry (`zhipuai`, open.bigmodel.cn).
  const catalogId = findModelsDevProvider(provider.id) !== undefined ? provider.id : provider.catalogProviderId;
  const catalogEntry = catalogId === undefined ? undefined : findModelsDevProvider(catalogId);
  if (catalogId !== undefined && catalogEntry !== undefined) {
    // A catalog entry with no route here is a hand-routed vendor (`gpt` -> `openai`): leave it to the old Unknown-vendor error and its hint.
    if (provider.id !== id && !modelsDevRoute(catalogEntry).ok) return undefined;
    return { kind: "catalog", catalogId };
  }
  const endpoint = BUILTIN_ENDPOINTS.find((candidate) => candidate.providerId === provider.id && candidate.id === "api" && candidate.transport === "chat-completions");
  if (endpoint === undefined) return undefined;
  const primaryKey = provider.authMethods.find((method) => method.envVar !== undefined)?.envVar;
  const keyEnv = primaryKey !== undefined ? [primaryKey, ...(provider.id === "clova" ? ["CLOVA_API_KEY"] : [])] : []; // The second name is the one `omega auth status` showed first; `omega chat` reads both too.
  return {
    kind: "direct",
    vendor: provider.id,
    label: provider.label,
    baseUrl: endpoint.baseUrl,
    keyEnv,
    urlEnv: urlPlaceholders(endpoint.baseUrl),
    auth: "bearer",
    ...(NO_STREAM_OPTIONS.has(provider.id) ? { streamOptions: null } : {})
  };
}
