/**
 * A society tree node's token budget (`Charter.budget.tokens`).
 *
 * `runSocietyTree` gives each node with a token budget one counter and wraps the model providers its
 * `runSociety` call uses (`workerProvider`, `decompositionProvider`, `emergenceProvider`) so every call is
 * counted against it. Once the node has spent its budget:
 *
 * - no further model call starts: the wrapped provider throws {@link SocietyTokenBudgetExceededError};
 * - no further subtask is dispatched: the node's work-block reason becomes `tokens:<limit>`, so its run
 *   stops with `terminatedBy: "tokens:<limit>"`;
 * - the node does not grow a helper to spend more.
 *
 * A call is counted by its reported `usage.totalTokens` (or input + output + reasoning). A call that reports
 * no usage is estimated at about four characters a token over its messages, tools and answer, unless the
 * provider declares `billing: "free"`.
 *
 * Each call asks before it starts, and a call that starts holds what it is expected to use: its messages and tools, and
 * the mean output of the calls that finished (1,024 tokens before the first). While the budget has no room for the next
 * call beside those, that call waits (spend-queue.ts); it is refused only once the budget is spent. The calls running
 * when the budget is spent finish, so a node overshoots by no more than what they still use.
 */
import { estimateRequestTokens } from "./spend-budget.js";
import { createOutputEstimate, createSpendQueue, createSpendScale, expectedInputTokens, type OutputEstimate, type SpendLimit, type SpendQueue, type SpendScale } from "./spend-queue.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { bindManagedMemberModelScope, managedMemberModelScopeOf } from "./managed-member-model-scope.js";
import {
  OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  OMEGA_MODEL_PROVIDER_SPEND_BINDING,
  type ContentPart,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "./types.js";

/** Thrown by a budgeted provider when its node has already spent its token budget. */
export class SocietyTokenBudgetExceededError extends Error {
  readonly limit: number;
  readonly used: number;

  constructor(limit: number, used: number) {
    super(`Society node token budget spent: ${used} of ${limit} tokens used; no further model call starts.`);
    this.name = "SocietyTokenBudgetExceededError";
    this.limit = limit;
    this.used = used;
  }
}

/** One node's token counter. */
export interface SocietyTokenBudget {
  readonly limit: number;
  /** Tokens counted so far. */
  used(): number;
  /** `tokens:<limit>` once the budget is spent, else `undefined`. */
  blockReason(): string | undefined;
  /**
   * Count a finished call, and what it answered with: the calls after it are expected to answer with as much. `expected`
   * gives what was expected for its input and that answer; later calls hold more or less by how far it was off.
   */
  record(tokens: number, outputTokens?: number, expected?: () => number): void;
  /**
   * Asks for a call's place in the budget: at once, or a promise while the budget has no room. Gives the function that
   * ends its hold, to be called once the call is counted; `undefined` when nothing limits the call.
   */
  start?(call: SocietyBudgetedCall): (() => void) | Promise<() => void> | undefined;
}

/** One model call that asks for its place in a token budget. */
export interface SocietyBudgetedCall {
  /** What the call is expected to use, given the output expected of it. */
  readonly tokens: (outputTokens: number) => number;
  /** A new team's planning waits behind the calls of the teams that have begun. */
  readonly startsTeam: boolean;
  /** The most output the call may give. */
  readonly maxOutputTokens?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** `SocietyTokenBudget.start` over the limits `limitsOf` gives, for calls that share `calls`. */
export function societyBudgetStart(
  calls: SocietyBudgetedCalls,
  limits: readonly SpendLimit[],
  refusal: () => unknown,
): NonNullable<SocietyTokenBudget["start"]> {
  return (call) => {
    if (limits.length === 0) return undefined;
    const amount = calls.scale.scaled(call.tokens(calls.output.expected(call.maxOutputTokens)));
    return calls.queue.start({
      holds: limits.map((of) => ({ of, amount })),
      refusal,
      plans: call.startsTeam,
      signal: call.signal,
    });
  };
}
/** The calls of one run: those waiting for room, and the output seen so far. */
export interface SocietyBudgetedCalls {
  readonly queue: SpendQueue;
  readonly output: OutputEstimate;
  readonly scale: SpendScale;
}
export function createSocietyBudgetedCalls(): SocietyBudgetedCalls {
  return { queue: createSpendQueue(), output: createOutputEstimate(), scale: createSpendScale() };
}

export function createSocietyTokenBudget(limit: number): SocietyTokenBudget {
  let used = 0;
  const calls = createSocietyBudgetedCalls();
  return {
    limit,
    used: () => used,
    blockReason: () => (used >= limit ? `tokens:${limit}` : undefined),
    start: societyBudgetStart(calls, [{ limit, spent: () => used }], () =>
      used >= limit ? new SocietyTokenBudgetExceededError(limit, used) : undefined,
    ),
    record: (tokens, outputTokens, expected) => {
      calls.output.finished(outputTokens);
      if (expected !== undefined) calls.scale.finished(expected(), tokens);
      if (Number.isFinite(tokens) && tokens > 0) used += tokens;
    },
  };
}

function textOf(content: string | ContentPart[] | undefined): string {
  if (content === undefined) return "";
  return typeof content === "string" ? content : JSON.stringify(content);
}

/** Tokens a finished call cost: reported usage, else an estimate for a provider that bills. */
function callTokens(provider: ModelProvider, request: ModelRequest, response: ModelResponse | undefined): number {
  const usage = response?.usage;
  if (usage !== undefined) {
    if (usage.totalTokens !== undefined) return usage.totalTokens;
    const parts = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
    if (parts > 0) return parts;
  }
  if (provider.billing === "free") return 0;
  const input = estimateRequestTokens(request.messages ?? [], 0, request.tools ?? []).inputTokens;
  return input + Math.ceil(textOf(response?.content).length / 4);
}

/**
 * Wrap a provider so its calls are counted against `budget` and refused once it is spent. The provider's
 * declaration, billing and spend-ledger binding are kept; a composite provider's physical providers are
 * mapped through, so a spend ledger applied later still sits around each physical attempt.
 */
export function tokenBudgetedModelProvider(provider: ModelProvider, budget: SocietyTokenBudget): ModelProvider { return linkedLayer(provider, budget); }
function budgetLayer(provider: ModelProvider, budget: SocietyTokenBudget): ModelProvider {
  const physicalMap = provider[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP], spendBinding = provider[OMEGA_MODEL_PROVIDER_SPEND_BINDING];
  let reportsTokens = provider.billing !== "free";
  const openCall = (request: ModelRequest): ReturnType<NonNullable<SocietyTokenBudget["start"]>> => {
    if (budget.blockReason() !== undefined) throw new SocietyTokenBudgetExceededError(budget.limit, budget.used());
    return budget.start?.({
      // A free model that reports no usage counts nothing, so its calls hold nothing either.
      tokens: (output) => reportsTokens ? expectedInputTokens(request) + output : 0,
      startsTeam: isSocietyPlanningCall(request),
      maxOutputTokens: request.maxOutputTokens,
      signal: request.signal,
    });
  };
  const count = (request: ModelRequest, response: ModelResponse): void => {
    const used = callTokens(provider, request, response);
    if (used > 0) reportsTokens = true;
    const output = response.usage?.outputTokens ?? Math.ceil(textOf(response.content).length / 4);
    budget.record(used, output, () => (reportsTokens ? expectedInputTokens(request) + output : 0));
  };
  const wrapped = keepInternalCallsOnGenerate(provider, {
    id: provider.id,
    get supports() { return provider.supports; },
    get toolResultMedia() { return provider.toolResultMedia; },
    ...(provider.honorsMaxOutputTokens !== undefined ? { honorsMaxOutputTokens: provider.honorsMaxOutputTokens } : {}),
    ...(provider.hardBudget !== undefined ? { hardBudget: provider.hardBudget } : {}),
    ...modelProviderDeclaration(provider),
    ...(provider.billing !== undefined ? { billing: provider.billing } : {}),
    ...(physicalMap !== undefined
      ? { [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: Parameters<typeof physicalMap>[0]) => tokenBudgetedModelProvider(physicalMap(map), budget) }
      : {}),
    ...(spendBinding !== undefined ? { [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: spendBinding } : {}),
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const opening = openCall(request);
      const end = opening instanceof Promise ? await opening : opening;
      try {
        const response = await provider.generate(request);
        count(request, response);
        return response;
      } finally {
        end?.();
      }
    },
    ...(provider.stream !== undefined
      ? {
          async *stream(request: ModelRequest) {
            const opening = openCall(request);
            const end = opening instanceof Promise ? await opening : opening;
            let completed: ModelResponse | undefined;
            let streamed = "";
            try {
              for await (const event of provider.stream!(request)) {
                if (event.kind === "model.stream.completed" && event.response !== undefined) completed = event.response;
                else if (event.kind === "model.stream.delta") streamed += textOf(event.content);
                yield event;
              }
            } finally {
              count(request, completed ?? { content: streamed });
              end?.();
            }
          },
        }
      : {}),
  });
  const memberScope = managedMemberModelScopeOf(provider);
  if (memberScope !== undefined) {
    bindManagedMemberModelScope(wrapped, {
      ...memberScope,
      // Under inherit the member route is the provider itself, so the wrapper is its own member route.
      provider: memberScope.provider === provider ? wrapped : tokenBudgetedModelProvider(memberScope.provider, budget),
    });
  }
  return wrapped;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { keepInternalCallsOnGenerate } from "./provider-generate-layer.js";

// Remote-effects detection reaches the budgeted provider through a detection-only link: over a leaf, the layer exposes
// no physical map.
function linkedLayer(provider: ModelProvider, budget: SocietyTokenBudget): ModelProvider {
  return linkWrappedProviderForDetection(budgetLayer(provider, budget), provider);
}
import { linkWrappedProviderForDetection } from "./provider-detection-link.js";

/** The agents a society's planning calls are made as: proposing roles, bidding for them, and planning the work. */
const PLANNING_AGENT_IDS: ReadonlySet<string> = new Set(["society-role-proposer", "society-emergence-orchestrator"]);
/** Whether a model call is one of a society's planning calls, made before its members work. */
export function isSocietyPlanningCall(request: Pick<ModelRequest, "agent">): boolean {
  return request.agent?.id === SOCIETY_GOAL_PLANNER_AGENT_ID || PLANNING_AGENT_IDS.has(request.agent?.id);
}
import { SOCIETY_GOAL_PLANNER_AGENT_ID } from "./society-goal-planner.js";
