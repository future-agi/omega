import {
  carryModelProviderDefaults,
  isOneKeyFailoverForbidden,
  ModelFallbackError,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  withModelFallbacks,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import {
  resolveConnectBackend,
  type ConnectBackendResolution,
  type ResolveConnectBackendOptions,
} from "../connect/backend.js";
import { anthropicBaseUrlFromEnv, VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import { telemetryHttpStatus } from "../telemetry/schema.js";
import {
  isRefusedDefaultModel,
  rememberDefaultModel,
  rememberRefusedDefaultModel,
} from "./default-model-notice.js";
import { checkManagedModelPolicy, loadManagedSettings } from "./managed-settings.js";
import { defaultModelIn190, oldDefaultModel } from "./old-default-models.js";
import { resolveChatRequestedReasoningEffort } from "./reasoning-effort-provider.js";

/**
 * How a provider says that this account can not use the model it was asked for, as the provider's own page prints it
 * (read 2026-12-23). A wrong key (401), a limit (429), an empty balance (402) or any other bad request is not in the list.
 */
const MODEL_REFUSALS: readonly (readonly [status: number, body: RegExp])[] = [
  // platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements
  [400, /must have data retention enabled/],
  // The same page and platform.claude.com/docs/en/api/errors: not_found_error. OpenAI, developers.openai.com/api/docs/guides/error-codes,
  // and Qwen, alibabacloud.com/help/en/model-studio/error-code: model_not_found. Poe, creator.poe.com/docs/external-applications/openai-compatible-api: not_found_error.
  [404, /"(?:code|type)"\s*:\s*"(?:model_not_found|ModelNotFound|not_found_error)"/],
  // Qwen, the same page: the workspace of the key may not call the model.
  [403, /Model\.AccessDenied|Model access denied/],
  // OpenAI for a project that may not use the model: community.openai.com/t/989589 and /t/1371814. Its other 403s have another code.
  [403, /"code"\s*:\s*"model_not_found"/],
  // docs.z.ai/api-reference/api-code: Unknown Model.
  [400, /"code"\s*:\s*"?1211\b/],
];

/** Whether the provider refused the model itself for this account, and did nothing. */
function isModelRefusal(error: unknown): boolean {
  if (isOneKeyFailoverForbidden(error)) return false;
  const status = telemetryHttpStatus(error);
  const text = error instanceof Error ? `${error.message}\n${String(error.cause ?? "")}` : "";
  return MODEL_REFUSALS.some(([code, body]) => code === status && body.test(text));
}

/** A refusal of the model. Not the vendor's error itself: the retries below have marked that one as final. */
class ModelRefused extends Error {
  constructor(readonly refusal: unknown) {
    super("the provider refused the model");
  }
}

/** `provider`, with a refusal of the model told apart from every other failure. */
function tellRefusals(provider: ModelProvider): ModelProvider {
  const fail = (error: unknown): never => {
    throw isModelRefusal(error) ? new ModelRefused(error) : error;
  };
  const stream = provider.stream?.bind(provider);
  return {
    ...provider,
    generate: (request) => provider.generate(request).catch(fail),
    ...(stream !== undefined
      ? {
          stream: async function* (request) {
            let begun = false;
            try {
              for await (const event of stream(request)) {
                begun = true;
                yield event;
              }
            } catch (error) {
              if (begun) throw error;
              fail(error);
            }
          },
        }
      : {}),
  };
}

/** The model a chat goes on with after its default was refused. */
export interface PreviousDefault {
  readonly model: string;
  readonly provider: ModelProvider;
}

interface Pair {
  readonly model: string;
  /** Set once the previous default has answered. */
  inUse: boolean;
  readonly listeners: ((next: PreviousDefault) => void)[];
}
const pairs = new WeakMap<
  ModelProvider,
  { readonly primary: ModelProvider; readonly previous: ModelProvider; readonly pair: Pair }
>();

/** The model `provider` goes on with when its default is refused, if there is one. */
export function previousDefaultOf(provider: ModelProvider): string | undefined {
  return pairs.get(provider)?.pair.model;
}

/** Calls `listener` when `provider` goes on with the previous default. Any other provider never does. */
export function onPreviousDefault(
  provider: ModelProvider,
  listener: (next: PreviousDefault) => void,
): void {
  pairs.get(provider)?.pair.listeners.push(listener);
}

/** `wrap(provider)`, with the wrapper around each of the two models when `provider` can go on with the previous default. */
export function wrapEachDefault(
  provider: ModelProvider,
  wrap: (provider: ModelProvider) => ModelProvider,
): ModelProvider {
  const found = pairs.get(provider);
  return found === undefined
    ? wrap(provider)
    : pairDefaults(wrap(found.primary), wrap(found.previous), found.pair);
}

/**
 * `primary`, the default model, until the provider refuses it for this account: then the same request goes to `previous`,
 * and every later one goes there directly. An answer that has begun is never asked for again.
 */
function pairDefaults(primary: ModelProvider, previous: ModelProvider, pair: Pair): ModelProvider {
  const active = (): ModelProvider => (pair.inUse ? previous : primary);
  const older: ModelProvider = {
    ...previous,
    generate: (request) => previous.generate(requestFor(previous, pair.model, request)),
  };
  if (previous.stream !== undefined) {
    const stream = previous.stream.bind(previous);
    (older as { stream?: ModelProvider["stream"] }).stream = (request) =>
      stream(requestFor(previous, pair.model, request));
  }
  const attempt = () => {
    let refused = false;
    const chain = withModelFallbacks(tellRefusals(primary), [tellRefusals(older)], {
      shouldFallback: (error) => error instanceof ModelRefused,
      onFallback: () => {
        refused = true;
      },
    });
    const answered = (): void => {
      if (!refused || pair.inUse) return;
      pair.inUse = true;
      carryModelProviderDefaults(previous, both);
      for (const listener of pair.listeners) listener({ model: pair.model, provider: previous });
    };
    return { chain, answered };
  };
  const both: ModelProvider = {
    get id() {
      return active().id;
    },
    get supports() {
      return active().supports;
    },
    async generate(request) {
      if (pair.inUse) return await older.generate(request);
      const { chain, answered } = attempt();
      const response = await chain.generate(request).catch(throwVendorError);
      answered();
      return response;
    },
  };
  if (primary.stream !== undefined && older.stream !== undefined) {
    (both as { stream?: ModelProvider["stream"] }).stream = async function* (request) {
      if (pair.inUse) {
        yield* older.stream!(request);
        return;
      }
      const { chain, answered } = attempt();
      try {
        for await (const event of chain.stream!(request)) {
          answered();
          yield event;
        }
      } catch (error) {
        throwVendorError(error);
      }
    };
  }
  // Everything else a provider says about itself (limits, route, prices) is that of the model in use.
  for (const key of new Set([...Reflect.ownKeys(primary), ...Reflect.ownKeys(previous)])) {
    if (Object.hasOwn(both, key) || key === "stream" || key === OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)
      continue;
    Object.defineProperty(both, key, {
      get: () => active()[key as keyof ModelProvider],
      enumerable: true,
      configurable: true,
    });
  }
  // Only a pair of composites is one: a plain pair stays a single route, as its default was.
  if (Object.hasOwn(primary, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)) {
    Object.defineProperty(both, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, {
      value: (map: (provider: ModelProvider) => ModelProvider) =>
        pairDefaults(map(primary), map(previous), pair),
    });
  }
  carryModelProviderDefaults(active(), both); // so the trace still tells which defaults and settings a request has
  pairs.set(both, { primary, previous, pair });
  return withProviderCredential(both, providerCredential(primary));
}

/** The vendor's own words: when both models are refused, those about the default. */
function throwVendorError(error: unknown): never {
  if (error instanceof ModelFallbackError) {
    const first = error.failures[0]?.error;
    if (first instanceof ModelRefused) throw first.refusal;
  }
  throw error;
}

/** `request` was made for the default: fit its effort to the previous model. */
function requestFor(provider: ModelProvider, model: string, request: ModelRequest): ModelRequest {
  const { reasoningEffort, ...rest } = request;
  const effort =
    reasoningEffort === undefined
      ? undefined
      : resolveChatRequestedReasoningEffort({
          effort: reasoningEffort,
          model,
          ...(provider.route !== undefined ? { providerId: provider.route.providerId } : {}),
        });
  return { ...rest, ...(effort !== undefined ? { reasoningEffort: effort } : {}) };
}

/**
 * Whether the requests go to an address of the person's own (a proxy, a local server) and not to the vendor. Such a server has
 * its own list of models, words its refusals its own way and may not speak the Responses API that a new default needs.
 */
function usesOwnAddress(vendor: ConnectVendor, env: NodeJS.ProcessEnv): boolean {
  const { kind } = VENDOR_PROFILES[vendor];
  const address =
    kind === "openai-responses"
      ? env.OPENAI_BASE_URL?.trim()
      : kind === "anthropic"
        ? anthropicBaseUrlFromEnv(env)
        : undefined;
  if (address === undefined || address === "") return false;
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  return !/^(?:[a-z]+\.)?api\.openai\.com$|^api\.anthropic\.com$/iu.test(host);
}

/**
 * {@link resolveConnectBackend} for a start on which nobody has to have named a model. A model named with a flag, a variable or
 * in the settings is used as it is. The default can go on with the default before it, when that one still works and the
 * managed settings allow it; a provider that refused the default once starts on the previous one until the default changes. So
 * does a server at an address of the person's own, and a machine whose managed settings do not allow the new default.
 */
export async function resolveDefaultConnectBackend(
  options: ResolveConnectBackendOptions,
  notice: (line: string) => void,
): Promise<ConnectBackendResolution> {
  const resolved = await resolveConnectBackend(options);
  const env = options.env ?? process.env;
  const { vendor } = options;
  const profile = VENDOR_PROFILES[vendor];
  const model = defaultModelIn190(vendor);
  if (
    !resolved.ok ||
    options.model !== undefined ||
    (env[profile.modelEnv]?.trim() ?? "") !== "" ||
    resolved.model !== profile.defaultModel ||
    model === undefined ||
    oldDefaultModel(vendor, model)?.ended !== false
  )
    return resolved;
  const managed = loadManagedSettings(env);
  if (
    managed.failClosed === true ||
    !checkManagedModelPolicy(managed.settings, model, vendor).allowed
  )
    return resolved;
  const before = await resolveConnectBackend({ ...options, model });
  if (!before.ok) return resolved;
  if (usesOwnAddress(vendor, env) || isRefusedDefaultModel(vendor, resolved.model, env))
    return before;
  if (!checkManagedModelPolicy(managed.settings, resolved.model, vendor).allowed) {
    if (rememberDefaultModel(`${vendor} not allowed`, resolved.model, env))
      notice(
        `${resolved.model} is not allowed by the managed settings of this machine; using ${model}, the default before it. To choose another: --model or /model`,
      );
    return before;
  }
  const provider = pairDefaults(resolved.provider, before.provider, {
    model,
    inUse: false,
    listeners: [
      () => {
        rememberRefusedDefaultModel(vendor, resolved.model, env);
        notice(
          `${resolved.model} is not available to this ${profile.label} account; using ${model}, the default before it. To choose another: --model or /model`,
        );
      },
    ],
  });
  return { ...resolved, provider };
}
import { providerCredential, withProviderCredential } from "../connect/provider-credential.js";
