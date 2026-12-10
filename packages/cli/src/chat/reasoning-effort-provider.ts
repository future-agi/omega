import {
  keepInternalCallsOnGenerate,
  memorySelectionProviderDeclaration,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  projectModelRequestForProviderToolResultMedia,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent
} from "@omega/core";
import {
  canonicalChatEffortMode,
  type ChatNativeReasoningEffort
} from "./operator-effort.js";

export interface ChatReasoningEffortProviderOptions {
  readonly getEffort: () => string;
  readonly getModel: () => string;
  readonly getProviderId?: () => string;
  /** Strict release routes own the effective effort and may not honor a caller-provided override. */
  readonly overrideExplicitRequestEffort?: boolean;
  /**
   * Declare the inner route's limits on the wrapper, so the runtime sizes each turn against the
   * route window. Chat sets it only while automatic folds are on; omitted, the wrapper declares no
   * limits and context fitting matches a chat started with folds off.
   */
  readonly forwardLimits?: boolean;
}

export function createChatReasoningEffortProvider(
  inner: ModelProvider,
  options: ChatReasoningEffortProviderOptions
): ModelProvider {
  const withEffort = (request: ModelRequest): ModelRequest => {
    if (request.reasoningEffort !== undefined && options.overrideExplicitRequestEffort !== true) {
      return request;
    }
    const effort = resolveChatNativeReasoningEffort({
      effort: options.getEffort(),
      model: options.getModel(),
      providerId: options.getProviderId?.() ?? inner.id
    });
    return effort === undefined ? request : { ...request, reasoningEffort: effort };
  };
  const spendBinding = inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  const wrapped: ModelProvider = {
    id: inner.id,
    ...(options.forwardLimits === true && inner.limits !== undefined ? { limits: inner.limits } : {}),
    get supports() { return inner.supports; },
    get toolResultMedia() { return inner.toolResultMedia; },
    ...(options.overrideExplicitRequestEffort !== true && inner.capabilities !== undefined ? { capabilities: inner.capabilities } : {}),
    ...(inner.requestModel !== undefined ? { requestModel: inner.requestModel } : {}),
    ...(inner.billingSource !== undefined ? { billingSource: inner.billingSource } : {}),
    ...(inner.cacheWriteTtl !== undefined ? { cacheWriteTtl: inner.cacheWriteTtl } : {}),
    ...(inner.keepsTurnHints !== undefined ? { keepsTurnHints: inner.keepsTurnHints } : {}),
    ...(inner.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: inner.honorsMaxOutputTokens } : {}),
    ...(inner.hardBudget !== undefined ? { hardBudget: inner.hardBudget } : {}),
    ...(inner.billing !== undefined ? { billing: inner.billing } : {}),
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    // Keep the pricing identity; forward only the selector's effort evidence. A strict wrapper
    // can replace explicit effort, so its selector must retain generic output headroom.
    ...memorySelectionProviderDeclaration(inner, options.overrideExplicitRequestEffort !== true),
    generate: (request) => inner.generate(
      projectModelRequestForProviderToolResultMedia(inner, withEffort(request))
    )
  };
  if (inner.stream !== undefined) {
    const stream = inner.stream.bind(inner);
    (wrapped as { stream?: ModelProvider["stream"] }).stream = async function* (request): AsyncIterable<ModelStreamEvent> {
      yield* stream(projectModelRequestForProviderToolResultMedia(inner, withEffort(request)));
    };
  }
  return keepInternalCallsOnGenerate(inner, wrapped);
}

export function resolveChatNativeReasoningEffort(input: {
  readonly effort: string;
  readonly model: string;
  readonly providerId?: string;
}): ChatNativeReasoningEffort | undefined {
  const family = classifyReasoningEffortFamily(input.model, input.providerId);
  if (family === "unsupported") {
    return undefined;
  }
  const effort = canonicalChatEffortMode(input.effort);
  return family === "standard" && effort === "xhigh" ? "high" : effort;
}

/**
 * The gpt-6 family takes a native `reasoning.effort` (the Codex catalog lists low…max for every gpt-6
 * row; live gpt-6 requests with `effort: "low"` returned 200 on 2026-09-24), but the
 * operator-effort wrapper above does not fill one for it yet: adding the family there would change the
 * body of every main-model call and every strict release route on gpt-6, which is a separate decision.
 */
const EXPLICIT_EFFORT_ONLY_FAMILY = /\bgpt-6(?:[.-][a-z0-9]+)*\b/;

/**
 * The native effort an internal caller may request EXPLICITLY for its own call (the chat skeptic),
 * or `undefined` when the route takes none — in which case the request must carry no effort at all,
 * because the wrapper passes an explicit effort through untouched and a route without one rejects it.
 * Everything the operator-effort wrapper serves, plus {@link EXPLICIT_EFFORT_ONLY_FAMILY}.
 */
export function resolveChatRequestedReasoningEffort(input: {
  readonly effort: string;
  readonly model: string;
  readonly providerId?: string;
}): ChatNativeReasoningEffort | undefined {
  const served = resolveChatNativeReasoningEffort(input);
  if (served !== undefined) return served;
  const label = `${input.providerId ?? ""} ${input.model}`.toLowerCase();
  return EXPLICIT_EFFORT_ONLY_FAMILY.test(label) && !/\becho\b/.test(label)
    ? canonicalChatEffortMode(input.effort)
    : undefined;
}

type ReasoningEffortFamily = "full" | "standard" | "unsupported";

function classifyReasoningEffortFamily(model: string, providerId: string | undefined): ReasoningEffortFamily {
  const label = `${providerId ?? ""} ${model}`.toLowerCase();
  if (/\becho\b|\bomega-default\b/.test(label)) {
    return "unsupported";
  }
  if (/\bclaude\b/.test(label)) {
    return claudeSupportsAdaptiveThinking(label) ? "full" : "unsupported";
  }
  if (/\bgpt-5(?:[.\-]\d+)?\b|\bgpt-oss\b/.test(label)) {
    return "full";
  }
  if (/(^|[\s/:_-])o[134](?:[\s/:_-]|$)|(^|[\s/:_-])o\d+(?:[\s/:_-]|$)/.test(label)) {
    return "standard";
  }
  if (/\bgemini-(?:2\.5|3(?:\.\d+)?)(?:[\s/:_-]|$)/.test(label)) {
    return "standard";
  }
  return "unsupported";
}

/**
 * Adaptive thinking (`thinking: {type: "adaptive"}` plus an effort) is accepted from Claude 4.6 on.
 * Older families (3.x, 4, 4.1, 4.5) answer 400 "adaptive thinking is not supported", so no effort is
 * sent to them. A name with no version in it (a test double, a gateway alias) keeps the old behaviour.
 */
function claudeSupportsAdaptiveThinking(label: string): boolean {
  const named = /claude-(?:opus|sonnet|haiku)-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?/.exec(label);
  const legacy = /claude-(\d{1,2})(?:[-.](\d{1,2})(?!\d))?-(?:opus|sonnet|haiku)/.exec(label);
  const match = named ?? legacy;
  if (match === null) return true;
  const major = Number(match[1]);
  const minor = match[2] === undefined ? 0 : Number(match[2]);
  return major > 4 || (major === 4 && minor >= 6);
}
