import type { ModelProvider } from "@omega/core";
import type { ModelCallRecord } from "./model-call-account.js";
import {
  createModelCallMeter,
  type ModelCallContext,
  type ModelCallPricing,
} from "./model-call-meter.js";
import {
  ownModelFileBroken,
  ownModelPriceCommand,
  ownPriceTargets,
  type OwnPriceTarget,
} from "./own-model-price.js";
import {
  CHAT_NO_LIST_PRICE,
  chatListPricedModels,
  priceChatTurn,
  type TurnUsageTokens,
} from "./turn-cost.js";

/** Dedicated non-zero exit code when `--max-budget-usd` stops a chat session (matches society run budget exit). */
export const CHAT_HARD_BUDGET_EXIT_CODE = 3;

export function formatBudgetUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount >= 0.01) return `$${amount.toFixed(2)}`;
  return `$${Number(amount.toPrecision(2))}`;
}

/** Why the cap refused a call: it is used up, the chosen route has no price, or a call came back without a known cost. */
export type HardBudgetStop = "used-up" | "route-unpriced" | "cost-unknown";

export class ChatHardBudgetExceededError extends Error {
  readonly code = "OMEGA_CHAT_BUDGET_EXCEEDED";
  readonly budgetUsd: number;
  readonly spentUsd: number;
  readonly replaySafe = false;
  readonly retry = "no-retry" as const;

  constructor(
    budgetUsd: number,
    spentUsd: number,
    message?: string,
    readonly stop: HardBudgetStop = "used-up",
  ) {
    super(
      message ??
        `Hard spend cap reached (${formatBudgetUsd(spentUsd)} of ${formatBudgetUsd(budgetUsd)} used via --max-budget-usd); stopped without further billable model calls.`,
    );
    this.name = "ChatHardBudgetExceededError";
    this.budgetUsd = budgetUsd;
    this.spentUsd = spentUsd;
  }
}

export function findChatHardBudgetExceededError(
  error: unknown,
): ChatHardBudgetExceededError | undefined {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  while (cursor !== undefined && cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof ChatHardBudgetExceededError) return cursor;
    if (
      typeof cursor === "object" &&
      Object.hasOwn(cursor, "code") &&
      (cursor as { readonly code?: unknown }).code === "OMEGA_CHAT_BUDGET_EXCEEDED"
    ) {
      const budget =
        Object.hasOwn(cursor, "budgetUsd") &&
        typeof (cursor as { budgetUsd?: unknown }).budgetUsd === "number"
          ? (cursor as { budgetUsd: number }).budgetUsd
          : 0;
      const spent =
        Object.hasOwn(cursor, "spentUsd") &&
        typeof (cursor as { spentUsd?: unknown }).spentUsd === "number"
          ? (cursor as { spentUsd: number }).spentUsd
          : budget;
      return new ChatHardBudgetExceededError(budget, spent);
    }
    cursor =
      typeof cursor === "object" && Object.hasOwn(cursor, "cause")
        ? (cursor as { readonly cause?: unknown }).cause
        : undefined;
  }
  return undefined;
}

export function parseMaxBudgetUsdFlag(args: readonly string[]): {
  readonly present: boolean;
  readonly budgetUsd?: number;
  readonly error?: string;
} {
  let raw: string | undefined;
  let present = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--max-budget-usd") {
      present = true;
      raw = args[i + 1];
      if (raw !== undefined && !raw.startsWith("--")) i += 1;
      else raw = undefined;
    } else if (token.startsWith("--max-budget-usd=")) {
      present = true;
      raw = token.slice("--max-budget-usd=".length);
    }
  }
  if (!present) return { present: false };
  if (raw === undefined || raw.trim().length === 0) {
    return {
      present: true,
      error: "omega chat did not start: --max-budget-usd requires a positive number in USD.",
    };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      present: true,
      error: `omega chat did not start: --max-budget-usd must be a positive number in USD (received ${JSON.stringify(raw)}).`,
    };
  }
  return { present: true, budgetUsd: parsed };
}

export function checkHardBudgetRoutePricing(input: {
  readonly budgetUsd: number;
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const probe = priceChatTurn({
    providerId: input.providerId,
    model: input.model,
    ...(input.route !== undefined ? { route: input.route } : {}),
    usage: { inputTokens: 1, outputTokens: 0 },
  });
  if (probe !== undefined && probe.usd !== undefined && Number.isFinite(probe.usd)) {
    return { ok: true };
  }
  const reason = probe?.unpricedReason ?? CHAT_NO_LIST_PRICE;
  return {
    ok: false,
    reason,
    message:
      `omega chat did not start: --max-budget-usd ${input.budgetUsd} cannot enforce a hard USD cap on ` +
      `${input.model} (${unnamed(reason, input.model)}). Use a priced model route, or drop --max-budget-usd and use --token-budget.` +
      waysToAPrice(ownPriceTargets(input.providerId, input.route)[0], reason),
  };
}
/** For a call refused for want of a price: the provider's models that have one, and the command that sets the person's own. */
function waysToAPrice(target: OwnPriceTarget | undefined, reason: string): string {
  if (target === undefined || !reason.startsWith(CHAT_NO_LIST_PRICE)) return "";
  const priced = chatListPricedModels(target.vendor);
  const shown = priced.slice(0, 5).join(", ") + (priced.length > 5 ? ` and ${priced.length - 5} more` : "");
  return (
    `\n  ${target.vendor} models with a list price: ${priced.length === 0 ? "none" : shown}` +
    (ownModelFileBroken()
      ? "\n  Correct your own models.json first: `omega models validate` names the error. Then set your own price:"
      : "\n  Your own price:") +
    ` ${ownModelPriceCommand(target.vendor, target.model)}`
  );
}

export interface ChatHardBudgetController {
  readonly budgetUsd: number;
  readonly spentUsd: () => number;
  readonly callCount: () => number;
  readonly isExceeded: () => boolean;
  readonly exceededError: () => ChatHardBudgetExceededError | undefined;
  readonly assertCanSpend: () => void;
  readonly recordUsage: (
    usage: TurnUsageTokens | undefined,
    routeOverride?: ModelProvider["route"],
  ) => void;
  /** Refuses a call, before any spend, once the cap is reached or on a route the cap cannot price. */
  readonly beforeCall: (pricing: ModelCallPricing) => void;
  /** Adds one finished call to the total. An answered call the cap cannot price stops further calls. */
  readonly recordCall: (call: ModelCallRecord | undefined, pricing: ModelCallPricing) => void;
  /** `inner` metered for this cap alone. A chat meters its calls once and hands them to `beforeCall` and `recordCall`. */
  readonly wrapProvider: (inner: ModelProvider) => ModelProvider;
}

export function createChatHardBudgetController(input: {
  readonly budgetUsd: number;
  readonly getContext: () => ModelCallContext;
  /** What the chat had spent before `/restart`: the cap is one for the whole chat. */
  readonly spentUsd?: number | undefined;
}): ChatHardBudgetController {
  let totalSpentUsd = input.spentUsd ?? 0;
  let calls = 0;
  let stop: { readonly spentUsd: number; readonly message?: string } | undefined;

  const latch = (message?: string): void => {
    stop ??= { spentUsd: totalSpentUsd, ...(message !== undefined ? { message } : {}) };
  };
  // A new error for every refusal: a run writes its own usage onto the error it fails with, and a stored error would
  // carry the first run's total into every later one.
  const stopError = (): ChatHardBudgetExceededError | undefined => {
    if (stop === undefined && totalSpentUsd >= input.budgetUsd) latch();
    return stop === undefined
      ? undefined
      : new ChatHardBudgetExceededError(
          input.budgetUsd,
          stop.spentUsd,
          stop.message,
          stop.message === undefined ? "used-up" : "cost-unknown",
        );
  };

  const assertCanSpend = (): void => {
    const error = stopError();
    if (error !== undefined) throw error;
  };

  /** Refuses, before any spend, a call on a route the cap cannot price (a `/model` switch or a delegate on an unpriced route). */
  const assertPriced = (pricing: ModelCallPricing): void => {
    const check = checkHardBudgetRoutePricing({ budgetUsd: input.budgetUsd, ...pricing });
    if (!check.ok) {
      throw new ChatHardBudgetExceededError(
        input.budgetUsd,
        totalSpentUsd,
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${unnamed(check.reason, pricing.model)}); ` +
          "refused it without a billable model call. Use a priced model route, or drop --max-budget-usd and use --token-budget.",
        "route-unpriced",
      );
    }
  };

  const addSpend = (usd: number): void => {
    if (!(usd > 0)) return;
    totalSpentUsd += usd;
    if (totalSpentUsd >= input.budgetUsd) latch();
  };

  const beforeCall = (pricing: ModelCallPricing): void => {
    assertCanSpend();
    assertPriced(pricing);
    calls += 1;
  };

  const recordCall = (call: ModelCallRecord | undefined, pricing: ModelCallPricing): void => {
    if (call === undefined) {
      latch(
        `Hard spend cap (--max-budget-usd) cannot meter a call on ${pricing.model}: the provider reported no token usage; ` +
          "stopped without further billable model calls.",
      );
      return;
    }
    const priced = priceChatTurn({ ...pricing, usage: call.usage });
    if (priced?.usd === undefined || !Number.isFinite(priced.usd)) {
      latch(
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${unnamed(priced?.unpricedReason ?? CHAT_NO_LIST_PRICE, pricing.model)}); ` +
          "stopped without further billable model calls.",
      );
      return;
    }
    addSpend(priced.usd);
  };

  const recordUsage = (
    usage: TurnUsageTokens | undefined,
    routeOverride?: ModelProvider["route"],
  ): void => {
    if (usage === undefined) return;
    const ctx = input.getContext();
    const route = routeOverride ?? ctx.route;
    const priced = priceChatTurn({
      providerId: ctx.providerId,
      model: ctx.model,
      ...(route !== undefined ? { route } : {}),
      usage,
    });
    if (priced?.usd !== undefined && Number.isFinite(priced.usd)) addSpend(priced.usd);
  };

  return {
    budgetUsd: input.budgetUsd,
    spentUsd: () => totalSpentUsd,
    callCount: () => calls,
    isExceeded: () => stop !== undefined || totalSpentUsd >= input.budgetUsd,
    exceededError: stopError,
    assertCanSpend,
    recordUsage,
    beforeCall,
    recordCall,
    wrapProvider: createModelCallMeter({
      getContext: input.getContext,
      beforeCall,
      onCall: recordCall,
    }).wrapProvider,
  };
}

/** What `/restart` tells the new chat about the cap. A cap that stopped the chat stays used up. */
export function hardBudgetSpentUsd(budget: ChatHardBudgetController | undefined): number | undefined {
  if (budget === undefined) return undefined;
  return budget.isExceeded() ? Math.max(budget.spentUsd(), budget.budgetUsd) : budget.spentUsd();
}
/** A reason without the model's name, for a sentence that names the model already. */
function unnamed(reason: string, model: string): string {
  return reason.replace(` for ${model}`, "");
}
