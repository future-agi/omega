/**
 * The output a hard spend budget leaves a model that thinks before it answers, with both counted in the output limit.
 * At the flat 1,024 of an undeclared route such a model could use the whole limit to think and answer nothing.
 * Internal: never exported from the package.
 */
import { outputAgainstCap, reportedBilledOutput } from "./spend-usage.js";
import type { ModelRequest, ModelResponse } from "./types.js";

/**
 * `most`: the limit the provider sends without a budget. `least`: what the model needs to think and answer.
 * `always`: the model thinks whatever the request says, so asking again without thinking does not help it.
 */
export interface ModelThinkingRoom {
  readonly least: number;
  readonly most: number;
  readonly always: boolean;
}
/** The room of one request; undefined when the model does not think on it. */
type ThinkingRoomReader = (request: ModelRequest) => ModelThinkingRoom | undefined;

/** Kept on `ModelProvider.hardBudget`, so every wrapper that passes that object on keeps it. */
const THINKING_ROOM = Symbol.for("omega.model-provider.thinking-room");
/** On a request whose `maxOutputTokens` a budget chose from the room. A second budget around the same call may lower it. */
const ROOM_LIMIT = Symbol.for("omega.model-request.thinking-room-limit");

/** Anthropic's smallest thinking budget, and as much for the answer. */
const LEAST_THINKING_ROOM = 2_048;
/** What a call that thinks may hold up to while it leaves the next call its share. */
const FULL_SHARE = 8_192;
/** What a call may hold once a call of the same budget was charged all it held because its real use is not known. */
const MOST_AFTER_FULL_CHARGE = 4_096;

/** Spread into a provider's `hardBudget`. `most` is the limit the provider sends for a request that thinks. */
export function thinkingRoomDeclaration(
  always: boolean,
  most: (request: ModelRequest) => number | undefined,
): object {
  const read: ThinkingRoomReader = (request) => {
    const limit = most(request);
    return limit === undefined
      ? undefined
      : { least: Math.min(LEAST_THINKING_ROOM, limit), most: limit, always };
  };
  return { [THINKING_ROOM]: read };
}

/** The room of `request`, or undefined when the model does not think on it or somebody set the limit. */
export function thinkingRoomOf(
  hardBudget: object | undefined,
  request: ModelRequest,
): ModelThinkingRoom | undefined {
  if (hardBudget === undefined || !Object.hasOwn(hardBudget, THINKING_ROOM)) return undefined;
  if (request.maxOutputTokens !== undefined && !hasRoomLimit(request)) return undefined;
  const room = (hardBudget as { readonly [THINKING_ROOM]: ThinkingRoomReader })[THINKING_ROOM](
    request,
  );
  return room === undefined || request.maxOutputTokens === undefined
    ? room
    : {
        ...room,
        least: Math.min(room.least, request.maxOutputTokens),
        most: Math.min(room.most, request.maxOutputTokens),
      };
}

/** On a request of a run with a deadline: when the run ends, in epoch milliseconds. */
const RUN_ENDS_AT = Symbol.for("omega.model-request.run-ends-at");

/** Spread into a request, so that waiting for budget ends with the run. */
export function runEndsAtField(endsAt: number | undefined): object {
  return endsAt === undefined ? {} : { [RUN_ENDS_AT]: endsAt };
}

/** How long a call waits for a running one that holds more than the flat allowance. */
const ROOM_WAIT_MS = 120_000;

/** Until when `request` may wait for budget: two minutes, or the end of its run when that comes first. */
export function roomWaitEnd(request: ModelRequest): number {
  return Math.min(
    Date.now() + ROOM_WAIT_MS,
    (request as { readonly [RUN_ENDS_AT]?: number })[RUN_ENDS_AT] ?? Infinity,
  );
}

export function hasRoomLimit(request: ModelRequest): boolean {
  return (request as { readonly [ROOM_LIMIT]?: true })[ROOM_LIMIT] === true;
}

/** Spread into a request whose `maxOutputTokens` came from the room. */
export const ROOM_LIMIT_MARK: object = { [ROOM_LIMIT]: true };

/**
 * The output one call may hold when `affordable` tokens are left, or undefined when that is too little for a model that
 * thinks. `next` is what the smallest next call costs, in output tokens: it stays free, so that a second call at the same
 * time, or one after a call that broke off (it is charged all it held), still fits. Above 8,192 a call holds at most a quarter.
 * `chargedInFull`: a call of this budget was charged all it held because its real use is not known: it broke off after it
 * was sent, or finished without a usage report. A further one must cost less.
 */
export function thinkingShare(
  room: ModelThinkingRoom,
  affordable: number,
  next: number,
  chargedInFull: boolean,
): number | undefined {
  const free = Math.floor(affordable - next);
  return free < room.least
    ? undefined
    : Math.min(
        room.most,
        free,
        chargedInFull ? MOST_AFTER_FULL_CHARGE : Infinity,
        Math.max(Math.min(FULL_SHARE, free), Math.floor(affordable / 4)),
      );
}

/** Whether `key` of `request` belongs in the key of a response cache. A limit from the room follows what is left of the budget, so it does not. */
export function keysResponseCache(request: ModelRequest, key: string): boolean {
  return key !== "signal" && !(key === "maxOutputTokens" && hasRoomLimit(request));
}

/** The output of a reply as the settlement counts it against the limit: reasoning that is reported apart counts too. */
function outputOf(response: ModelResponse): number {
  return outputAgainstCap(response.usage, reportedBilledOutput(response.usage) ?? 0);
}

/** Whether a cached reply fits the limit a budget gave `request`: the budget refuses a longer one. */
export function fitsRoomLimit(request: ModelRequest, response: ModelResponse): boolean {
  return !hasRoomLimit(request) || outputOf(response) <= (request.maxOutputTokens ?? Infinity);
}

/** Whether a reply ran into `limit`. */
export function ranIntoLimit(response: ModelResponse, limit: number | undefined): boolean {
  return response.truncation?.kind === "max_tokens" || outputOf(response) >= (limit ?? Infinity);
}

/** Whether a response cache may keep the reply: one cut by a limit from the room would answer a later call that has more room. */
export function keepsForCache(request: ModelRequest, response: ModelResponse): boolean {
  return !hasRoomLimit(request) || !ranIntoLimit(response, request.maxOutputTokens);
}
