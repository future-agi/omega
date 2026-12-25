/**
 * Routes for models.dev providers: for a `vendor:model` string whose vendor has no hand-written route
 * in `createProviderFromModel`, where the request goes and where its key comes from.
 *
 * Pure data, no I/O and no secrets: `models.ts` builds the provider from what this module returns, and
 * reads the key itself. A provider is routable when Omega speaks its protocol (Chat Completions, the
 * Responses API or Anthropic Messages) and a base URL is known: the one models.dev publishes, or, when
 * it publishes none, Omega's own endpoint for the same provider in `builtin-providers.ts`.
 */
import { BUILTIN_API_KEY_ENV, BUILTIN_ENDPOINTS, BUILTIN_PROVIDERS } from "./builtin-providers.js";
import type { ModelsDevProvider } from "./models-dev-protocol.js";
import { MODELS_DEV_GONE_PROVIDERS } from "./models-dev-gone.js"; import { MODELS_DEV_PROVIDERS } from "./models-dev-providers.js";

/**
 * Prefixes that never resolve from the catalog, so their meaning in Omega cannot change under a
 * snapshot refresh: `echo` is Omega's offline model (models.dev's `echo` is a hosted service), and
 * `vertex:<model>` is the id Omega's Vertex AI providers use.
 */
export const MODELS_DEV_RESERVED_PREFIXES: readonly string[] = Object.freeze(["echo", "vertex"]);

/**
 * Catalog providers refused although models.dev names a protocol Omega speaks, with the reason (closed and moved services among them):
 * the request would match the catalog on the wire and still could not work, so no key is ever sent to them.
 */
export const MODELS_DEV_REFUSED_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  "github-copilot": "its API takes a Copilot session token, exchanged from a GitHub token, and editor headers, not GITHUB_TOKEN itself", ...MODELS_DEV_GONE_PROVIDERS
});

/**
 * Variables other tools export for a catalog provider's key (LangChain and the vendors' own SDKs), read
 * after models.dev's and Omega's own, so an environment set up for them works unchanged. Keyed by catalog id.
 */
export const MODELS_DEV_KEY_ENV_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  huggingface: ["HUGGINGFACEHUB_API_TOKEN"],
  perplexity: ["PPLX_API_KEY"],
  togetherai: ["TOGETHER_AI_API_KEY"]
});

/** The wire formats a catalog route can use. */
export type ModelsDevRouteProtocol = "openai-compatible" | "openai-responses" | "anthropic";

/** A catalog provider Omega can build: its protocol, base URL and key variables. */
export interface ModelsDevRoute {
  readonly ok: true;
  readonly provider: ModelsDevProvider;
  readonly protocol: ModelsDevRouteProtocol;
  /** The base URL, with `${VARIABLE}` placeholders still in it. */
  readonly baseUrl: string;
  /** `models.dev` when the catalog published the URL; `omega` when Omega's endpoint table supplied it. */
  readonly baseUrlFrom: "models.dev" | "omega";
  /** The variables the key may come from, in order: models.dev's, then the one Omega's CLI uses for the same id. */
  readonly keyEnv: readonly string[];
  /** The variables the base URL's placeholders read. */
  readonly urlEnv: readonly string[];
}

/** A catalog provider Omega cannot build, and why. */
export interface ModelsDevNoRoute {
  readonly ok: false;
  readonly provider: ModelsDevProvider;
  readonly reason: string;
}

const BY_ID: ReadonlyMap<string, ModelsDevProvider> = new Map(MODELS_DEV_PROVIDERS.map((provider) => [provider.id, provider]));

/**
 * The catalog entry for a `vendor:` prefix, or undefined when the catalog has none or the prefix is
 * reserved. `providers` defaults to the checked-in snapshot.
 */
export function findModelsDevProvider(vendor: string, providers?: readonly ModelsDevProvider[]): ModelsDevProvider | undefined {
  const id = vendor.toLowerCase();
  if (MODELS_DEV_RESERVED_PREFIXES.includes(id)) return undefined;
  return providers === undefined ? BY_ID.get(id) : providers.find((provider) => provider.id === id);
}

/** Omega's own chat-completions endpoint for a catalog id: same provider id, or a provider whose catalog id it is. */
function omegaEndpointFor(id: string): string | undefined {
  const owners = BUILTIN_PROVIDERS.filter((provider) => provider.id === id || provider.catalogProviderId === id).map((provider) => provider.id);
  return BUILTIN_ENDPOINTS.find((endpoint) => owners.includes(endpoint.providerId) && endpoint.id === "api" && endpoint.transport === "chat-completions")?.baseUrl;
}

/** How Omega reaches one catalog provider, or why it cannot. */
export function modelsDevRoute(provider: ModelsDevProvider): ModelsDevRoute | ModelsDevNoRoute {
  const protocol = provider.protocol;
  const refused = MODELS_DEV_REFUSED_PROVIDERS[provider.id];
  if (refused !== undefined) return { ok: false, provider, reason: refused };
  if (protocol === "other" || protocol === "google") {
    return { ok: false, provider, reason: provider.note ?? `it speaks the ${protocol} protocol` };
  }
  const omegaKey = BUILTIN_API_KEY_ENV[provider.id];
  const withOmega = omegaKey !== undefined && !provider.keyEnv.includes(omegaKey) ? [...provider.keyEnv, omegaKey] : provider.keyEnv;
  const keyEnv = [...withOmega, ...(MODELS_DEV_KEY_ENV_ALIASES[provider.id] ?? []).filter((name) => !withOmega.includes(name))];
  if (provider.baseUrl !== undefined) {
    return { ok: true, provider, protocol, baseUrl: provider.baseUrl, baseUrlFrom: "models.dev", keyEnv, urlEnv: provider.urlEnv };
  }
  const omegaBase = protocol === "openai-compatible" ? omegaEndpointFor(provider.id) : undefined;
  if (omegaBase !== undefined) {
    return { ok: true, provider, protocol, baseUrl: omegaBase, baseUrlFrom: "omega", keyEnv, urlEnv: [] };
  }
  return { ok: false, provider, reason: provider.note ?? "no base URL is known for it" };
}

/**
 * The route's base URL with its placeholders filled from `env`. Throws, naming every unset variable,
 * when one is missing: there is no URL to send the request to.
 */
export function modelsDevBaseUrl(route: ModelsDevRoute, env: Readonly<Record<string, string | undefined>>, modelSpec: string): string {
  const missing = route.urlEnv.filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) {
    throw new Error(
      `Model vendor '${route.provider.id}' in '${modelSpec}' needs ${missing.join(" and ")} set: its base URL is ${route.baseUrl}.`
    );
  }
  return fillBaseUrlTemplate(route.baseUrl, (name) => env[name] ?? "");
}

/**
 * Fills a base-URL template's `${NAME}` placeholders. A placeholder the template already prefixes with
 * `https://` is a host name, so a value written as a URL (`https://adb-1.azuredatabricks.net/`, how
 * Databricks' own docs and SDKs export `DATABRICKS_HOST`) loses its scheme and trailing slashes instead of
 * producing `https://https://...`.
 */
export function fillBaseUrlTemplate(template: string, value: (name: string) => string): string {
  return template.replace(/(https:\/\/)?\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, scheme: string | undefined, name: string) => {
    const filled = value(name);
    return scheme === undefined ? filled : `https://${filled.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`;
  });
}

/** The key for a route: the first of its key variables that is set and not empty. */
export function modelsDevApiKey(route: ModelsDevRoute, env: Readonly<Record<string, string | undefined>>): string | undefined {
  for (const name of route.keyEnv) {
    const value = env[name];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

/** How a `vendor:` prefix named after a models.dev id resolves in `createProviderFromModel`. */
export interface ModelsDevPrefixRoute {
  readonly id: string;
  /**
   * `omega`: a hand-written route wins (`openai:`, `anthropic:`, `groq:`…). `models.dev`: built from the
   * snapshot. `reserved`: the prefix keeps its Omega meaning. `none`: refused, for `reason`.
   */
  readonly route: "omega" | "models.dev" | "reserved" | "none";
  readonly reason?: string;
}

/**
 * The JSON listing the catalog providers no route reaches, for the work that adds other protocols:
 * each entry keeps the models.dev fields and says why it is refused.
 */
export function renderModelsDevOtherProtocols(
  providers: readonly ModelsDevProvider[],
  unrouted: readonly ModelsDevPrefixRoute[],
  generatedAt: string
): string {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const entries = unrouted.map((entry) => {
    const provider = byId.get(entry.id);
    if (provider === undefined) throw new Error(`no models.dev provider '${entry.id}'`);
    return {
      id: provider.id,
      name: provider.name,
      npm: provider.npm,
      ...(provider.api !== undefined ? { api: provider.api } : {}),
      env: provider.env,
      ...(provider.doc !== undefined ? { doc: provider.doc } : {}),
      protocol: provider.protocol,
      reason: entry.reason ?? ""
    };
  });
  const document = {
    about:
      "models.dev providers that createProviderFromModel refuses: a protocol Omega has no provider for, no known base URL, or a route that cannot work as models.dev describes it. " +
      "Written by packages/core/scripts/gen-models-dev-providers.mjs from the same snapshot as models-dev-providers.ts; a test keeps the two in step.",
    source: "https://models.dev/api.json",
    generatedAt,
    providers: entries
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
