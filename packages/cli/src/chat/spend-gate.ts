/**
 * Where a chat's budgets let its model calls in, one physical call at a time.
 *
 * A call that starts holds what it is expected to cost (its messages and tools, and the mean output of the calls that
 * finished, 1,024 tokens before the first) until what it really cost is counted. While a budget has no room for the next
 * call beside those, that call waits; it is refused only once the budget is reached. So a chat pays at most its budget
 * and what the calls already running still cost, and no work is dropped while money is left (core's `createSpendQueue`).
 *
 * - `--token-budget` and `--cost-budget-usd` stop the societies that run on the session's spend (a society route, a
 *   task-tree team, a `delegate_to_society` call), not the lead: only their calls wait for them or are refused by them.
 *   The lead's calls and the other side calls hold their cost, so those societies see it.
 * - `--max-budget-usd` is a hard cap: every call waits for it and is refused by it.
 * - Calls a society's members make go before a new team's planning, so the money ends in finished parts.
 * - A society's call that asks again for an answer the gateway began and never ended goes only when what is left covers
 *   it: the person may already have paid for the first one.
 * - A call with no list price holds what its provider's finished calls cost on average, as far as that is known (a
 *   gateway says what a call cost once it is done), else no dollars. Each budget keeps its own rule for such a call.
 */
import {
  createOutputEstimate,
  createSpendQueue,
  createSpendScale,
  expectedInputTokens,
  isSocietyPlanningCall,
  type ModelRequest,
  type SpendHold,
  type SpendLimit,
} from "@omega/core";
import { sentinelBudgetExceeded } from "../chat-sentinel.js";
import { stoppedBySessionBudget } from "../society/society-model-retry.js";
import { SocietySpendBudgetError } from "../society/society-usage-ledger.js";
import type { ChatHardBudgetController } from "./hard-budget.js";
import type { ModelCallRecord } from "./model-call-account.js";
import type { ModelCallMeterOptions, ModelCallPricing } from "./model-call-meter.js";
import { usageTokenCount } from "./stream-records.js";
import {
  priceChatTurn,
  SESSION_COST_BUDGET_REASON,
  SESSION_TOKEN_BUDGET_REASON,
  type TurnUsageTokens,
} from "./turn-cost.js";

export interface ChatSpendTotals {
  readonly totalTokens: number;
  readonly totalCostUsd: number;
}

export interface ChatSpendGate {
  /** The meter's own hooks: a call asks before it is sent, and is counted when it finishes. */
  readonly admitCall: NonNullable<ModelCallMeterOptions["admitCall"]>;
  readonly recordCall: (call: ModelCallRecord | undefined, pricing: ModelCallPricing) => void;
  /** What the session has spent: what its sentinel counted, and every call that finished since. */
  readonly spent: () => ChatSpendTotals;
}

/** The gate of a chat with at least one budget; undefined without one, and then no call is held or asked about. */
export function createChatSpendGate(input: {
  readonly tokenBudget?: number | undefined;
  readonly costBudgetUsd?: number | undefined;
  readonly hardBudget?: ChatHardBudgetController | undefined;
  /** The sentinel's own totals. They grow when a turn settles, by calls this gate has counted already. */
  readonly billed: () => ChatSpendTotals;
}): ChatSpendGate | undefined {
  const { tokenBudget, costBudgetUsd, hardBudget } = input;
  const limited = (budget: number | undefined): budget is number =>
    budget !== undefined && Number.isFinite(budget) && budget > 0;
  if (!limited(tokenBudget) && !limited(costBudgetUsd) && hardBudget === undefined)
    return undefined;

  let billed = input.billed();
  let sinceTokens = 0;
  let sinceUsd = 0;
  /** What the calls that finished cost beyond the sentinel's reading; a reset of the session's totals clears it. */
  const settle = (): void => {
    const now = input.billed();
    const tokens = now.totalTokens - billed.totalTokens;
    const usd = now.totalCostUsd - billed.totalCostUsd;
    billed = { totalTokens: now.totalTokens, totalCostUsd: now.totalCostUsd };
    sinceTokens = tokens < 0 ? 0 : Math.max(0, sinceTokens - tokens);
    sinceUsd = usd < 0 ? 0 : Math.max(0, sinceUsd - usd);
  };
  const spent = (): ChatSpendTotals => {
    settle();
    return {
      totalTokens: billed.totalTokens + sinceTokens,
      totalCostUsd: billed.totalCostUsd + sinceUsd,
    };
  };
  /** The dollars of each provider's finished calls that had a price. */
  const priced = new Map<string, { calls: number; usd: number }>();
  const expectedUsd = (usage: TurnUsageTokens, pricing: ModelCallPricing): number => {
    const known = priced.get(pricing.providerId);
    return (
      priceChatTurn({ ...pricing, usage })?.usd ??
      (known === undefined ? 0 : known.usd / known.calls)
    );
  };

  const queue = createSpendQueue();
  const output = createOutputEstimate();
  const tokenScale = createSpendScale();
  const costScale = createSpendScale();
  /** What the call that is ending cost: the meter counts it right before it ends the call's hold. */
  let counted: { outputTokens: number; tokens: number; usd: number | undefined } | undefined;
  const tokenLimit: SpendLimit | undefined = limited(tokenBudget)
    ? { limit: tokenBudget, spent: () => spent().totalTokens }
    : undefined;
  const costLimit: SpendLimit | undefined = limited(costBudgetUsd)
    ? { limit: costBudgetUsd, spent: () => spent().totalCostUsd }
    : undefined;
  const hardLimit: SpendLimit | undefined =
    hardBudget === undefined
      ? undefined
      : { limit: hardBudget.budgetUsd, spent: () => hardBudget.spentUsd() };
  const societyRefusal = (): Error | undefined => {
    const totals = spent();
    if (sentinelBudgetExceeded(totals, { tokenBudget }))
      return new SocietySpendBudgetError(SESSION_TOKEN_BUDGET_REASON);
    if (sentinelBudgetExceeded(totals, { costBudgetUsd }))
      return new SocietySpendBudgetError(SESSION_COST_BUDGET_REASON);
    return undefined;
  };

  return {
    admitCall(request: ModelRequest, pricing, again) {
      const usage = {
        inputTokens: expectedInputTokens(request),
        outputTokens: output.expected(request.maxOutputTokens),
      };
      const usd =
        costLimit === undefined && hardLimit === undefined ? 0 : expectedUsd(usage, pricing);
      const society = stoppedBySessionBudget();
      const session = (of: SpendLimit | undefined, amount: number): SpendHold[] =>
        of === undefined ? [] : [{ of, amount, ...(society ? {} : { waits: false as const }) }];
      const expected = {
        tokens: tokenScale.scaled(usage.inputTokens + usage.outputTokens),
        usd: costScale.scaled(usd),
      };
      if (again && society) {
        const covers = (of: SpendLimit | undefined, amount: number): boolean =>
          of === undefined || of.spent() + queue.held(of) + amount <= of.limit;
        if (!covers(tokenLimit, expected.tokens))
          throw new SocietySpendBudgetError(SESSION_TOKEN_BUDGET_REASON);
        if (!covers(costLimit, expected.usd))
          throw new SocietySpendBudgetError(SESSION_COST_BUDGET_REASON);
      }
      const place = queue.start({
        holds: [
          ...session(tokenLimit, expected.tokens),
          ...session(costLimit, expected.usd),
          ...(hardLimit === undefined ? [] : [{ of: hardLimit, amount: expected.usd }]),
        ],
        refusal: () => hardBudget?.exceededError() ?? (society ? societyRefusal() : undefined),
        plans: isSocietyPlanningCall(request),
        signal: request.signal,
      });
      const ending = (end: () => void) => () => {
        if (counted !== undefined) {
          const { outputTokens, tokens, usd: cost } = counted;
          const given = { inputTokens: usage.inputTokens, outputTokens };
          tokenScale.finished(given.inputTokens + given.outputTokens, tokens);
          const price = priceChatTurn({ ...pricing, usage: given })?.usd;
          if (price !== undefined && cost !== undefined) costScale.finished(price, cost);
        }
        counted = undefined;
        end();
      };
      return place instanceof Promise ? place.then(ending) : ending(place);
    },
    recordCall(call, pricing) {
      counted = undefined;
      if (call === undefined) return;
      if (call.estimated !== true) output.finished(call.usage.outputTokens);
      settle();
      const tokens = usageTokenCount(call.usage) ?? 0;
      sinceTokens += tokens;
      const price = priceChatTurn({ ...pricing, usage: call.usage })?.usd;
      // An answer that broke off comes without a cost: it is charged what this provider's finished calls cost on average.
      // Before the first of them has finished nothing is known, and it is charged no dollars.
      const usd = price ?? (call.estimated ? expectedUsd(call.usage, pricing) : undefined);
      if (usd !== undefined) sinceUsd += usd;
      // An estimate says nothing about what a call really costs.
      if (call.estimated) return;
      counted = { outputTokens: call.usage.outputTokens ?? 0, tokens, usd };
      if (usd === undefined) return;
      const known = priced.get(pricing.providerId) ?? { calls: 0, usd: 0 };
      priced.set(pricing.providerId, { calls: known.calls + 1, usd: known.usd + usd });
    },
    spent,
  };
}
