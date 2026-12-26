import type { ModelProvider } from "@omega/core";
import { andThen, goOnCommand } from "./go-on-command.js";
import type { ModelCallRecord } from "./model-call-account.js";
import { createModelCallMeter, type ModelCallContext, type ModelCallPricing } from "./model-call-meter.js";
import { wordToCopy } from "../copy-line.js";
import {
  CHAT_GATEWAY_NO_COST_REASON,
  CHAT_LOCAL_REASON,
  CHAT_NO_LIST_PRICE_REASON,
  CHAT_PLAN_BILLED_REASON,
  CHAT_PRICE_OF_ZERO_REASON,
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

/** How a saved chat goes on after its limit. A person's chat is the newest one; a script names its session and its next message. */
export function goOnWithNewLimit(
  limitUsd: number,
  scriptSession?: string,
  /** What the chat runs on, where it is not what its start had asked for. */
  route?: { readonly backend: string; readonly model: string },
): string {
  const script = scriptSession === undefined ? {} : { session: scriptSession, message: true };
  const { command, note } = goOnCommand({ limitUsd, ...script, ...(route === undefined ? {} : { route }) });
  return `${SAVED}${andThen(note)} To go on with it, start again with a new limit, which counts from zero: ${command}`;
}

const SAVED = "This chat is saved.";

/** Why the limit stopped a call, as the chat keeps it: without the way on, which is done once the chat is open again. */
export function spendStopReason(error: unknown): string | undefined {
  return findChatHardBudgetExceededError(error)?.message.split(` ${SAVED} `)[0]?.replace(/\.$/u, "");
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

/** Why a limit cannot hold for a model, and what a person can do about it. */
export interface LimitWithoutPrice {
  readonly sentence: string;
  /** The command that gives the model a price, where one would count. */
  readonly priceCommand?: string | undefined;
}

const WHY_NO_PRICE: ReadonlyMap<string, (model: string) => string> = new Map([
  [
    CHAT_PLAN_BILLED_REASON,
    (model) => `${model} is paid by your plan and not by the token, so a cost limit cannot hold.`,
  ],
  [
    CHAT_LOCAL_REASON,
    (model) => `Nobody bills ${model} by the token here, so a cost limit has nothing to count.`,
  ],
  [
    CHAT_GATEWAY_NO_COST_REASON,
    () => "The gateway tells the price of a call only after it, so a cost limit cannot hold.",
  ],
  [
    CHAT_PRICE_OF_ZERO_REASON,
    (model) => `The price you gave for ${model} is 0, so a cost limit would never be reached.`,
  ],
]);

function limitWithoutPrice(pricing: ModelCallPricing, reason: string): LimitWithoutPrice {
  const { route } = pricing;
  const model = route?.modelId ?? pricing.model; // without the provider that was typed before it
  const sentence =
    WHY_NO_PRICE.get(reason)?.(model) ?? `There is no price for ${model}, so a cost limit cannot hold.`;
  const provider = route?.providerId;
  if (reason !== CHAT_NO_LIST_PRICE_REASON && reason !== CHAT_PRICE_OF_ZERO_REASON) return { sentence };
  // One at an address of the person's own does not say its name here.
  return {
    sentence,
    priceCommand: `omega models edit ${wordToCopy(model, "MODEL")} --provider ${wordToCopy(provider ?? "PROVIDER", "PROVIDER")} --input-price <usd> --output-price <usd>`,
  };
}

/** The ways on, for one line of text. `without` is how the limit is left out here. */
const waysOn = ({ priceCommand }: LimitWithoutPrice, without: string): string =>
  [
    without,
    ...(priceCommand === undefined
      ? []
      : [`Or give its price, in US dollars for 1 million tokens: ${priceCommand}`]),
  ].join(" ");

export function checkHardBudgetRoutePricing(input: {
  readonly budgetUsd: number;
  readonly providerId: string;
  readonly model: string;
  readonly route?: ModelProvider["route"];
}):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly why: LimitWithoutPrice;
      readonly message: string;
    } {
  const probe = priceChatTurn({
    providerId: input.providerId,
    model: input.model,
    ...(input.route !== undefined ? { route: input.route } : {}),
    usage: { inputTokens: 1, outputTokens: 0 },
  });
  if (probe !== undefined && probe.usd !== undefined && Number.isFinite(probe.usd)) {
    return { ok: true };
  }
  const reason = probe?.unpricedReason ?? CHAT_NO_LIST_PRICE_REASON;
  const why = limitWithoutPrice(input, reason);
  return {
    ok: false,
    reason,
    why,
    message: `omega chat did not start. ${why.sentence} ${waysOn(why, `Use another model, or start without --max-budget-usd: ${ONLY_WARNS}`)}`,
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
        `${check.why.sentence} No call was sent. ${waysOn(check.why, `Use another model, or start again without --max-budget-usd: ${ONLY_WARNS}`)}`,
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
