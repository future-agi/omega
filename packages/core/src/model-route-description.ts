/**
 * Where `createProviderFromModel` sends a `vendor:model` spec, described without building a provider:
 * the wire format, the URL one model call posts to, and the environment variables the call needs.
 *
 * The one-key decision is the factory's bound predicate, exposed through models.ts's internal default
 * export. Direct-route facts still come from the tables the factory reads. Describing a gateway leg
 * does not fetch its catalogue or establish admission: an automatic call must pass that check at dispatch.
 */
import { resolveAzureOpenAIEndpoint, withAzureApiVersion } from "./azure-openai-endpoint.js";
import { AZURE_OPENAI_API_KEY_ENV, AZURE_OPENAI_API_VERSION_ENV, AZURE_OPENAI_ENDPOINT_ENV } from "./azure-openai-provider.js";
import { findModelsDevProvider, modelsDevBaseUrl, modelsDevRoute, registryBaseUrl, registryVendorRoute, type ModelsDevRouteProtocol } from "./model-registry/index.js";
import handRoutedModelVendorRoute, { createProviderFromModel } from "./models.js";
import { OLLAMA_DEFAULT_BASE_URL, ollamaHostUrl } from "./model-spec-hints.js";
import { NATIVE_PROTOCOL_VENDOR_INFO } from "./native-protocol-routes.js";
import { ONE_KEY_ENV } from "./one-key-gateway.js";

/** The HTTP wire formats Omega's generic model providers speak. */
export type ModelRouteWire = "responses" | "chat-completions" | "anthropic-messages";

/** Where `createProviderFromModel(spec)` sends a model call and which variables it needs, without building a provider. */
export interface ModelRouteDescription {
  /** The lower-case `vendor:` prefix (`openai` for a bare model name), even when the gateway serves it. */
  readonly vendor: string;
  /** The model name sent on the wire: a gateway catalogue id on a gateway leg, or the vendor/deployment name on a direct leg. */
  readonly model: string;
  /**
   * `omega`: a hand-written route (including the one-key gateway); `native`: a native-protocol provider
   * (`cohere:`, `watsonx:`, `sap-ai-core:`); `models.dev`: a route built from the models.dev catalog snapshot
   * (also a Connect name for one, such as `together:`); `registry`: a vendor of Omega's own provider table
   * that the catalog lacks (`sambanova:`).
   */
  readonly source: "omega" | "native" | "models.dev" | "registry";
  /** The HTTP wire format, when it is one Omega's generic providers speak; undefined for direct Bedrock and native-protocol routes. */
  readonly wire?: ModelRouteWire;
  /**
   * The URL one model call POSTs to, when the spec and `env` determine it. Undefined for direct Bedrock and
   * native-protocol routes, for `azure:` until `AZURE_OPENAI_ENDPOINT` is set, and for a models.dev route
   * whose base URL needs a variable that is not set.
   */
  readonly requestUrl?: string;
  /**
   * The variables a call needs, in groups: one variable of each group must be set, and the first set one
   * is read. On direct routes, `createProviderFromModel`'s `apiKey` option stands in for the first group.
   * Empty when credentials come from elsewhere (direct Bedrock reads the AWS credential chain).
   */
  readonly requiredEnv: readonly (readonly string[])[];
  /** Present only for a gateway leg: calls on this route use Future AGI credits, not the vendor's own key. */
  readonly billing?: "Future AGI credits";
  /** Present only for a gateway leg: whether its exact model id must pass catalogue admission at dispatch. No catalogue was read here. */
  readonly catalogueRequired?: boolean;
}

/** Options for {@link describeModelRoute}. */
export interface DescribeModelRouteOptions {
  /** An explicit factory API-key option, including an empty string, suppresses automatic gateway routing. Never returned. */
  readonly apiKey?: string;
  /**
   * The same effective environment the provider factory reads: endpoint overrides and credentials used
   * to decide between the direct and gateway legs. Credential values are never returned.
   *
   * @default process.env
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The factory's one-key policy: absent infers the route, false disables it, true forces it or throws. */
  readonly oneKey?: boolean;
}

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

/** The wire each models.dev protocol speaks, and the path its provider appends to the base URL. */
const MODELS_DEV_WIRES: Readonly<Record<ModelsDevRouteProtocol, { readonly wire: ModelRouteWire; readonly path: string }>> = {
  "openai-compatible": { wire: "chat-completions", path: "/chat/completions" },
  "openai-responses": { wire: "responses", path: "/responses" },
  anthropic: { wire: "anthropic-messages", path: "/v1/messages" }
};

/**
 * Describe the route `createProviderFromModel` takes for the same spec and routing options: the wire
 * format, the URL one call posts to and the variables it needs. Builds no provider and makes no network
 * call. Gateway calls use Future AGI credits; catalogue admission, authentication and execution are not
 * verified here. Factory gateway refusals propagate instead of describing a direct fallback.
 *
 * Throws exactly what `createProviderFromModel` throws for an invalid spec (`openai:`), an unknown
 * vendor, a reserved prefix (`echo:`) or a models.dev vendor no route reaches.
 */
export function describeModelRoute(modelSpec: string, options: DescribeModelRouteOptions = {}): ModelRouteDescription {
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const sep = modelSpec.indexOf(":");
  const vendor = (sep > 0 ? modelSpec.slice(0, sep) : "openai").toLowerCase();
  const model = sep > 0 ? modelSpec.slice(sep + 1) : modelSpec;
  if (model.length === 0) return factoryRefusal(modelSpec);
  const gateway = handRoutedModelVendorRoute.oneKeyRoute(modelSpec, options);
  if (gateway !== undefined) {
    return {
      vendor: gateway.vendor,
      model: gateway.gatewayModel,
      source: "omega",
      wire: "chat-completions",
      requestUrl: `${gateway.baseUrl}/chat/completions`,
      requiredEnv: [[ONE_KEY_ENV]],
      billing: "Future AGI credits",
      catalogueRequired: gateway.catalogue
    };
  }
  if (vendor === "anthropic" || vendor === "claude") {
    return { vendor, model, source: "omega", wire: "anthropic-messages", requestUrl: ANTHROPIC_MESSAGES_URL, requiredEnv: [["ANTHROPIC_API_KEY"]] };
  }
  const route = handRoutedModelVendorRoute(vendor);
  if (route !== undefined) {
    const wire: ModelRouteWire = route.kind === "openai-responses" ? "responses" : "chat-completions";
    const path = wire === "responses" ? "/responses" : "/chat/completions";
    return { vendor, model, source: "omega", wire, requestUrl: `${route.baseUrl}${path}`, requiredEnv: [[route.apiKeyEnv, ...(route.apiKeyEnvAliases ?? [])]] };
  }
  if (vendor === "ollama") {
    const host = env.OLLAMA_HOST?.trim();
    const base = host === undefined || host.length === 0 ? OLLAMA_DEFAULT_BASE_URL : ollamaHostUrl(host);
    return { vendor, model, source: "omega", requestUrl: `${base.replace(/\/+$/, "")}/api/chat`, requiredEnv: [] };
  }
  if (vendor === "vertex") return { vendor, model, source: "omega", requiredEnv: [] };
  if (vendor === "azure") return describeAzureRoute(modelSpec, model, env);
  if (vendor === "bedrock") return { vendor, model, source: "omega", requiredEnv: [] };
  const native = NATIVE_PROTOCOL_VENDOR_INFO.find((info) => info.vendor === vendor);
  if (native !== undefined) return { vendor, model, source: "native", requiredEnv: native.requiredEnv };
  return describeModelsDevRoute(modelSpec, vendor, model, env);
}

/** The `azure:<deployment>` route: Chat Completions on the resource in `AZURE_OPENAI_ENDPOINT`. */
function describeAzureRoute(modelSpec: string, deployment: string, env: Readonly<Record<string, string | undefined>>): ModelRouteDescription {
  const requiredEnv = [[AZURE_OPENAI_API_KEY_ENV], [AZURE_OPENAI_ENDPOINT_ENV]];
  const endpoint = env[AZURE_OPENAI_ENDPOINT_ENV];
  const base = { vendor: "azure", model: deployment.trim(), source: "omega" as const, wire: "chat-completions" as const, requiredEnv };
  if (endpoint === undefined || endpoint.trim().length === 0) return base;
  const apiVersion = env[AZURE_OPENAI_API_VERSION_ENV];
  const resolved = resolveAzureOpenAIEndpoint(
    { endpoint, deployment, ...(apiVersion !== undefined && apiVersion.length > 0 ? { apiVersion } : {}) },
    modelSpec
  );
  return { ...base, requestUrl: withAzureApiVersion(`${resolved.baseUrl}/chat/completions`, resolved.apiVersion) };
}

/** A route built from the models.dev snapshot, or the factory's own refusal when there is none. */
function describeModelsDevRoute(
  modelSpec: string,
  vendor: string,
  model: string,
  env: Readonly<Record<string, string | undefined>>
): ModelRouteDescription {
  const registry = findModelsDevProvider(vendor) === undefined ? registryVendorRoute(vendor) : undefined;
  if (registry?.kind === "direct") {
    const urlReady = registry.urlEnv.every((name) => (env[name] ?? "").trim() !== "");
    const requestUrl = urlReady ? `${registryBaseUrl(registry, env, modelSpec).replace(/\/$/, "")}/chat/completions` : undefined;
    return {
      vendor,
      model,
      source: "registry",
      wire: "chat-completions",
      ...(requestUrl !== undefined ? { requestUrl } : {}),
      requiredEnv: [...(registry.keyEnv.length > 0 ? [registry.keyEnv] : []), ...registry.urlEnv.map((name) => [name])]
    };
  }
  const entry = registry?.kind === "catalog" ? findModelsDevProvider(registry.catalogId) : findModelsDevProvider(vendor);
  const route = entry === undefined ? undefined : modelsDevRoute(entry);
  if (route === undefined || !route.ok) return factoryRefusal(modelSpec);
  const { wire, path } = MODELS_DEV_WIRES[route.protocol];
  const requiredEnv = [...(route.keyEnv.length > 0 ? [route.keyEnv] : []), ...route.urlEnv.map((name) => [name])];
  const urlReady = route.urlEnv.every((name) => (env[name] ?? "") !== "");
  const requestUrl = urlReady ? `${modelsDevBaseUrl(route, env, modelSpec).replace(/\/$/, "")}${path}` : undefined;
  return { vendor, model, source: "models.dev", wire, ...(requestUrl !== undefined ? { requestUrl } : {}), requiredEnv };
}

/** Throw the error `createProviderFromModel` throws for `modelSpec`, word for word. */
function factoryRefusal(modelSpec: string): never {
  createProviderFromModel(modelSpec, { env: {} });
  throw new Error(`Model spec '${modelSpec}' has no route that describeModelRoute can describe.`);
}
