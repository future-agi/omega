import { ownField } from "../own-fields.js";
/** True when a subscription/account usage window is exhausted until a provider reset. */
export function isUsageLimitError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("usage_limit_reached") ||
    m.includes("usage limit reached") ||
    m.includes("usage limit has been reached") ||
    m.includes("plan usage limit")
  );
}

/** The longest wait that `read` finds on `error` or its causes, or 0. */
function longestWait(error: unknown, read: (entry: object) => unknown): number {
  let longest = 0;
  let entry = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const wait = read(entry);
    if (typeof wait === "number" && wait > longest) longest = wait;
    entry = (entry as { cause?: unknown }).cause;
  }
  return longest;
}

/** How long to wait before the next try: `Retry-After`, or else the soonest reset of the provider's limits. */
export const askedWaitMs = (error: unknown): number =>
  longestWait(error, (entry) => (entry as { retryAfterMs?: unknown }).retryAfterMs);

/** Set by @omega/core (model-provider-http-error.ts) when `Retry-After` itself named the time. */
const NAMED_WAIT = Symbol.for("omega.model-error.named-wait");

/** The time to tell a person: only one that the provider named, in a header or in the body, never one taken from its limits. */
export const namedWaitMs = (error: unknown, now = Date.now()): number =>
  longestWait(
    error,
    (entry) => (entry as { [NAMED_WAIT]?: unknown })[NAMED_WAIT] ?? waitInAnswer(entry, now),
  );

/** The same, only where the answer refused because of a limit: a busy server can name a wait too, and nothing is used up then. */
export const limitWaitMs = (error: unknown, now = Date.now()): number =>
  longestWait(error, (entry) =>
    refusalText(entry) === undefined
      ? undefined
      : ((entry as { [NAMED_WAIT]?: unknown })[NAMED_WAIT] ?? waitInAnswer(entry, now)),
  );

/** The longest wait that a provider can name in a header and a retry waits out (`maxRetryAfterMs` of core). */
export const LONGEST_NAMED_WAIT_MS = 60_000;
/** How long a call goes on asking in all when a limit refuses it. A wait that only the body names is found out that way. */
export const RATE_LIMIT_WAIT_MS = 90_000;

/**
 * How long the limit that refused is used up, when asking again does not last as long; otherwise 0, and so for a limit that
 * is counted by the minute.
 */
export const usedUpMs = (error: unknown, now = Date.now(), waitedOutMs = LONGEST_NAMED_WAIT_MS): number =>
  longestWait(error, (entry) => {
    const text = refusalText(entry);
    if (text === undefined || countsByTheMinute(text)) return undefined;
    const named = (entry as { [NAMED_WAIT]?: unknown })[NAMED_WAIT];
    if (typeof named === "number") return named > waitedOutMs ? named : undefined;
    const wait = waitInAnswer(entry, now) ?? 0;
    return wait > RATE_LIMIT_WAIT_MS ? wait : undefined;
  });

const BY_THE_MINUTE = /per[ _-]?(?:second|minute)|per[ _-](?:sec|min)\b|\b[RT]P[MS]\b/iu;
const BY_A_LONGER_TIME = /per[ _-]?(?:hour|day|week|month)|\b[RT]P[HD]\b/iu;
/** Whether a refusal says itself that its limit is counted by the minute or the second: such a limit passes, whatever a clock says. */
export const countsByTheMinute = (message: string): boolean =>
  BY_THE_MINUTE.test(message) && !BY_A_LONGER_TIME.test(message);

/**
 * Whether a refusal for a limit says that the limit is zero: the plan of this key does not have the model at all. So Google answers a key
 * of the free plan for the models which its price page calls "not available on the Free tier". It names a time to try again as well, and
 * at that time the answer is the same.
 */
export const isNotInPlan = (message: string): boolean =>
  /\bquota\b[^]{0,600}?\blimit: 0\b(?!\.\d)/iu.test(message);

/** The message of a refusal for a limit that passes; undefined for every other error. */
function refusalText(entry: object): string | undefined {
  const message = ownField(entry, "message"), status = ownField(entry, "status");
  return typeof message === "string" && isLimitRefusal(message, status) && !isNotInPlan(message) ? message : undefined;
}

/** Set by @omega/core (model-provider-http-error.ts): how much the clock of the server that answered is ahead of this computer's. */
const CLOCK_AHEAD = Symbol.for("omega.model-error.clock-ahead");
export function clockAheadMs(error: unknown): number {
  let entry = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const ahead = (entry as { [CLOCK_AHEAD]?: unknown })[CLOCK_AHEAD];
    if (typeof ahead === "number") return ahead;
    entry = (entry as { cause?: unknown }).cause;
  }
  return 0;
}

/** The wait that the body of a refusal names, when it is a refusal for a limit. */
function waitInAnswer(entry: object, now: number): number | undefined {
  const message = refusalText(entry);
  if (message === undefined) return undefined;
  const clock = now + clockAheadMs(entry);
  const end = limitEndIn(answerBody(message), clock) ?? endInWords(message, clock);
  return end === undefined || end <= clock ? undefined : end - clock;
}

const isLimitRefusal = (message: string, status: unknown): boolean =>
  status === 429 ||
  status === 402 ||
  (status === undefined || status === 400
    ? /\b(?:402|429)\b|usage_limit_reached|reached your (?:specified )?(?:workspace )?API usage limits/iu.test(
        message,
      )
    : false);

/** The JSON that the provider answered with, from the message of its error; words may stand before and after it. */
export function answerBody(message: string): unknown {
  const [start, end] = [message.indexOf("{"), message.lastIndexOf("}")];
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(message.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** When a limit ends, from the fields and the one sentence in which providers say so in the body of an answer. */
export function limitEndIn(body: unknown, now: number): number | undefined {
  let end: number | undefined;
  const visit = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > 8) return;
    for (const [key, child] of Object.entries(value)) {
      end ??= endIn(key.toLowerCase().replace(/[- ]/gu, "_"), child, now);
      if (end !== undefined) return;
      visit(child, depth + 1);
    }
  };
  visit(body, 0);
  return end !== undefined && end <= now + LONGEST_LIMIT_MS ? end : undefined;
}
const LONGEST_LIMIT_MS = 366 * 86_400_000;

function endIn(name: string, value: unknown, now: number): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  const number = /^\d{1,16}(?:\.\d{1,9})?$/u.test(text) ? Number(text) : undefined;
  switch (name) {
    case "resets_in_seconds":
    case "reset_in_seconds":
    case "retry_after":
      return number === undefined ? undefined : now + number * 1_000;
    case "retrydelay": {
      // Google's duration: `70236s`.
      const seconds = /^(\d{1,9}(?:\.\d{1,9})?)s$/u.exec(text)?.[1];
      return seconds === undefined ? undefined : now + Number(seconds) * 1_000;
    }
    case "resets_at":
    case "reset_at":
    case "reset":
    case "x_ratelimit_reset":
      return number === undefined ? validDate(text) : unixMs(number);
    case "message": {
      // Anthropic's month and a spending limit of one's own name the end only here.
      const said = /regain access on (\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) UTC/u.exec(text);
      return said === null ? undefined : validDate(`${said[1]}T${said[2]}:00Z`);
    }
    default:
      return undefined;
  }
}

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * `Please try again in 7m12s`, Google's `Please retry in 9h54m3.2s`: the end in the provider's own words, which are about the limit that refused. Only one that is
 * further away than a retry waits: a shorter one needs no words.
 */
export function endInWords(message: string, now: number): number | undefined {
  if (isNotInPlan(message)) return undefined;
  const [, verb, said] = /\b(try again|retry) in ((?:\s*(?:and )?\d+(?:\.\d+)?\s?[a-z]+){1,5})/iu.exec(message) ?? [];
  if (said === undefined) return undefined;
  let wait = 0;
  for (const [, count, unit] of said.matchAll(/(\d+(?:\.\d+)?)\s?([a-z]+)/giu)) {
    const ms = UNIT_MS[/^(?:ms|milli)/iu.test(unit!) ? "ms" : unit![0]!.toLowerCase()];
    if (
      ms === undefined ||
      !/^(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/iu.test(
        unit!,
      )
    )
      return undefined;
    wait += Number(count) * ms;
  }
  // Google names the wait for a limit of the minute as well, and that one can be a little longer than a minute.
  const least = verb?.toLowerCase() === "retry" ? RATE_LIMIT_WAIT_MS : LONGEST_NAMED_WAIT_MS;
  return wait > least && wait <= LONGEST_LIMIT_MS ? now + wait : undefined;
}

/** Unix seconds or milliseconds; a smaller number names no moment. */
const unixMs = (value: number): number | undefined =>
  value < 1_000_000_000 ? undefined : value < 100_000_000_000 ? value * 1_000 : value;
/** A whole date with its time, as RFC 3339 or an HTTP header writes it. One that names no zone is in UTC, never in the zone of this computer. */
function validDate(text: string): number | undefined {
  const parts =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?) ?(Z|UTC|GMT|[+-]\d{2}:?\d{2})?$/iu.exec(
      text,
    );
  const isHttp = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(text);
  if (parts === null && !isHttp) return undefined;
  const zone =
    parts?.[3] === undefined || /^[a-z]/iu.test(parts[3])
      ? "Z"
      : parts[3].replace(/^(...)(..)$/u, "$1:$2");
  const at = Date.parse(parts === null ? text : `${parts[1]}T${parts[2]}${zone}`);
  return Number.isFinite(at) ? at : undefined;
}
