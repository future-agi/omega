import type { ModelProvider } from "@omega/core";
import { quotedToCopy } from "../copy-line.js";
import type { ModelCallRecord } from "./model-call-account.js";
import { createModelCallMeter, type ModelCallContext, type ModelCallPricing } from "./model-call-meter.js";
import { priceChatTurn, type TurnUsageTokens } from "./turn-cost.js";
import { valueAfter } from "./utils.js";

/** Dedicated non-zero exit code when `--max-budget-usd` stops a chat session (matches society run budget exit). */
export const CHAT_HARD_BUDGET_EXIT_CODE = 3;

export function formatBudgetUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount >= 0.01) return `$${amount.toFixed(2)}`;
  return `$${Number(amount.toPrecision(2))}`;
}

export class ChatHardBudgetExceededError extends Error {
  readonly code = "OMEGA_CHAT_BUDGET_EXCEEDED";
  readonly budgetUsd: number;
  readonly spentUsd: number;
  readonly replaySafe = false;
  readonly retry = "no-retry" as const;

  constructor(budgetUsd: number, spentUsd: number, message?: string) {
    super(message ?? limitReached(budgetUsd, spentUsd));
    this.name = "ChatHardBudgetExceededError";
    this.budgetUsd = budgetUsd;
    this.spentUsd = spentUsd;
  }
}

/** `goOn` ends the message; it is handed a limit above what was set and what was spent, in two digits. */
function limitReached(
  budgetUsd: number,
  spentUsd: number,
  goOn?: (limitUsd: number) => string | undefined,
): string {
  const higher = Number((2 * Math.max(budgetUsd, spentUsd)).toPrecision(2));
  const how =
    goOn?.(higher) ?? `To go on, start again with a higher limit: --max-budget-usd ${higher}`;
  return `Cost limit reached (${formatBudgetUsd(spentUsd)} of ${formatBudgetUsd(budgetUsd)} used), so no further call was sent. ${how}`;
}

/** The options that name the model of a chat and the place it is saved in: without them `--continue` looks elsewhere. */
const CHAT_FLAGS = [
  "--backend",
  "--model",
  "--workspace",
  "--project",
  "--workspace-id",
  "--session-store",
  "--memory-store",
  "--user",
  "--user-id",
] as const;

/**
 * How a saved chat goes on after its limit: the command, with the options the launch was given. A person's chat is the
 * newest one; a script names its session, because another chat can be newer by then, and hands over its next message.
 */
export function goOnWithNewLimit(
  args: readonly string[],
  limitUsd: number,
  scriptSession?: string,
): string {
  const flags = CHAT_FLAGS.flatMap((flag) => {
    const value = valueAfter(args, flag);
    return value === undefined ? [] : [flag, quotedToCopy(value) ?? flag.slice(2).toUpperCase()];
  });
  const command = [
    "omega chat",
    ...(scriptSession === undefined ? ["--continue"] : ["--session", scriptSession]),
    ...flags,
    "--max-budget-usd",
    String(limitUsd),
    ...(scriptSession === undefined ? [] : ["-p", '"<next message>"']),
  ].join(" ");
  return `${SAVED} To go on with it, start again with a new limit, which counts from zero: ${command}`;
}

const SAVED = "This chat is saved.";

/** Why the limit stopped a call, as the chat keeps it: without the way on, which is done once the chat is open again. */
export function spendStopReason(error: unknown): string | undefined {
  return findChatHardBudgetExceededError(error)?.message.split(` ${SAVED} `)[0];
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
      const message = (cursor as { readonly message?: unknown }).message;
      return new ChatHardBudgetExceededError(
        budget,
        spent,
        typeof message === "string" && message.length > 0 ? message : undefined,
      );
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

const ONLY_WARNS = "--token-budget <n> warns at a number of tokens, but does not stop the chat.";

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
  const reason = probe?.unpricedReason ?? "price unknown for this model";
  return {
    ok: false,
    reason,
    message:
      `omega chat did not start: --max-budget-usd ${input.budgetUsd} cannot enforce a hard USD cap on ` +
      `${input.model} (${reason}). Use a model with a known price, or start without --max-budget-usd: ${ONLY_WARNS}`,
  };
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
  /** What the cap had already counted in the chat that `/cd` moved here. */
  readonly spentUsd?: number | undefined;
  /** How this chat goes on under the higher limit it is handed ({@link goOnWithNewLimit}). Undefined when it is not saved. */
  readonly goOn?: (limitUsd: number) => string | undefined;
}): ChatHardBudgetController {
  let totalSpentUsd = input.spentUsd ?? 0;
  let calls = 0;
  let stop: { readonly message?: string } | undefined;

  const latch = (message?: string): void => {
    stop ??= message !== undefined ? { message } : {};
  };
  // A new error for every refusal: a run writes its own usage onto the error it fails with, and a stored error would
  // carry the first run's total into every later one.
  const stopError = (): ChatHardBudgetExceededError | undefined => {
    if (stop === undefined && totalSpentUsd >= input.budgetUsd) latch();
    return stop === undefined
      ? undefined
      : new ChatHardBudgetExceededError(
          input.budgetUsd,
          totalSpentUsd,
          stop.message ?? limitReached(input.budgetUsd, totalSpentUsd, input.goOn),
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
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${check.reason}); ` +
          `refused it without a billable model call. Use a model with a known price, or start without --max-budget-usd: ${ONLY_WARNS}`,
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
        `Hard spend cap (--max-budget-usd) cannot meter a call on ${pricing.model}: the provider reported no token usage, so no further call was sent. ` +
          `Start again with another model, or without --max-budget-usd: ${ONLY_WARNS}`,
      );
      return;
    }
    const priced = priceChatTurn({ ...pricing, usage: call.usage });
    if (priced?.usd === undefined || !Number.isFinite(priced.usd)) {
      latch(
        `Hard spend cap (--max-budget-usd) cannot price a call on ${pricing.model} (${priced?.unpricedReason ?? "price unknown for this model"}), so no further call was sent. ` +
          `Start again with a model with a known price, or without --max-budget-usd: ${ONLY_WARNS}`,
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
    wrapProvider: createModelCallMeter({ getContext: input.getContext, beforeCall, onCall: recordCall }).wrapProvider,
  };
}

/** What a cap has counted, for the next chat: at least the cap once it stopped this one. Undefined without a cap. */
export function hardBudgetSpentUsd(budget: ChatHardBudgetController | undefined): number | undefined {
  if (budget === undefined) return undefined;
  return budget.isExceeded() ? Math.max(budget.spentUsd(), budget.budgetUsd) : budget.spentUsd();
}
