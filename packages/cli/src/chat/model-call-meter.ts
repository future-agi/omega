import {
  carryModelProviderDefaults,
  expectedInputTokens,
  keepInternalCallsOnGenerate,
  modelProviderDeclaration,
  modelRequestServiceTier,
  modelResponseServiceTier,
  MODEL_STREAM_STALLED_ERROR_CODE,
  modelStreamStalledEnvelopeOf,
  normalizeModelUsage,
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelUsage,
} from "@omega/core";
import { isFutureAgiRoute } from "../society/future-agi-route.js";
import { partLength } from "./answer-part.js";
import { openGatewayCallBilling } from "./gateway-billed-cost.js";
import {
  markCallUsage,
  ModelCallAccount,
  readWithin,
  reportedUsage,
  withCallTotal,
  type ModelCallRecord,
  type ModelCallTerms,
} from "./model-call-account.js";
import { holdPausedTurn } from "./turn-pause.js";

/** What prices one physical call. */
export interface ModelCallPricing extends Pick<ModelCallRecord, "providerId" | "model" | "route"> {
  /** What the call asks for, known before it is sent. A finished call's usage carries what it got, and that wins. */
  readonly call?: ModelCallTerms;
}

/** The chat's active provider id, `--model` and route. */
export interface ModelCallContext {
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
}

/**
 * The identity a physical call is priced by. The lead (the leaf the chat's active provider id names) keeps the
 * chat's own provider id and `--model`; any other leaf (a delegate, verifier or fallback on another model) is
 * priced by its own id, wire model and route, never by the lead's. With `request`, the service tier it asks for is read
 * too.
 */
export function modelCallPricing(
  leaf: ModelProvider,
  context: ModelCallContext,
  request?: ModelRequest,
): ModelCallPricing {
  const serviceTier = request === undefined ? undefined : modelRequestServiceTier(leaf, request);
  const call =
    request === undefined ? {} : { call: serviceTier === undefined ? {} : { serviceTier } };
  if (leaf.id === context.providerId) {
    const route = leaf.route ?? context.route;
    return {
      providerId: context.providerId,
      model: context.model,
      ...(route !== undefined ? { route } : {}),
      ...call,
    };
  }
  return {
    providerId: leaf.id,
    model: leaf.requestModel ?? leaf.route?.modelId ?? leaf.id,
    ...(leaf.route !== undefined ? { route: leaf.route } : {}),
    ...call,
  };
}

export interface ModelCallMeterOptions {
  readonly getContext: () => ModelCallContext;
  /**
   * Asks for a call's place in the session's budgets, before `beforeCall`: at once, or a promise while there is no room.
   * It may throw to refuse the call. The function it gives is run once the finished call has been counted. `again`: the
   * gateway began an answer to this request, never ended it and probably charged for it.
   */
  readonly admitCall?: (
    request: ModelRequest,
    pricing: ModelCallPricing,
    again?: boolean,
  ) => (() => void) | Promise<() => void> | undefined;
  /** Runs before each physical call is sent; it may throw to refuse the call. */
  readonly beforeCall?: (pricing: ModelCallPricing) => void;
  /** Told each finished call. `call` is undefined when an answered call reported no usage. */
  readonly onCall?: (call: ModelCallRecord | undefined, pricing: ModelCallPricing) => void;
  /** Told a call no open {@link ModelCallAccount} counted: it was sent outside every one, or finished after its own settled. */
  readonly onUnowned?: (call: ModelCallRecord) => void;
  /** Told each metered leaf as it is made, before any call. The leaf belongs to the meter, so it may be adapted in place. */
  readonly onLeaf?: (leaf: ModelProvider) => void;
}

/** Gives a call's place in the budgets back. */
type Leave = (() => void) | undefined;

export interface ModelCallMeter {
  /** `provider` with every physical call it makes counted once, each leaf of a router or fallback on its own. */
  readonly wrapProvider: (provider: ModelProvider) => ModelProvider;
}

/**
 * Counts model calls at the one place every one of them passes: around each physical provider, inside retries,
 * fallbacks and every wrapper above. `/cost`, the session budgets and `--max-budget-usd` all read these records, so
 * the dollars shown and the dollars capped cannot differ, and usage that a run's output or error repeats is not a call.
 */
export function createModelCallMeter(options: ModelCallMeterOptions): ModelCallMeter {
  const metered = new WeakSet<ModelProvider>();
  /** The messages of the gateway's requests that went silent and may be sent once more by a retry above the meter. */
  const wentSilent = new WeakSet<object>();

  const admit = (leaf: ModelProvider, request: ModelRequest, again = false) =>
    options.admitCall?.(request, modelCallPricing(leaf, options.getContext(), request), again);

  /**
   * The call's place in the budgets, once no pause holds it: at once when nothing holds the call, which is then sent in
   * the step that asked for it. A place that came while the turn was paused is given back.
   */
  const admitUnpaused = (
    leaf: ModelProvider,
    request: ModelRequest,
    again = false,
  ): Leave | Promise<Leave> => {
    const next = () => admitUnpaused(leaf, request, again);
    const paused = holdPausedTurn(request.signal);
    if (paused !== undefined) return paused.then(next);
    const admission = admit(leaf, request, again);
    if (!(admission instanceof Promise)) return admission;
    return admission.then((leave) => {
      const held = holdPausedTurn(request.signal);
      if (held === undefined) return leave;
      leave();
      return held.then(next);
    });
  };

  const openCall = (leaf: ModelProvider, request: ModelRequest) => {
    const context = options.getContext();
    const pricing = modelCallPricing(leaf, context, request);
    const { call: asked, ...identity } = pricing;
    options.beforeCall?.(pricing);
    const account = ModelCallAccount.current();
    const billing = openGatewayCallBilling();
    let finished = false;
    return {
      run: billing.run,
      billed: () => billing.billed() > 0,
      finish(
        reported: ModelUsage | undefined,
        completed: boolean,
        response?: unknown,
        lost?: { readonly characters: number },
      ): void {
        if (finished) return;
        finished = true;
        // The Future AGI gateway charges for an answer that broke off: the prompt and what it had sent. The Anthropic
        // API has told the prompt's tokens by then, and not yet those of the answer.
        const broken =
          lost !== undefined && billing.billed() > 0 && isFutureAgiRoute(leaf)
            ? brokenAnswerUsage(request, lost.characters, reported)
            : undefined;
        // A gateway can bill a call whose tokens it does not report: its cost still counts.
        const usage = broken?.usage ?? reported ?? (billing.billed() > 0 ? {} : undefined);
        if (usage === undefined) {
          if (completed) options.onCall?.(undefined, pricing);
          return;
        }
        const own = withCallTotal({ ...usage });
        billing.attach(own);
        markCallUsage(own, { ...asked, ...servedTier(response), ...chargedTerms(response) });
        const call: ModelCallRecord = {
          usage: own,
          completed,
          ...(broken?.estimated === true ? { estimated: true } : {}),
          ...identity,
          ...(leaf.id !== context.providerId ? { otherProvider: true as const } : {}),
          ...servedModel(response),
          agentId: typeof request.agent?.id === "string" ? request.agent.id : "other",
        };
        options.onCall?.(call, pricing);
        if (account?.count(call) !== true) options.onUnowned?.(call);
      },
    };
  };

  const wrapLeaf = (leaf: ModelProvider): ModelProvider => {
    if (metered.has(leaf)) return leaf;
    const spendBinding = leaf[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
    const wrapped: ModelProvider = {
      id: leaf.id,
      get supports() {
        return leaf.supports;
      },
      get toolResultMedia() {
        return leaf.toolResultMedia;
      },
      // The meter is on every route of the chat, so the route must still say everything it says about itself.
      ...modelProviderDeclaration(leaf),
      ...(leaf.honorsMaxOutputTokens !== undefined
        ? { honorsMaxOutputTokens: leaf.honorsMaxOutputTokens }
        : {}),
      ...(leaf.hardBudget !== undefined ? { hardBudget: leaf.hardBudget } : {}),
      ...(leaf.billing !== undefined ? { billing: leaf.billing } : {}),
      ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
      ...(leaf.smokeContract !== undefined ? { smokeContract: leaf.smokeContract } : {}),
      ...(leaf.countTokens !== undefined ? { countTokens: leaf.countTokens.bind(leaf) } : {}),
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => wrapLeaf(map(leaf)),
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const admission = admitUnpaused(leaf, request);
        const leave = admission instanceof Promise ? await admission : admission;
        try {
          const call = openCall(leaf, request);
          try {
            const response = await call.run(() => leaf.generate(request));
            call.finish(tokensReported(response.usage), true, response);
            return response;
          } catch (error) {
            call.finish(tokensReported(errorUsage(error, request)), false);
            throw error;
          }
        } finally {
          leave?.();
        }
      },
    };

    if (leaf.stream !== undefined) {
      const innerStream = leaf.stream.bind(leaf);
      (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (
        request: ModelRequest,
      ): AsyncIterable<ModelStreamEvent> {
        let admission = admitUnpaused(leaf, request, wentSilent.delete(request.messages));
        let leave = admission instanceof Promise ? await admission : admission;
        try {
          let call = openCall(leaf, request);
          let reading = createStreamUsageReading();
          let characters = 0;
          let completed = false;
          try {
            const within = <T>(step: () => T): T => call.run(step);
            for await (const event of readWithin(within, () => innerStream(request))) {
              if (isSecondRequest(event, leaf)) {
                // The gateway's own retry sends the next request once this event was read. The first one is a call of
                // its own, and the budgets are asked for the second one.
                const charged = call.billed();
                call.finish(reading.usage(), false, undefined, { characters });
                leave?.();
                leave = undefined;
                admission = admitUnpaused(leaf, request, charged);
                leave = admission instanceof Promise ? await admission : admission;
                call = openCall(leaf, request);
                reading = createStreamUsageReading();
                characters = 0;
              }
              reading.accept(event);
              if (event.kind === "model.stream.raw") characters += partLength(event.raw);
              // Counted before the event is passed on, so a cap it reaches stops the next call.
              if (event.kind === "model.stream.completed") {
                call.finish(reading.usage(), true, event.response);
                leave?.();
              }
              yield event;
            }
            completed = true;
          } catch (error) {
            const reported = tokensReported(errorUsage(error, request)) ?? reading.usage();
            const lost = request.signal?.aborted === true ? undefined : { characters };
            if (
              lost &&
              call.billed() &&
              isFutureAgiRoute(leaf) &&
              modelStreamStalledEnvelopeOf(error) !== undefined
            )
              wentSilent.add(request.messages);
            call.finish(reported, false, undefined, lost);
            throw error;
          } finally {
            // The reader stopped early (an interrupt), or the stream ended with no completed event.
            call.finish(reading.usage(), completed);
          }
        } finally {
          leave?.();
        }
      };
    }

    options.onLeaf?.(wrapped);
    carryModelProviderDefaults(leaf, wrapped);
    const result = keepInternalCallsOnGenerate(leaf, wrapped);
    metered.add(result);
    return result;
  };

  return {
    wrapProvider(provider) {
      if (metered.has(provider)) return provider;
      const physicalMap = Object.hasOwn(provider, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP)
        ? provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]
        : undefined;
      if (typeof physicalMap !== "function") return wrapLeaf(provider);
      const mapped = physicalMap((leaf) => wrapLeaf(leaf));
      metered.add(mapped);
      return mapped;
    },
  };
}

/**
 * Reads the events of one call from above every retry, for a budget or a sum there: `silentUsage` gives what the
 * request that went silent probably used, at the event that says it is sent once more. The gateway charges for a
 * request it had begun to answer; for any other one there is no usage to give. `lostUsage` gives the same for a call that
 * failed after the gateway had begun to answer. A call that was stopped here is none.
 */
export function createSilenceReading(
  provider: ModelProvider,
  request: ModelRequest,
): {
  readonly run: <T>(step: () => T) => T;
  readonly silentUsage: (event: ModelStreamEvent) => ProbableUsage | undefined;
  readonly lostUsage: () => ProbableUsage | undefined;
} {
  // One tally for the whole call: a reading below this one keeps it as its parent.
  const billing = openGatewayCallBilling();
  let before = 0;
  let characters = 0;
  let reported = createStreamUsageReading();
  const used = (): ProbableUsage => {
    const { usage } = brokenAnswerUsage(request, characters, reported.usage());
    const { inputTokens = 0, totalTokens = 0 } = withCallTotal(usage);
    return { inputTokens, outputTokens: totalTokens - inputTokens };
  };
  return {
    run: (step) => billing.run(step),
    silentUsage(event) {
      if (event.kind === "model.stream.raw") characters += partLength(event.raw);
      if (!isSecondRequest(event, provider)) return void reported.accept(event);
      const usage = billing.billed() > before ? used() : undefined;
      before = billing.billed();
      characters = 0;
      reported = createStreamUsageReading();
      return usage;
    },
    lostUsage: () =>
      isFutureAgiRoute(provider) && billing.billed() > before && request.signal?.aborted !== true
        ? used()
        : undefined,
  };
}

/** Whether `event` says that `provider`, a route of the gateway, sends a silent request once more. */
function isSecondRequest(event: ModelStreamEvent, provider: ModelProvider): boolean {
  return (
    isFutureAgiRoute(provider) &&
    event.kind === "model.stream.retracted" &&
    event.metadata?.code === MODEL_STREAM_STALLED_ERROR_CODE
  );
}

/** The input part of `usage`. */
function inputOf(usage: ModelUsage | undefined): Partial<ModelUsage> {
  const { inputTokens, cacheReadInputTokens, cacheWriteInputTokens } = usage ?? {};
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
  };
}

interface ProbableUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * What an answer that broke off after `characters` used: what the vendor `reported` when that covers the part that came,
 * else an estimate, at about four characters a token.
 */
function brokenAnswerUsage(
  request: ModelRequest,
  characters: number,
  reported: ModelUsage | undefined,
): { readonly usage: ModelUsage; readonly estimated: boolean } {
  const outputTokens = Math.ceil(characters / 4);
  if (reported !== undefined && (reported.outputTokens ?? 0) >= outputTokens)
    return { usage: reported, estimated: false };
  const inputTokens = expectedInputTokens(request);
  return { usage: { inputTokens, outputTokens, ...inputOf(reported) }, estimated: true };
}

/** Errors a call threw without usage. Shared by every meter: usage found on one of them later is not a call's. */
const errorsWithoutUsage = new WeakSet<object>();

/**
 * The usage a provider reported with the error its call failed with. Core writes a failed run's total onto the error it
 * rethrows, and one error can end several calls: the reason a stop was given reaches every call in flight, and a
 * provider can throw a stored error again. Neither says what this call used, so neither gives any usage.
 */
function errorUsage(error: unknown, request: ModelRequest): ModelUsage | undefined {
  if (error === null || typeof error !== "object" || errorsWithoutUsage.has(error))
    return undefined;
  if (request.signal?.aborted === true && request.signal.reason === error) return undefined;
  const usage = reportedUsage(
    Object.hasOwn(error, "usage") ? (error as { usage?: unknown }).usage : undefined,
  );
  if (usage === undefined) errorsWithoutUsage.add(error);
  return usage;
}

function servedModel(response: unknown): { readonly servedModel?: string } {
  const model = field(field(response, "raw"), "model");
  return typeof model === "string" && model.length > 0 && model.length <= 200
    ? { servedModel: model }
    : {};
}

/** The service tier the vendor says served the call, whether or not the request named one. */
function servedTier(response: unknown): ModelCallTerms {
  const serviceTier = modelResponseServiceTier({ raw: field(response, "raw") });
  return serviceTier === undefined ? {} : { serviceTier };
}

/**
 * What OpenRouter charged for the call. On the person's own provider key (`is_byok`) that is its fee only, and the provider bills
 * the call beside it. For any other call `cost` is all of it, and the provider's part in `cost_details` is inside it. OpenRouter's
 * usage page (https://openrouter.ai/docs/guides/administration/usage-accounting, read 2026-12-23) also shows an answer with no
 * `is_byok` whose provider's part is 20 times `cost`, as OpenRouter's fee is 5%: with no `is_byok`, a provider's part of more than
 * twice `cost` is an own key too. Below that the two are one charge, which counts once.
 */
export function chargedTerms(response: unknown): ModelCallTerms {
  const usage = field(response, "usage");
  const cost = field(usage, "providerReportedCost");
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return {};
  const details = field(field(field(response, "raw"), "usage"), "cost_details");
  const upstream = field(details, "upstream_inference_cost");
  const upstreamUsd =
    typeof upstream === "number" && Number.isFinite(upstream) && upstream > 0
      ? upstream
      : undefined;
  const ownKey = field(usage, "providerReportedByok");
  if (ownKey !== true && (ownKey === false || upstreamUsd === undefined || upstreamUsd <= 2 * cost))
    return { chargedUsd: cost };
  return { chargedFeeUsd: cost, ...(upstreamUsd !== undefined ? { upstreamUsd } : {}) };
}

/** `value`'s usage when it counts tokens. A reading with a price or a total alone cannot be metered. */
function tokensReported(value: unknown): ModelUsage | undefined {
  const usage = reportedUsage(value);
  if (usage === undefined) return undefined;
  return usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.reasoningTokens === undefined
    ? undefined
    : usage;
}

/**
 * The latest usage a stream reported. Each reading replaces the one before it (providers send running counts, not
 * increments). A provider hands over the call's usage on its completed event; until then the vendor's own events say
 * what was billed so far (Anthropic's `message_start` counts the prompt), so a stream that is cut or stopped still
 * counts what it reported.
 */
function createStreamUsageReading(): {
  accept(event: ModelStreamEvent): void;
  usage(): ModelUsage | undefined;
} {
  let reported: ModelUsage | undefined;
  let wire: Record<string, unknown> | undefined;
  return {
    accept(event) {
      const own =
        tokensReported(field(event, "usage")) ??
        tokensReported(field(field(event, "response"), "usage"));
      if (own !== undefined) {
        reported = own;
        return;
      }
      const raw = field(event, "raw");
      for (const usage of [
        field(field(raw, "message"), "usage"),
        field(field(raw, "response"), "usage"),
        field(raw, "usage"),
        tokensReported(raw),
      ]) {
        if (usage !== null && typeof usage === "object") wire = { ...wire, ...usage };
      }
    },
    usage: () => reported ?? tokensReported(normalizeModelUsage(wire)),
  };
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
