import {
  StructuredResponsesProvider,
  modelProviderDeclaration,
  type StructuredResponsesOptions,
  type JsonObject,
  type JsonValue,
  type Modality,
  type ModelProvider,
  type ModelProviderConformanceKitResult,
  type ModelStreamEvent
} from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  mergeGatewayRoutingHeaders,
  pinModelRequestPrefixForCache,
  resolveOmegaGatewayRoutingFromEnv,
  runOmegaModelProviderConformanceKit,
  type OmegaGatewayRoutingOptions,
  type OmegaModelProviderAdapter,
  type OmegaModelProviderConformanceKitOptions,
  type OmegaModelProviderGenerateContext,
  type OmegaModelProviderStreamContext
} from "@omega/model-provider-adapter";
import type { OmegaModelProviderKitCliContext } from "@omega/model-provider-adapter/cli";

export const OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID = "@omega/model-response-provider" as const;
export const OMEGA_MODEL_RESPONSE_PROVIDER_KIND = "responses-compatible" as const;
export const OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY = "response-compatible" as const;

export interface OmegaResponseModelProviderConfig extends Omit<StructuredResponsesOptions, "id"> {
  readonly id?: string;
  readonly credentialRef?: string;
  readonly supports?: readonly Modality[];
  readonly providerKind?: string;
  readonly packageId?: string;
  readonly adapterFamily?: string;
  /** Optional public gateway routing headers (`X-Omega-Surface`, `X-Omega-Session-Id`, `X-Omega-Eval-Flex`). */
  readonly gatewayRouting?: OmegaGatewayRoutingOptions;
  /** Canonicalize static system-prompt and tool-schema ordering for KV prompt-cache reuse. Defaults to `true` when `gatewayRouting` is set. */
  readonly pinPrefixForCache?: boolean;
}

export interface OmegaResponseModelProviderEnvironment extends Readonly<Record<string, string | undefined>> {
  readonly OMEGA_MODEL_PROVIDER_ID?: string;
  readonly OMEGA_MODEL_BASE_URL?: string;
  readonly MODEL_SERVING_BASE_URL?: string;
  readonly MODEL_SERVING_URL?: string;
  readonly OMEGA_MODEL?: string;
  readonly OMEGA_MODEL_REASONING_EFFORT?: string;
  readonly OMEGA_MODEL_MAX_OUTPUT_TOKENS?: string;
  readonly TURING_SMALL_MODEL?: string;
  readonly TURING_MODEL?: string;
  readonly OMEGA_GATEWAY_SURFACE?: string;
  readonly OMEGA_SURFACE?: string;
  readonly OMEGA_SESSION_ID?: string;
  readonly OMEGA_EVAL_FLEX?: string;
}

export interface OmegaResponseModelProviderFromEnvOptions extends Omit<Partial<OmegaResponseModelProviderConfig>, "model" | "baseUrl" | "apiKey"> {
  readonly env?: OmegaResponseModelProviderEnvironment;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
}

// `prompt` here is the kit's smoke prompt (a string), so the provider's `prompt` template option is left out.
export interface OmegaResponseModelProviderConformanceKitOptions extends Omit<
  OmegaModelProviderConformanceKitOptions,
  "provider" | "providerKind" | "providerModel" | "credentialRef" | "packageId" | "adapterFamily" | "redactionSecrets"
>, Omit<OmegaResponseModelProviderConfig, "prompt"> {
  readonly live?: boolean;
  readonly redactionSecrets?: readonly string[];
}

/**
 * A model provider for an OpenAI-compatible Responses API endpoint, packaged as an adapter with a
 * descriptor (provider kind, model, credential reference, package id). It wraps
 * `StructuredResponsesProvider` and forwards its spend-budget declarations, so a hard spend budget can
 * price it. The id defaults to `response-model-provider`.
 */
export function createOmegaResponseModelProvider(config: OmegaResponseModelProviderConfig): OmegaModelProviderAdapter {
  const providerId = config.id ?? "response-model-provider";
  const providerKind = config.providerKind ?? OMEGA_MODEL_RESPONSE_PROVIDER_KIND;
  const packageId = config.packageId ?? OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID;
  const adapterFamily = config.adapterFamily ?? OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY;
  // Every StructuredResponsesOptions field the config type accepts reaches the core provider (token,
  // timeoutMs, supportsTemperature, honorsMaxOutputTokens, requireStream, ...); only the adapter's own
  // descriptor fields stay here. `metadata` is a Responses API field and is also merged into the descriptor.
  const {
    id: _id,
    credentialRef: _credentialRef,
    supports: _supports,
    providerKind: _providerKind,
    packageId: _packageId,
    adapterFamily: _adapterFamily,
    gatewayRouting,
    pinPrefixForCache,
    ...innerOptions
  } = config;
  const mergedHeaders = mergeGatewayRoutingHeaders(gatewayRouting, innerOptions.defaultHeaders);
  const routingSessionId =
    gatewayRouting !== undefined && Object.hasOwn(gatewayRouting, "sessionId") ? gatewayRouting.sessionId : undefined;
  const shouldPinPrefix = pinPrefixForCache ?? (gatewayRouting !== undefined);
  const prepareRequest = (request: OmegaModelProviderGenerateContext["request"]) =>
    shouldPinPrefix
      ? pinModelRequestPrefixForCache(request, {
          ...(routingSessionId !== undefined ? { sessionId: routingSessionId } : {})
        })
      : request;
  const inner = new StructuredResponsesProvider({
    ...innerOptions,
    ...(mergedHeaders !== undefined ? { defaultHeaders: mergedHeaders } : {}),
    id: providerId
  });
  return createOmegaModelProviderAdapter(compact({
    id: providerId,
    supports: config.supports ?? inner.supports,
    toolResultMedia: inner.toolResultMedia,
    // The inner route's hard-budget declarations: without them a spend budget refuses every call.
    honorsMaxOutputTokens: inner.honorsMaxOutputTokens,
    hardBudget: inner.hardBudget,
    billing: inner.billing,
    ...modelProviderDeclaration(inner),
    providerKind,
    providerModel: config.model,
    ...(config.credentialRef !== undefined ? { credentialRef: config.credentialRef } : {}),
    packageId,
    adapterFamily,
    metadata: mergeJsonObjects(config.metadata, {
      providerKit: "model-response-provider",
      endpointStyle: "response",
      model: config.model,
      baseUrlRef: config.baseUrl,
      package: packageId,
      adapterFamily,
      providerKind
    }),
    generate: ({ request }: OmegaModelProviderGenerateContext) => inner.generate(prepareRequest(request)),
    stream: ({ request }: OmegaModelProviderStreamContext): AsyncIterable<ModelStreamEvent> => inner.stream(prepareRequest(request))
  }) as unknown as Parameters<typeof createOmegaModelProviderAdapter>[0]);
}

/**
 * Like `createOmegaResponseModelProvider`, configured from the environment: `OMEGA_MODEL_BASE_URL`,
 * `OMEGA_MODEL`, `OMEGA_MODEL_PROVIDER_ID`, and the API key from `OMEGA_MODEL_API_KEY` (or the variable
 * named by `apiKeyEnv`). Options override the environment. `OMEGA_MODEL_REASONING_EFFORT` and
 * `OMEGA_MODEL_MAX_OUTPUT_TOKENS` are read too. Throws when no base URL or no model is set.
 */
export function createOmegaResponseModelProviderFromEnv(options: OmegaResponseModelProviderFromEnvOptions = {}): OmegaModelProviderAdapter {
  const env = options.env ?? currentEnvironment();
  const apiKeyEnv = options.apiKeyEnv ?? "OMEGA_MODEL_API_KEY";
  const baseUrl = options.baseUrl ?? env.OMEGA_MODEL_BASE_URL ?? env.MODEL_SERVING_BASE_URL ?? env.MODEL_SERVING_URL;
  const model = options.model ?? env.OMEGA_MODEL ?? env.TURING_SMALL_MODEL ?? env.TURING_MODEL;
  const apiKey = options.apiKey ?? env[apiKeyEnv];
  if (baseUrl === undefined || baseUrl.length === 0) {
    throw new Error("Omega response model provider requires baseUrl or OMEGA_MODEL_BASE_URL.");
  }
  if (model === undefined || model.length === 0) {
    throw new Error("Omega response model provider requires model or OMEGA_MODEL.");
  }
  const gatewayRouting = resolveOmegaGatewayRoutingFromEnv(env, options.gatewayRouting);
  return createOmegaResponseModelProvider(compact({
    ...omitEnvOnlyOptions(options),
    id: options.id ?? env.OMEGA_MODEL_PROVIDER_ID ?? "response-model-provider",
    baseUrl,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(gatewayRouting !== undefined ? { gatewayRouting } : {}),
    reasoningEffort: options.reasoningEffort ?? env.OMEGA_MODEL_REASONING_EFFORT,
    maxOutputTokens: options.maxOutputTokens ?? positiveInteger(env.OMEGA_MODEL_MAX_OUTPUT_TOKENS),
    credentialRef: options.credentialRef ?? apiKeyEnv
  }) as unknown as OmegaResponseModelProviderConfig);
}

/**
 * Options that belong to the conformance kit alone. `timeoutMs` is the smoke call's deadline and stays
 * here; every other option builds the provider.
 */
const RESPONSE_KIT_ONLY_OPTION_KEYS: ReadonlySet<string> = new Set([
  "streamIntegrity",
  "prompt",
  "expectedText",
  "challenge",
  "challengeNonce",
  "agent",
  "timeoutMs",
  "generatedAt",
  "requiredModalities",
  "requireLive",
  "releaseEvidence",
  "proofReceipt",
  "forbiddenSubstrings"
]);

/**
 * Builds the provider and the options for the provider conformance kit in one step. The run counts as
 * live when an API key is given, and the key is added to the strings redacted from the report.
 */
export function createOmegaResponseModelProviderConformanceKitOptions(
  options: OmegaResponseModelProviderConformanceKitOptions
): OmegaModelProviderConformanceKitOptions {
  const { redactionSecrets, live, ...rest } = options;
  // Split on the KIT's keys, not on a list of provider keys: every option the kit does not own builds the
  // provider (token, parallelToolCalls, ...), so a new provider option can never be dropped silently.
  const kitOptions: Record<string, unknown> = {};
  const providerConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) continue;
    (RESPONSE_KIT_ONLY_OPTION_KEYS.has(key) ? kitOptions : providerConfig)[key] = value;
  }
  const { model, apiKey, metadata, token } = options;
  const capturedSecrets = uniqueStrings([...(redactionSecrets ?? []), ...(apiKey !== undefined ? [apiKey] : [])]);
  if (token !== undefined) {
    providerConfig.token = async () => {
      const value = await token();
      if (value.length > 0 && !capturedSecrets.includes(value)) capturedSecrets.push(value);
      return value;
    };
  }
  const provider = createOmegaResponseModelProvider(providerConfig as unknown as OmegaResponseModelProviderConfig);
  return compact({
    ...kitOptions,
    provider,
    ...(provider.descriptor.providerKind !== undefined ? { providerKind: provider.descriptor.providerKind } : {}),
    providerModel: model,
    ...(provider.descriptor.credentialRef !== undefined ? { credentialRef: provider.descriptor.credentialRef } : {}),
    ...(provider.descriptor.packageId !== undefined ? { packageId: provider.descriptor.packageId } : {}),
    ...(provider.descriptor.adapterFamily !== undefined ? { adapterFamily: provider.descriptor.adapterFamily } : {}),
    live: live ?? apiKey !== undefined,
    requiredModalities: options.requiredModalities ?? ["text"],
    redactionSecrets: capturedSecrets,
    metadata: mergeJsonObjects(metadata, {
      providerKit: "model-response-provider",
      endpointStyle: "response"
    })
  }) as unknown as OmegaModelProviderConformanceKitOptions;
}

/**
 * Builds the provider and runs the conformance kit against it: a smoke call plus the required-modality
 * check.
 */
export async function runOmegaResponseModelProviderConformanceKit(
  options: OmegaResponseModelProviderConformanceKitOptions
): Promise<ModelProviderConformanceKitResult> {
  return await runOmegaModelProviderConformanceKit(createOmegaResponseModelProviderConformanceKitOptions(options));
}

/**
 * The kit entry point `omega model kit` and `omega-model-provider-kit run` load from this package. It
 * reads `--base-url`, `--model`, `--provider-id`, `--api-key-env`, `--required-modality`,
 * `--timeout-ms`, `--live` and `--require-live`, falling back to the `OMEGA_MODEL_*` variables, and
 * throws when no base URL or model is found.
 */
export function omegaResponseModelProviderKit(context: OmegaModelProviderKitCliContext): OmegaModelProviderConformanceKitOptions {
  const args = context.args;
  const env = context.env as OmegaResponseModelProviderEnvironment;
  const apiKeyEnv = valueAfter(args, "--api-key-env") ?? "OMEGA_MODEL_API_KEY";
  const baseUrl = valueAfter(args, "--base-url") ?? env.OMEGA_MODEL_BASE_URL ?? env.MODEL_SERVING_BASE_URL ?? env.MODEL_SERVING_URL;
  const model = valueAfter(args, "--model") ?? env.OMEGA_MODEL ?? env.TURING_SMALL_MODEL ?? env.TURING_MODEL;
  if (baseUrl === undefined || baseUrl.length === 0) {
    throw new Error("Omega response model provider kit requires --base-url or OMEGA_MODEL_BASE_URL.");
  }
  if (model === undefined || model.length === 0) {
    throw new Error("Omega response model provider kit requires --model or OMEGA_MODEL.");
  }
  const apiKey = env[apiKeyEnv];
  const requiredModalities = uniqueStrings([
    ...valuesAfter(args, "--required-modality"),
    ...valuesAfter(args, "--require-modality"),
    ...valuesAfter(args, "--modality")
  ]) as Modality[];
  return createOmegaResponseModelProviderConformanceKitOptions(compact({
    id: valueAfter(args, "--provider-id") ?? valueAfter(args, "--id") ?? env.OMEGA_MODEL_PROVIDER_ID ?? "response-model-provider",
    baseUrl,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    credentialRef: apiKeyEnv,
    ...(context.fetch !== undefined ? { fetch: context.fetch } : {}),
    generatedAt: valueAfter(args, "--generated-at"),
    timeoutMs: numberAfter(args, "--timeout-ms"),
    requiredModalities: requiredModalities.length > 0 ? requiredModalities : ["text"],
    requireLive: hasFlag(args, "--require-live"),
    live: hasFlag(args, "--live") || apiKey !== undefined,
    forbiddenSubstrings: valuesAfter(args, "--forbidden-substring"),
    metadata: {
      kitModule: OMEGA_MODEL_RESPONSE_PROVIDER_PACKAGE_ID,
      entrypoint: "omegaResponseModelProviderKit"
    }
  }) as unknown as OmegaResponseModelProviderConformanceKitOptions);
}

export default omegaResponseModelProviderKit;

/**
 * True when the provider is an adapter built by this package (its descriptor's adapter family is
 * `response-compatible`).
 */
export function isOmegaResponseModelProvider(provider: ModelProvider): provider is OmegaModelProviderAdapter {
  return "descriptor" in provider &&
    typeof (provider as OmegaModelProviderAdapter).descriptor === "object" &&
    (provider as OmegaModelProviderAdapter).descriptor.adapterFamily === OMEGA_MODEL_RESPONSE_PROVIDER_ADAPTER_FAMILY;
}

function omitEnvOnlyOptions(options: OmegaResponseModelProviderFromEnvOptions): Partial<OmegaResponseModelProviderConfig> {
  const { env: _env, apiKeyEnv: _apiKeyEnv, apiKey: _apiKey, baseUrl: _baseUrl, model: _model, ...rest } = options;
  return rest;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function numberAfter(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function currentEnvironment(): OmegaResponseModelProviderEnvironment {
  const processLike = (globalThis as { process?: { env?: OmegaResponseModelProviderEnvironment } }).process;
  return processLike?.env ?? {};
}

function mergeJsonObjects(...objects: readonly (JsonObject | undefined)[]): JsonObject {
  const merged: Record<string, JsonValue> = {};
  for (const object of objects) {
    if (object === undefined) continue;
    for (const [key, value] of Object.entries(object)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}
