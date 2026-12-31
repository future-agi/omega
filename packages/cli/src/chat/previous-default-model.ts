import {
  carryModelProviderDefaults,
  isOneKeyFailoverForbidden,
  ModelFallbackError,
  modelProviderDeclaration,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  withModelFallbacks,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import {
  defaultModelForVendor,
  isCodexBackend,
  type ConnectBackendResolution,
  type ResolveConnectBackendOptions,
} from "../connect/backend.js";
import { resolveConnectBackend } from "../connect/spelled-backend.js";
import { isVendorAddress } from "../connect/own-address.js";
import {
  isLocalServerVendor,
  probeLocalServer,
  rememberedLocalServerProbe,
} from "../connect/local-server-probe.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { telemetryHttpStatus } from "../telemetry/schema.js";
import {
  GATEWAY_DEFAULT_IN_190,
  insteadOfDefault,
  isRefusedDefaultModel,
  rememberDefaultModel,
  rememberInsteadOfDefault,
  rememberRefusedDefaultModel,
} from "./default-model-notice.js";
import { GATEWAY_FALLBACK_MODEL } from "./gateway-billed-cost.js";
import { gatewayBeginsWith } from "./gateway-first-model.js";
import { checkManagedModelPolicy, loadManagedSettings } from "./managed-settings.js";
import { MODEL_REFUSALS } from "./model-refusals.js";
import { isNoDearer, unnamedDefaultOf, withUnnamedDefault } from "./other-models.js";
import { previousSmallOpenAiModel } from "./openai-small-model.js";
import { modelsAt, nextAtOwnServer, ownServerPlace } from "./own-server-model.js";
import { resolveChatRequestedReasoningEffort } from "./reasoning-effort-provider.js";
import { earlierDefault, isAllowed } from "./start-default-model.js";

export { isVendorAddress };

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
function tellRefusals(provider: ModelProvider, isRefusal = isModelRefusal): ModelProvider {
  const fail = (error: unknown): never => {
    throw isRefusal(error) ? new ModelRefused(error) : error;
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

/** A default model with its provider, such as the one a chat goes on with after its default was refused. */
export interface PreviousDefault {
  readonly model: string;
  readonly provider: ModelProvider;
}

interface Pair {
  readonly model: string;
  /** Set once the previous default has answered. */
  inUse: boolean;
  readonly listeners: ((next: PreviousDefault) => void)[];
  /** Called when the provider refuses every one of the models. */
  readonly onAllRefused?: () => void;
  /** Which refusals count, where not every one does. */
  readonly isRefusal?: (error: unknown) => boolean;
  /** Looks for the model to go on with, once the first one is refused; false where there is none. */
  readonly choose?: () => Promise<boolean>;
  /** The provider of the model that `choose` found, where that is another one. */
  readonly chosen?: () => ModelProvider | undefined;
}
type Wrap = (provider: ModelProvider) => ModelProvider;
const pairs = new WeakMap<
  ModelProvider,
  { readonly primary: ModelProvider; readonly previous: ModelProvider; readonly pair: Pair; readonly wrapChosen: Wrap }
>();

/** The model `provider` goes on with when its default is refused, if there is one. */
export function previousDefaultOf(provider: ModelProvider): string | undefined {
  return pairs.get(provider)?.pair.model;
}

/**
 * Whether the provider in use would go on with another model than the `before` of this choice. So it is in a chat that started on
 * the default model when `/model auto` chooses that same model.
 */
export const goesOnElsewhere = (
  { before }: { readonly before?: string },
  inUse: ModelProvider | undefined,
): boolean =>
  before !== undefined && (inUse === undefined || previousDefaultOf(inUse) !== before);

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
  // The wrapper sends the same credential, so a chat that goes on with either model stops as well when it is removed.
  const carried = (each: ModelProvider) =>
    withUnnamedDefault(
      withProviderCredential(wrap(each), providerCredential(each)),
      unnamedDefaultOf(each),
    );
  return found === undefined
    ? carried(provider)
    : withUnnamedDefault(
        pairDefaults(carried(found.primary), wrapEachDefault(found.previous, wrap), found.pair, (chosen) =>
          carried(found.wrapChosen(chosen)),
        ),
        unnamedDefaultOf(provider),
      );
}

/**
 * `primary`, the default model, until the provider refuses it for this account: then the same request goes to `previous`,
 * and every later one goes there directly. An answer that has begun is never asked for again.
 */
function pairDefaults(
  primary: ModelProvider,
  previous: ModelProvider,
  pair: Pair,
  wrapChosen: Wrap = (provider) => provider,
): ModelProvider {
  let wrapped: { readonly from: ModelProvider; readonly provider: ModelProvider } | undefined;
  /** The second one of the two. */
  const second = (): ModelProvider => {
    const from = pair.chosen?.();
    if (from === undefined) return previous;
    if (wrapped?.from !== from) wrapped = { from, provider: wrapChosen(from) };
    return wrapped.provider;
  };
  const found = async (): Promise<ModelProvider> => {
    if (!pair.inUse && pair.choose !== undefined && !(await pair.choose()))
      throw new ModelRefused(new Error("no other model to go on with"));
    return second();
  };
  const active = (): ModelProvider => (pair.inUse ? second() : primary);
  const older: ModelProvider = {
    ...previous,
    generate: async (request) => {
      const provider = await found();
      return await provider.generate(requestFor(provider, pair.model, request));
    },
  };
  if (previous.stream !== undefined) {
    (older as { stream?: ModelProvider["stream"] }).stream = async function* (request) {
      const provider = await found();
      yield* provider.stream!(requestFor(provider, pair.model, request));
    };
  }
  const attempt = () => {
    let refused = false;
    const chain = withModelFallbacks(tellRefusals(primary, pair.isRefusal), [tellRefusals(older)], {
      shouldFallback: (error) => error instanceof ModelRefused,
      onFallback: () => {
        refused = true;
      },
    });
    const answered = (): void => {
      if (!refused || pair.inUse) return;
      pair.inUse = true;
      carryModelProviderDefaults(second(), both);
      for (const listener of pair.listeners) listener({ model: pair.model, provider: second() });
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
      const response = await chain
        .generate(request)
        .catch((error: unknown) => throwVendorError(error, pair));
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
        throwVendorError(error, pair);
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
  // The core counts this one only as a plain field. With a getter each late hint would stand in the head of the request, and the
  // provider could take nothing of the conversation so far from its cache.
  if ([primary, previous].every((each) => modelProviderDeclaration(each).keepsTurnHints === true))
    Object.defineProperty(both, "keepsTurnHints", {
      value: true,
      enumerable: true,
      configurable: true,
    });
  // Only a pair of composites is one: a plain pair stays a single route, as its default was.
  if (Object.hasOwn(primary, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)) {
    Object.defineProperty(both, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, {
      value: (map: (provider: ModelProvider) => ModelProvider) =>
        pairDefaults(map(primary), map(previous), pair, (chosen) => map(wrapChosen(chosen))),
    });
  }
  carryModelProviderDefaults(active(), both); // so the trace still tells which defaults and settings a request has
  pairs.set(both, { primary, previous, pair, wrapChosen });
  return withProviderCredential(both, providerCredential(primary));
}

/** The vendor's own words: when both models are refused, those about the first, and about Omega's own where the plan has neither. */
function throwVendorError(error: unknown, pair: Pair): never {
  if (error instanceof ModelFallbackError) {
    pair.onAllRefused?.();
    const refusals = error.failures.flatMap(({ error: each }) => (each instanceof ModelRefused ? [each.refusal] : []));
    if (pair.isRefusal !== undefined && refusals.length > 1 && refusals.every(pair.isRefusal)) throw refusals.at(-1);
    if (refusals.length > 0) throw refusals[0];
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

/** Where a start says which default it uses. */
interface DefaultStart {
  readonly key: string;
  readonly vendor: string;
  readonly label: string;
  readonly env: NodeJS.ProcessEnv;
  readonly notice: (line: string) => void;
  /** How this command takes another model, when it has no chat to type `/model` in. */
  readonly choose?: string;
}

const toChoose = ({ choose = "--model or /model" }: DefaultStart): string =>
  `To choose another: ${choose}`;

/**
 * Whether the managed settings of this machine allow `before` and not `current`, the default that nobody named. The start
 * then runs on `before`, and this says so once.
 */
export function isWithheldDefault(current: string, before: string, start: DefaultStart): boolean {
  const { key, vendor, env } = start;
  if (isAllowed(vendor, current, env) || !isAllowed(vendor, before, env)) return false;
  if (rememberDefaultModel(`${key} not allowed`, current, env))
    start.notice(
      `${current} is not allowed by the managed settings of this machine; using ${before}, the default before it. ${toChoose(start)}`,
    );
  return true;
}

/**
 * The provider of `current`, a default model that nobody named, which goes on with `before` when the account can not use it,
 * says so once and remembers it under `key`.
 */
function withPreviousDefault(
  current: PreviousDefault,
  before: PreviousDefault,
  told: DefaultStart,
): ModelProvider {
  return pairDefaults(current.provider, before.provider, {
    model: before.model,
    inUse: false,
    listeners: [
      () => {
        rememberRefusedDefaultModel(told.key, current.model, told.env);
        told.notice(
          `${current.model} is not available to this ${told.label} account; using ${before.model}, the default before it. ${toChoose(told)}`,
        );
      },
    ],
  });
}

/**
 * The small OpenAI default for a start that names no model: `prefix` and the model, on the server at `address`. An address of
 * the person's own stays on the model before it. So do an account that was refused the new model before, and a machine whose
 * managed settings do not allow the new one, while OpenAI has it.
 */
export function resolveSmallDefault(
  start: DefaultStart & {
    readonly address: string;
    readonly model: string;
    readonly prefix: string;
  },
  build: (model: string) => ModelProvider,
): PreviousDefault {
  const own = !isVendorAddress(start.address);
  const small = own ? previousSmallOpenAiModel(new Date(0)) : previousSmallOpenAiModel();
  const current = { model: start.model, provider: build(start.model) };
  if (small === undefined || !isAllowed(start.vendor, `${start.prefix}${small}`, start.env))
    return current;
  const model = `${start.prefix}${small}`;
  const before = { model, provider: build(model) };
  if (
    own ||
    isRefusedDefaultModel(start.key, start.model, start.env) ||
    isWithheldDefault(start.model, model, start)
  )
    return before;
  return { model: current.model, provider: withPreviousDefault(current, before, start) };
}

/**
 * The model that the gateway began with (gateway-first-model.ts). Where it lists none of those: {@link resolveSmallDefault} for the
 * Future AGI gateway, which lists the models as `openai/...`, and at an address of the person's own the model of 1.9.0, unless the
 * managed settings do not allow it.
 */
export function resolveGatewayDefault(
  env: NodeJS.ProcessEnv,
  notice: (line: string) => void,
  build: (model: string) => ModelProvider,
  isChat = false,
): PreviousDefault {
  const address = env.OMEGA_MODEL_BASE_URL ?? "";
  const first = gatewayBeginsWith(address, env, isChat);
  if (first !== undefined) return { model: first, provider: build(first) };
  const model = GATEWAY_DEFAULT_IN_190;
  if (!isVendorAddress(address) && isAllowed("gateway", model, env))
    return { model, provider: build(model) };
  return resolveSmallDefault(
    {
      key: "gateway",
      vendor: "gateway",
      label: "Future AGI gateway",
      address,
      model: GATEWAY_FALLBACK_MODEL,
      prefix: "openai/",
      env,
      notice,
    },
    build,
  );
}

/**
 * {@link resolveConnectBackend} for a start on which nobody has to have named a model. A model named with a flag, a variable or
 * in the settings is used as it is. The default can go on with the default before it, when that one still works and the
 * managed settings allow it; a provider that refused the default once starts on the previous one until the default changes. So
 * does a machine whose managed settings do not allow the new default, and a server at an address of the person's own, also
 * after the vendor has ended the previous one. A model that the person took when the provider refused the default goes before
 * all of them. The provider is marked as one whose model nobody named (chat/refused-default.ts), but not that of a sign-in with
 * a default of its own: its list of models is another one, and that of ChatGPT is {@link NEXT_CHATGPT_MODELS}.
 */
export async function resolveDefaultConnectBackend(
  options: ResolveConnectBackendOptions,
  notice: (line: string) => void,
  saved?: SavedModel,
): Promise<ConnectBackendResolution> {
  const started = await resolveUnnamedStart(options, notice);
  const env = options.env ?? process.env;
  const { vendor } = options;
  const { defaultModel, modelEnv } = VENDOR_PROFILES[vendor];
  const named = options.model !== undefined || (env[modelEnv]?.trim() ?? "") !== "";
  if (started.ok && named && saved !== undefined)
    return await withModelInPlan(started, options, notice, saved);
  if (!started.ok || named) return started;
  const { provider, authMode } = started;
  if (defaultModelForVendor(vendor, authMode) !== defaultModel) return started;
  const { models } = providerCredential(provider) ?? {};
  const ask = options.fetch !== undefined ? { env, fetch: options.fetch } : { env };
  withUnnamedDefault(provider, {
    vendor,
    standard: defaultModel,
    signIn: authMode === "oauth",
    listed: async () =>
      isLocalServerVendor(vendor) ? (await probeLocalServer(vendor, ask)).models : await models?.(),
  });
  return started;
}

/** The model comes from the settings, and a person is at the chat. */
export interface SavedModel {
  /** Takes it out of the settings. False when those of a project that a team shares still name it. */
  readonly forget: () => boolean;
}

/**
 * A model of the settings goes on with Omega's own when the plan of the key does not have it, so that no message is lost: with a free key
 * of Google every call of the saved one is refused, also tomorrow. Omega 1.14.2 had saved such models for people who only pressed Enter.
 * The other one is never dearer, and what is refused leaves the settings.
 */
async function withModelInPlan(
  started: Extract<ConnectBackendResolution, { ok: true }>,
  options: ResolveConnectBackendOptions,
  notice: (line: string) => void,
  saved: SavedModel,
): Promise<ConnectBackendResolution> {
  const { vendor } = options;
  const env = options.env ?? process.env;
  const model = defaultModelForVendor(vendor, started.authMode);
  if (
    started.authMode !== "apiKey" ||
    model === started.model ||
    asksOwnServer(vendor, env) ||
    !isAllowed(vendor, model, env) ||
    !isNoDearer(vendor, model, started.model)
  )
    return started;
  const other = await resolveConnectBackend({
    ...options,
    model,
    onKeyInsteadOfSignIn: () => undefined, // said by the first one
  });
  if (!other.ok) return started;
  const maker = VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
  const provider = pairDefaults(started.provider, other.provider, {
    model,
    inUse: false,
    isRefusal: lacksModelInPlan,
    listeners: [
      () => {
        notice(
          saved.forget()
            ? `Your ${maker} plan does not include ${started.model}. Omega uses ${model} from now on. To choose another: /model`
            : `Your ${maker} plan does not include ${started.model}, which this project names. Omega uses ${model} in this chat.`,
        );
      },
    ],
  });
  return { ...started, provider };
}

/** The model that a person took on a local server which did not have the default, while that server still has it. */
function takenOnLocalServer(vendor: ConnectVendor, env: NodeJS.ProcessEnv): string | undefined {
  const { defaultModel, modelEnv } = VENDOR_PROFILES[vendor];
  if (!isLocalServerVendor(vendor) || env[modelEnv]?.trim()) return undefined;
  const taken = insteadOfDefault(vendor, defaultModel, env);
  const has = rememberedLocalServerProbe(vendor)?.models ?? [];
  return taken !== undefined && has.includes(taken) && isAllowed(vendor, taken, env)
    ? taken
    : undefined;
}

async function resolveUnnamedStart(
  options: ResolveConnectBackendOptions,
  notice: (line: string) => void,
): Promise<ConnectBackendResolution> {
  const resolved = await resolveConnectBackend(options);
  if (options.onKeyInsteadOfSignIn !== undefined) options = { ...options, onKeyInsteadOfSignIn: () => undefined }; // said above
  const env = options.env ?? process.env;
  const { vendor } = options;
  const profile = VENDOR_PROFILES[vendor];
  if (resolved.ok && isCodexBackend(vendor, resolved.authMode)) {
    const named = options.model !== undefined || (env[profile.modelEnv]?.trim() ?? "") !== "";
    return named || resolved.model !== defaultModelForVendor(vendor, resolved.authMode)
      ? resolved
      : await withNextChatGptModels(resolved, options, notice);
  }
  if (!resolved.ok || options.model !== undefined) return resolved;
  const earlier = earlierDefault(vendor, resolved.model, env);
  if (earlier === undefined) {
    const taken = takenOnLocalServer(vendor, env);
    if (taken === undefined || taken === resolved.model) return resolved;
    const now = await resolveConnectBackend({ ...options, model: taken });
    return now.ok ? now : resolved;
  }
  const { model, because } = earlier;
  const before = await resolveConnectBackend({ ...options, model });
  if (!before.ok) return resolved;
  const told = { key: vendor, vendor, label: profile.label, env, notice };
  if (because === "not allowed") isWithheldDefault(resolved.model, model, told); // says so once
  if (because === "own address")
    return { ...before, provider: withModelAtOwnAddress(before, resolved, options, told) };
  if (because !== "if refused") return before;
  return { ...resolved, provider: withPreviousDefault(resolved, before, told) };
}

/** {@link withModelOfOwnServer} for a chat. */
function withModelAtOwnAddress(
  before: Extract<ConnectBackendResolution, { ok: true }>,
  now: Extract<ConnectBackendResolution, { ok: true }>,
  options: ResolveConnectBackendOptions,
  told: DefaultStart,
): ModelProvider {
  const { vendor } = options;
  return withModelOfOwnServer(before, now, {
    ...told,
    vendor,
    place: ownServerPlace(vendor, told.env),
    listed: async () => await providerCredential(before.provider)?.models?.(),
    build: async (model) => {
      const built = await resolveConnectBackend({ ...options, model, onKeyInsteadOfSignIn: () => undefined }); // said by the first one
      return built.ok ? built.provider : undefined;
    },
    remember: (model) => rememberInsteadOfDefault(vendor, now.model, model, told.env),
  });
}

interface OwnServerStart extends DefaultStart {
  readonly place: string;
  /** The models that the server names, asked with the key that the requests carry. */
  readonly listed: () => Promise<readonly string[] | undefined>;
  readonly build: (model: string) => Promise<ModelProvider | undefined>;
  readonly remember: (model: string) => void;
  /** Says that there is no model to go on with, where nothing else does. */
  readonly none?: (names: readonly string[]) => void;
}

/**
 * The model that Omega has always asked for at an address of the person's own, until that server refuses it: then the same request goes to a
 * model that the server names, or to the default of now where it names none (own-server-model.ts). What answers is remembered for this
 * address, and only for this one.
 */
export function withModelOfOwnServer(
  before: PreviousDefault,
  now: PreviousDefault,
  told: OwnServerStart,
): ModelProvider {
  let next: { readonly model: string; readonly provider?: ModelProvider } = { model: now.model };
  let asked: Promise<boolean> | undefined;
  const choose = async (): Promise<boolean> => {
    const listed = await told.listed().catch(() => undefined);
    const model = nextAtOwnServer(told.place, listed, before.model, now.model);
    if (model === undefined || !isAllowed(told.vendor, model, told.env)) return false;
    if (model === now.model) return true;
    const provider = await told.build(model);
    if (provider !== undefined) next = { model, provider };
    return provider !== undefined;
  };
  return pairDefaults(before.provider, now.provider, {
    get model() {
      return next.model;
    },
    inUse: false,
    choose: () =>
      (asked ??= choose()
        .catch(() => false)
        .then((isFound) => {
          asked = undefined; // the next message asks again: the server may have others by then
          return isFound;
        })),
    chosen: () => next.provider,
    onAllRefused: () => told.none?.(modelsAt(told.place).filter((id) => id !== before.model)),
    listeners: [
      ({ model }) => {
        told.remember(model);
        told.notice(
          `Your model server has no ${before.model}. Omega uses ${model} there from now on. ${toChoose(told)}`,
        );
      },
    ],
  });
}

/**
 * What a ChatGPT sign-in goes on with when its workspace does not have the default, in this order. In Enterprise and Edu an
 * administrator has to enable GPT-6 Luna first, and GPT-6.2 Sol too: they may have enabled only the second
 * (developers.openai.com/codex/enterprise/workspace-model-availability, read 2026-12-23). GPT-6.1 Terra follows GPT-5.6 Terra,
 * and GPT-5.6 Terra, the default of 1.9.0, is what workspaces with UAE inference residency still have.
 */
export const NEXT_CHATGPT_MODELS: readonly string[] = ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.6-terra"];

/**
 * A ChatGPT sign-in on its default, which goes on with {@link NEXT_CHATGPT_MODELS} when OpenAI refuses it. Nothing is
 * remembered: an administrator can enable the default any day, and the next sign-in can be another account.
 */
async function withNextChatGptModels(
  resolved: Extract<ConnectBackendResolution, { ok: true }>,
  options: ResolveConnectBackendOptions,
  notice: (line: string) => void,
): Promise<ConnectBackendResolution> {
  const managed = loadManagedSettings(options.env ?? process.env);
  if (managed.failClosed === true) return resolved;
  const models = NEXT_CHATGPT_MODELS.filter(
    (model) => checkManagedModelPolicy(managed.settings, model, options.vendor).allowed,
  );
  let next: PreviousDefault | undefined;
  for (const model of [...models].reverse()) {
    const resolve = () => resolveConnectBackend({ ...options, model });
    const built = await resolve();
    if (!built.ok) continue;
    const one = { model, provider: withSavedSignIn(built.provider, resolve) };
    next = next === undefined ? one : oneAfterTheOther(one, next);
  }
  if (next === undefined) return resolved;
  const last = next;
  let told = false;
  const provider = pairDefaults(resolved.provider, last.provider, {
    get model() {
      return last.model;
    },
    inUse: false,
    listeners: [
      ({ model }) =>
        notice(
          `${resolved.model} is not enabled for this ChatGPT account; using ${model}. In a ChatGPT workspace an administrator can enable it. To choose another: --model or /model`,
        ),
    ],
    onAllRefused: () => {
      if (told) return;
      told = true;
      notice(
        `None of ${[resolved.model, ...models].join(", ")} is enabled for this ChatGPT account. In a ChatGPT workspace, ask an administrator to enable one of them. To choose another: --model or /model`,
      );
    },
  });
  return { ...resolved, provider };
}

/** `first`, and `next` once the provider has refused it. */
function oneAfterTheOther(first: PreviousDefault, next: PreviousDefault): PreviousDefault {
  const pair: Pair = {
    get model() {
      return next.model;
    },
    inUse: false,
    listeners: [],
  };
  return {
    get model() {
      return pair.inUse ? next.model : first.model;
    },
    provider: pairDefaults(first.provider, next.provider, pair),
  };
}

/** What `/model auto` does when the provider refuses the model it chose. */
export interface AutoModelChoice {
  /** The model it would have used before, when it took a newer one of the same line. */
  readonly before?: string | undefined;
  readonly notice: (line: string) => void;
  readonly refused: () => void;
}

/**
 * {@link resolveConnectBackend} for a model that `/model auto` chose. When it is the newest of its line and the account can not
 * use it, the same request goes to `before`, which the managed settings have to allow as well. The next chat remembers that, but
 * not for a ChatGPT sign-in: an administrator can enable the model any day. The provider's default model goes on as at a start.
 */
export async function resolveAutoModelBackend(
  options: ResolveConnectBackendOptions & { readonly model: string },
  { before, notice, refused }: AutoModelChoice,
): Promise<ConnectBackendResolution> {
  options = { ...options, chosenByOmega: true };
  const resolved = await resolveConnectBackend(options);
  if (options.onKeyInsteadOfSignIn !== undefined)
    options = { ...options, onKeyInsteadOfSignIn: () => undefined }; // said above
  const env = options.env ?? process.env;
  const { vendor } = options;
  if (!resolved.ok) return resolved;
  if (before === undefined) {
    const byName = options.model !== defaultModelForVendor(vendor, resolved.authMode);
    if (byName || env[VENDOR_PROFILES[vendor].modelEnv]?.trim()) return resolved;
    const { model: _default, ...unnamed } = options;
    const standard = await resolveDefaultConnectBackend(unnamed, notice);
    if (standard.ok) onPreviousDefault(standard.provider, refused);
    return standard;
  }
  if (!isAllowed(vendor, before, env)) return resolved;
  const resolveBefore = () => resolveConnectBackend({ ...options, model: before });
  const earlier = await resolveBefore();
  if (!earlier.ok) return resolved;
  const signIn = isCodexBackend(vendor, resolved.authMode);
  const { model } = resolved;
  const provider = pairDefaults(
    resolved.provider,
    signIn ? withSavedSignIn(earlier.provider, resolveBefore) : earlier.provider,
    {
      model: before,
      inUse: false,
      listeners: [
        () => {
          refused();
          if (!signIn) rememberRefusedDefaultModel(`${vendor} auto ${model}`, model, env);
          notice(
            `${model} is not available to this ${signIn ? "ChatGPT" : VENDOR_PROFILES[vendor].label} account; /model auto goes on with ${before}. To choose another: /model`,
          );
        },
      ],
    },
  );
  return { ...resolved, provider };
}

/**
 * `provider`, built again from the saved sign-in when it is first asked. The model before it may have renewed the sign-in by
 * then, and OpenAI takes each renewal token once.
 */
function withSavedSignIn(
  provider: ModelProvider,
  resolve: () => Promise<ConnectBackendResolution>,
): ModelProvider {
  let built: ModelProvider | undefined;
  const current = async () => {
    if (built !== undefined) return built;
    const now = await resolve();
    // Without the sign-in, a key may have been found in its place: that one is not taken here.
    const { authMode } = providerCredential(provider) ?? {};
    if (now.ok && providerCredential(now.provider)?.authMode === authMode) built = now.provider;
    return built ?? provider;
  };
  const { [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: _whole, ...own } = provider;
  const whole: ModelProvider = {
    ...own,
    generate: async (request) => await (await current()).generate(request),
    ...(provider.stream !== undefined
      ? {
          stream: async function* (request) {
            const now = await current();
            if (now.stream !== undefined) yield* now.stream(request);
          },
        }
      : {}),
  };
  // A chat that goes on with this model stops as well when the sign-in is removed.
  return withProviderCredential(whole, providerCredential(provider));
}
import { providerCredential, withProviderCredential } from "../connect/provider-credential.js";
import { asksOwnServer } from "./config.js";
import { lacksModelInPlan } from "./retry-policy.js";
