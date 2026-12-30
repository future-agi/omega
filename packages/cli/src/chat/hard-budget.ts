import type { ModelProvider, ModelRequest } from "@omega/core";
import { andThen, goOnCommand } from "./go-on-command.js";
import type { ModelCallRecord } from "./model-call-account.js";
import {
  createModelCallMeter,
  type ModelCallContext,
  type ModelCallPricing,
} from "./model-call-meter.js";
import { wordToCopy } from "../copy-line.js";
import { ownField } from "../own-fields.js";
import { askWhereItRuns, isFreeCall, isServerOfProject, openQuestion } from "./free-call.js";
import {
  CHAT_GATEWAY_NO_COST_REASON,
  CHAT_LOCAL_REASON,
  CHAT_NO_LIST_PRICE_REASON,
  CHAT_PLAN_BILLED_REASON,
  CHAT_PRICE_OF_ZERO_REASON,
  type ChatTurnCost,
  nameModelCommand,
  priceChatTurn,
  type TurnUsageTokens,
} from "./turn-cost.js";
import { type MayMissVoice, withVoiceNote } from "./voice-words.js";
import { type CallHold, costOfCall, SpendHolds } from "./spend-holds.js";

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

/** From here on the chat says that its limit comes near. */
const NEAR_LIMIT = 0.8;

/** Twice what was set or spent, in two digits. */
const higherLimit = (budgetUsd: number, spentUsd: number): number =>
  Number((2 * Math.max(budgetUsd, spentUsd)).toPrecision(2));

/** `goOn` ends the message; it is handed a limit above what was set and what was spent, in two digits. */
function limitReached(
  budgetUsd: number,
  spentUsd: number,
  goOn?: (limitUsd: number) => string | undefined,
): string {
  const higher = higherLimit(budgetUsd, spentUsd);
  const how =
    goOn?.(higher) ?? `To go on, start again with a higher limit: --max-budget-usd ${higher}`;
  return `Cost limit reached (${formatBudgetUsd(spentUsd)} of ${formatBudgetUsd(budgetUsd)} used), so no further call was sent. ${how}`.trimEnd();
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

/** How the chat of a person goes on at its limit: it stays open. */
export function raiseWithBudget(limitUsd: number): string {
  return `${GO_ON}raise the limit: /budget ${limitUsd}`;
}

const GO_ON = "To go on, ";

/** Why the limit stopped a call, as the chat keeps it: without the way on, which is done once the chat is open again. */
export function spendStopReason(error: unknown): string | undefined {
  const message = findChatHardBudgetExceededError(error)?.message;
  return message?.split(` ${SAVED} `)[0]?.split(` ${GO_ON}`)[0]?.replace(/\.$/u, "");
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

/** The price of a call under a cost limit: a model that runs on this computer costs nothing. */
function limitedCost(
  pricing: ModelCallPricing,
  usage: TurnUsageTokens | undefined,
): ChatTurnCost | undefined {
  const priced = priceChatTurn({ ...pricing, usage });
  return priced?.usd === undefined && isFreeCall(pricing) ? { usd: 0 } : priced;
}

/** Why a limit cannot hold for a model, and what a person can do about it. */
export interface LimitWithoutPrice {
  readonly sentence: string;
  /** The command that gives the model a price, where one would count. */
  readonly priceCommand?: string | undefined;
}

const WHY_NO_PRICE: ReadonlyMap<string, (model: string) => string> = new Map([
  [
    CHAT_PLAN_BILLED_REASON,
    (model: string) => `${model} is paid by your plan and not by the token, so a cost limit cannot hold.`,
  ],
  [
    CHAT_LOCAL_REASON,
    (model: string) => `Nobody bills ${model} by the token here, so a cost limit has nothing to count.`,
  ],
  [
    CHAT_GATEWAY_NO_COST_REASON,
    () => "The gateway tells the price of a call only after it, so a cost limit cannot hold.",
  ],
  [
    CHAT_PRICE_OF_ZERO_REASON,
    (model: string) => `The price you gave for ${model} is 0, so a cost limit would never be reached.`,
  ],
]);

function limitWithoutPrice(pricing: ModelCallPricing, reason: string): LimitWithoutPrice {
  const { route } = pricing;
  const model = route?.modelId ?? pricing.model; // without the provider that was typed before it
  const own = ownWay(pricing, reason);
  const isProjectsZero = own !== "" && reason === CHAT_PRICE_OF_ZERO_REASON; // the person gave none
  const sentence =
    reason === NOT_SEEN_HERE
      ? `Omega does not see that ${model} runs on this computer, so a cost limit cannot hold.`
      : ((isProjectsZero ? undefined : WHY_NO_PRICE.get(reason)?.(model)) ??
        `There is no price for ${model}, so a cost limit cannot hold.`);
  const provider = route?.providerId ?? ownField(pricing, "endpoint");
  if (reason !== CHAT_NO_LIST_PRICE_REASON && reason !== CHAT_PRICE_OF_ZERO_REASON) return { sentence };
  if (own !== "") return { sentence }; // a price would not count there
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
  readonly endpoint?: string | undefined;
}):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly why: LimitWithoutPrice;
      readonly message: string;
    } {
  const { providerId, model, route } = input;
  const endpoint = ownField(input, "endpoint");
  const pricing: ModelCallPricing = {
    providerId,
    model,
    ...(route !== undefined ? { route } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
  };
  const probe = limitedCost(pricing, { inputTokens: 1, outputTokens: 0 });
  if (probe !== undefined && probe.usd !== undefined && Number.isFinite(probe.usd)) {
    return { ok: true };
  }
  const found = probe?.unpricedReason ?? CHAT_NO_LIST_PRICE_REASON;
  const reason = found === CHAT_LOCAL_REASON ? NOT_SEEN_HERE : found;
  const why = limitWithoutPrice(pricing, reason);
  return {
    ok: false,
    reason,
    why,
    message: `omega chat did not start. ${why.sentence} ${ownWay(input, reason)}${waysOn(why, `Use another model, or start without --max-budget-usd: ${ONLY_WARNS}`)}`,
  };
}

/** How a person names the price of a model that has none, in dollars for a million tokens. Empty when a price would not help. */
function namePrice(
  input: {
    readonly model: string;
    readonly route?: ModelProvider["route"];
    readonly endpoint?: string | undefined;
  },
  reason: string,
): string {
  const added = ownField(input, "endpoint");
  if (input.route === undefined && added !== undefined && isServerOfProject(added))
    return "The project brings this server, so no price for it counts. Add it under a name of your own: omega providers add --openai-compatible <address> --id <name>. ";
  const vendor = input.route?.providerId ?? added;
  if (vendor === undefined || (reason !== CHAT_NO_LIST_PRICE_REASON && reason !== NOT_SEEN_HERE))
    return "";
  const model = input.route?.modelId ?? input.model;
  const add = `omega models ${nameModelCommand(model, vendor)} ${wordToCopy(model, "MODEL")} --provider ${wordToCopy(vendor, "PROVIDER")}`;
  return reason === NOT_SEEN_HERE
    ? `If it costs nothing, say so: ${add} --input-price 0 --output-price 0. `
    : `If you know its price in dollars for a million tokens, name it: ${add} --input-price <n> --output-price <n>. `;
}

/** What {@link namePrice} says where the command of {@link LimitWithoutPrice} is not the way on: for a server of the project, and for one that may be free. */
const ownWay = (input: Parameters<typeof namePrice>[0], reason: string): string => {
  const added = ownField(input, "endpoint");
  const isProjects = input.route === undefined && added !== undefined && isServerOfProject(added);
  return isProjects || reason === NOT_SEEN_HERE ? namePrice(input, reason) : "";
};

/** The same for a chat that asks: the price, and how to name it, stand in the docs. */
const notCounted = (model: string, limit: string, reason: string): string =>
  reason === CHAT_PLAN_BILLED_REASON
    ? `${model} is paid by your plan, not in dollars, so Omega cannot keep ${limit}.`
    : `Omega does not know what ${model} costs, so it cannot keep ${limit}.`;

/** Why a model on a local address is not free by itself: the server can pass it on to a paid one (local-model-file.ts). */
const NOT_SEEN_HERE = "Omega does not see that it runs on this computer";

export interface ChatHardBudgetController {
  /** The limit now; undefined without one, when it only counts. */
  readonly budgetUsd: number | undefined;
  /** Sets the limit for the whole chat, what is used included. Returns why not, and then nothing has changed. */
  readonly setBudget: (budgetUsd: number) => string | undefined;
  /** Said after a change of the model: that nothing can be sent on it under the limit, and the way out. */
  readonly modelNote: () => string | undefined;
  /** What to ask once the limit is used up. Undefined before that, and when a higher limit does not help. */
  readonly usedUp: () => LimitUsedUp | undefined;
  /** The limit, what is used, and the higher limit to offer; undefined without a limit. */
  readonly money: () => MoneyNow | undefined;
  /** One line once 80% of the limit is used, and one more once all of it is; undefined at every other time. */
  readonly nearLimit: (sums?: MayMissVoice) => string | undefined;
  /** Calls that are not in the total, because nobody knows their price: made while there was no limit, or spoken replies. */
  readonly uncountedCalls: () => number;
  readonly spentUsd: () => number;
  readonly callCount: () => number;
  readonly isExceeded: () => boolean;
  readonly exceededError: () => ChatHardBudgetExceededError | undefined;
  readonly assertCanSpend: () => void;
  /** Asks a local server whether the chat's model runs on this computer, when nobody knows it yet. */
  readonly askWhereItRuns: () => Promise<void>;
  /** The same before a call. Only under a limit is there something to wait for: the call is refused without a proof. */
  readonly prepare: (pricing: ModelCallPricing) => Promise<void> | undefined;
  readonly recordUsage: (
    usage: TurnUsageTokens | undefined,
    routeOverride?: ModelProvider["route"],
  ) => void;
  /** Refuses a call, before any spend, once the cap is reached or on a route the cap cannot price. */
  readonly beforeCall: (pricing: ModelCallPricing) => void;
  /**
   * Before {@link beforeCall}: holds what the call may cost until it is over, so that swarms that work at the same time share
   * one limit. A call for which there is no room now waits; one of an agent that no longer fits is refused. Undefined
   * where there is nothing to hold.
   */
  readonly hold: (
    pricing: ModelCallPricing,
    leaf: ModelProvider,
    request: ModelRequest,
  ) => CallHold | Promise<CallHold> | undefined;
  /** Adds one finished call to the total. An answered call the cap cannot price stops further calls. */
  readonly recordCall: (call: ModelCallRecord | undefined, pricing: ModelCallPricing) => void;
  /** Adds dollars that were spent outside the model calls, such as for a spoken reply. Undefined when nobody knows how many. */
  readonly addSpend: (usd: number | undefined) => void;
  /** `inner` metered for this cap alone. A chat meters its calls once and hands them to `beforeCall` and `recordCall`. */
  readonly wrapProvider: (inner: ModelProvider) => ModelProvider;
}

export interface MoneyNow {
  readonly limitUsd: number;
  readonly spentUsd: number;
  /** The limit to offer first. */
  readonly higherUsd: number;
}

/** A used-up limit, for a chat that asks how to go on. */
export interface LimitUsedUp {
  readonly sentence: string;
  readonly higherUsd: number;
}

const usedUpSentence = (limitUsd: number): string =>
  `The limit of ${formatBudgetUsd(limitUsd)} for this chat is used up.`;

export function createChatHardBudgetController(input: {
  readonly budgetUsd: number | undefined;
  readonly getContext: () => ModelCallContext;
  /** What the cap had already counted in the chat that `/cd` moved here. */
  readonly spentUsd?: number | undefined;
  /** The calls without a known price that are not in it. */
  readonly uncountedCalls?: number | undefined;
  /** How this chat goes on under the higher limit it is handed ({@link goOnWithNewLimit}). Undefined when it is not saved. */
  readonly goOn?: (limitUsd: number) => string | undefined;
  /** Whether a person sits at the chat: they never typed a flag, and /model and /budget are theirs. */
  readonly person?: boolean;
  /** Whether the chat asks a person with choices, as the full screen does: then no sentence names a command. */
  readonly asks?: boolean;
  /** Whether the call that is made now is one of an agent: such a call never goes over the limit (spend-holds.ts). */
  readonly isAgent?: () => boolean;
}): ChatHardBudgetController {
  let { budgetUsd } = input;
  let totalSpentUsd = input.spentUsd ?? 0;
  let calls = 0;
  let uncounted = input.uncountedCalls ?? 0;
  let said: "nothing" | "near" | "over" = "nothing";
  let stop: { readonly message?: string } | undefined;

  const latch = (message?: string): void => {
    stop ??= message !== undefined ? { message } : {};
  };
  // A new error for every refusal: a run writes its own usage onto the error it fails with, and a stored error would
  // carry the first run's total into every later one.
  /** Why a person's chat cannot be held to a limit on this model, and the way on; undefined for a model it can be. */
  const unheld = (pricing: ModelCallPricing, limitUsd: number): string | undefined => {
    const check = checkHardBudgetRoutePricing({ ...pricing, budgetUsd: limitUsd });
    if (input.asks === true && !check.ok)
      return notCounted(pricing.model, "the limit of this chat", check.reason);
    return check.ok
      ? undefined
      : `${pricing.model} cannot be held to it (${check.reason}). ${namePrice(pricing, check.reason)}`;
  };
  const contextPricing = (): ModelCallPricing => {
    const now = input.getContext();
    const endpoint = ownField(now, "endpoint");
    return {
      providerId: now.providerId,
      model: now.model,
      ...(now.route ? { route: now.route } : {}),
      ...(endpoint ? { endpoint } : {}),
    };
  };
  /** At the limit a higher one alone does not help on such a model. */
  const reached = (limitUsd: number): string => {
    if (input.asks === true) return limitReached(limitUsd, totalSpentUsd, () => "");
    const why = input.person === true ? unheld(contextPricing(), limitUsd) : undefined;
    return why === undefined
      ? limitReached(limitUsd, totalSpentUsd, input.goOn)
      : limitReached(
          limitUsd,
          totalSpentUsd,
          (higher) =>
            `${GO_ON}choose another model with /model, then raise the limit: /budget ${higher}. ${why.trim()}`,
        );
  };
  const stopError = (): ChatHardBudgetExceededError | undefined => {
    if (budgetUsd === undefined) return undefined;
    if (stop === undefined && totalSpentUsd >= budgetUsd) latch();
    return stop === undefined
      ? undefined
      : new ChatHardBudgetExceededError(
          budgetUsd,
          totalSpentUsd,
          stop.message ?? reached(budgetUsd),
        );
  };

  const assertCanSpend = (): void => {
    const error = stopError();
    if (error !== undefined) throw error;
  };

  /** Refuses, before any spend, a call on a route the cap cannot price (a `/model` switch or a delegate on an unpriced route). */
  const assertPriced = (pricing: ModelCallPricing): void => {
    if (budgetUsd === undefined) return;
    const check = checkHardBudgetRoutePricing({ budgetUsd, ...pricing });
    if (!check.ok) {
      throw new ChatHardBudgetExceededError(
        budgetUsd,
        totalSpentUsd,
        input.asks === true
          ? `Not sent. ${unheld(pricing, budgetUsd)}`
          : input.person === true
            ? `Not sent: this chat has a cost limit, and ${unheld(pricing, budgetUsd)}/model changes the model.`
            : `${check.why.sentence} No call was sent. ${ownWay(pricing, check.reason)}${waysOn(check.why, `Use another model, or start again without --max-budget-usd: ${ONLY_WARNS}`)}`,
      );
    }
  };

  const addSpend = (usd: number | undefined): void => {
    if (usd === undefined) uncounted += 1;
    if (usd === undefined || !(usd > 0)) return;
    totalSpentUsd += usd;
    if (budgetUsd !== undefined && totalSpentUsd >= budgetUsd) latch();
  };

  const holds = new SpendHolds({
    left: () => (budgetUsd === undefined ? undefined : budgetUsd - totalSpentUsd),
    stopped: stopError,
    refusal: (needUsd, unsureUsd) => {
      const limitUsd = budgetUsd ?? 0;
      const higher = higherLimit(limitUsd, totalSpentUsd);
      const how =
        input.asks === true
          ? ""
          : (input.goOn?.(higher) ??
            `${GO_ON}start again with a higher limit: --max-budget-usd ${higher}`);
      const unsure =
        unsureUsd > 0
          ? `, and up to ${formatBudgetUsd(unsureUsd)} for calls that broke off`
          : "";
      return new ChatHardBudgetExceededError(
        limitUsd,
        totalSpentUsd,
        `Too little is left of the cost limit (${formatBudgetUsd(totalSpentUsd)} of ${formatBudgetUsd(limitUsd)} used${unsure}): the next call of an agent can cost ${formatBudgetUsd(needUsd)}, so it was not sent. ${how}`.trimEnd(),
      );
    },
  });
  const hold: ChatHardBudgetController["hold"] = (pricing, leaf, request) => {
    if (budgetUsd === undefined) return undefined;
    // A route without a known price is refused right after this.
    const cost = costOfCall(leaf, request, (usage) => limitedCost(pricing, usage)?.usd);
    return cost === undefined
      ? undefined
      : holds.take({ request, cost, isAgent: input.isAgent?.() === true });
  };

  const beforeCall = (pricing: ModelCallPricing): void => {
    assertCanSpend();
    assertPriced(pricing);
    calls += 1;
  };

  /** Asks about a call whose price nobody knows. */
  const askAbout = (pricing: ModelCallPricing, soon: boolean): Promise<void> | undefined =>
    priceChatTurn({ ...pricing, usage: { inputTokens: 1, outputTokens: 0 } })?.usd === undefined
      ? askWhereItRuns(pricing, { soon })
      : undefined;
  const prepare = (pricing: ModelCallPricing): Promise<void> | undefined => {
    const answer = askAbout(pricing, budgetUsd !== undefined);
    return budgetUsd === undefined ? undefined : answer;
  };

  /** Without a limit nothing waits for the answer about a model, so a quick call can be over before it. */
  const countUnknown = async (pricing: ModelCallPricing): Promise<void> => {
    await openQuestion(pricing);
    if (!isFreeCall(pricing)) uncounted += 1;
  };

  const recordCall = (call: ModelCallRecord | undefined, pricing: ModelCallPricing): void => {
    if (budgetUsd === undefined) {
      const usd = limitedCost(pricing, call?.usage)?.usd;
      if (usd !== undefined && Number.isFinite(usd)) addSpend(usd);
      else if (openQuestion(pricing) === undefined) uncounted += 1;
      else void countUnknown(pricing);
      return;
    }
    if (call === undefined) {
      if (isFreeCall(pricing)) return;
      latch(
        input.asks === true
          ? `${pricing.model} did not say what its answer used, so Omega cannot keep the limit of this chat. To go on, start Omega again with another model.`
          : input.person === true
            ? `This chat has a cost limit, and ${pricing.model} did not say what its answer used, so no further call is sent. To go on, start Omega again with another model, or without the limit.`
            : `Hard spend cap (--max-budget-usd) cannot meter a call on ${pricing.model}: the provider reported no token usage, so no further call was sent. ` +
              `Start again with another model, or without --max-budget-usd: ${ONLY_WARNS}`,
      );
      return;
    }
    const priced = limitedCost(pricing, call.usage);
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

  const setBudget = (limitUsd: number): string | undefined => {
    const context = input.getContext();
    const check = checkHardBudgetRoutePricing({ budgetUsd: limitUsd, ...context });
    if (!check.ok && input.asks === true) return notCounted(context.model, "a limit", check.reason);
    if (!check.ok)
      return `Not set: ${context.model} cannot be held to a cost limit (${check.reason}). ${namePrice(context, check.reason)}/model changes the model.`;
    if (stop?.message !== undefined) return `Not set: ${stop.message}`;
    budgetUsd = limitUsd;
    stop = undefined;
    said = "nothing";
    holds.look();
    return undefined;
  };

  const nearLimit = (sums: MayMissVoice = {}): string | undefined => {
    if (budgetUsd === undefined || stop?.message !== undefined) return undefined;
    const now =
      totalSpentUsd >= budgetUsd
        ? "over"
        : totalSpentUsd >= NEAR_LIMIT * budgetUsd
          ? "near"
          : "nothing";
    if (now === said || now === "nothing") return undefined;
    said = now;
    const used = withVoiceNote(`${formatBudgetUsd(totalSpentUsd)} of ${formatBudgetUsd(budgetUsd)}`, sums);
    const higher = higherLimit(budgetUsd, totalSpentUsd);
    if (input.asks === true)
      return now === "over"
        ? usedUpSentence(budgetUsd)
        : `${Math.round((100 * totalSpentUsd) / budgetUsd)}% of this chat's limit is used: ${used}.`;
    return now === "over"
      ? `The cost limit of this chat is used up: ${used}. Nothing more is sent until you raise it: /budget ${higher}`
      : `${Math.round((100 * totalSpentUsd) / budgetUsd)}% of this chat's cost limit is used: ${used}. /budget ${higher} raises it.`;
  };

  return {
    get budgetUsd() {
      return budgetUsd;
    },
    setBudget,
    money: () =>
      budgetUsd === undefined
        ? undefined
        : {
            limitUsd: budgetUsd,
            spentUsd: totalSpentUsd,
            higherUsd: higherLimit(budgetUsd, totalSpentUsd),
          },
    usedUp: () => {
      const error = stopError();
      if (error === undefined || budgetUsd === undefined || stop?.message !== undefined)
        return undefined;
      return unheld(contextPricing(), budgetUsd) === undefined
        ? {
            sentence: usedUpSentence(budgetUsd),
            higherUsd: higherLimit(budgetUsd, totalSpentUsd),
          }
        : undefined;
    },
    modelNote: () => {
      const why = budgetUsd === undefined ? undefined : unheld(contextPricing(), budgetUsd);
      if (why !== undefined && input.asks === true) return `${why} Nothing is sent on it. Choose another model to go on.`;
      return why === undefined
        ? undefined
        : `This chat has a cost limit, and ${why}Until then nothing is sent on it.`;
    },
    nearLimit,
    uncountedCalls: () => uncounted,
    spentUsd: () => totalSpentUsd,
    callCount: () => calls,
    isExceeded: () => stop !== undefined || (budgetUsd !== undefined && totalSpentUsd >= budgetUsd),
    exceededError: stopError,
    assertCanSpend,
    askWhereItRuns: async () => await askAbout(contextPricing(), true),
    prepare,
    recordUsage,
    hold,
    beforeCall,
    recordCall,
    addSpend,
    wrapProvider: createModelCallMeter({
      getContext: input.getContext,
      prepare,
      hold,
      beforeCall,
      onCall: recordCall,
    }).wrapProvider,
  };
}

/** What a cap has counted, for the next chat: at least the cap once it stopped this one. Undefined when nothing was counted. */
export function hardBudgetSpentUsd(
  budget: ChatHardBudgetController | undefined,
): number | undefined {
  if (budget === undefined) return undefined;
  if (budget.budgetUsd === undefined && budget.spentUsd() === 0 && budget.uncountedCalls() === 0)
    return undefined;
  return budget.isExceeded()
    ? Math.max(budget.spentUsd(), budget.budgetUsd ?? 0)
    : budget.spentUsd();
}

/**
 * How many tokens a swarm may use for each of its agents when nobody set a limit. The agents share them. Agents that wrote
 * one small file and its test used 45,000 to 240,000 each (swarm-question.ts); this leaves room for long work and still
 * ends a swarm that runs away.
 */
export const SWARM_TOKENS_PER_AGENT = 1_000_000;
/** A smaller team has the limit of this many. */
const FEWEST_COUNTED = 10;
/** A swarm without a limit of agents has the limit of this many. */
const MOST_COUNTED = 1_000;

/** Where a swarm stops, and who said so. Always one of the two is set. */
export interface SwarmSpendCap {
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly from: "run" | "chat" | "default";
}

/** The limit a swarm starts with: the one of its run, else the one of the chat, else a default for its size. Never none. */
export function swarmSpendCap(input: {
  readonly agents: number;
  readonly run?: { readonly tokens?: number; readonly costUsd?: number } | undefined;
  readonly chatLimitUsd?: number | undefined;
}): SwarmSpendCap {
  const { agents, run, chatLimitUsd } = input;
  if (run?.tokens !== undefined || run?.costUsd !== undefined) return { ...run, from: "run" };
  if (chatLimitUsd !== undefined) return { costUsd: chatLimitUsd, from: "chat" };
  const counted = Number.isFinite(agents) ? Math.max(agents, FEWEST_COUNTED) : MOST_COUNTED;
  return { tokens: counted * SWARM_TOKENS_PER_AGENT, from: "default" };
}

/** `50,000,000 tokens` or `$5.00` */
export function spendCapWords({ tokens, costUsd }: SwarmSpendCap): string {
  return [
    ...(costUsd === undefined ? [] : [formatBudgetUsd(costUsd)]),
    ...(tokens === undefined ? [] : [`${tokens.toLocaleString("en-US")} tokens`]),
  ].join(" or ");
}
