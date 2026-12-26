/**
 * The error a model provider throws for a non-2xx HTTP answer. The message is the one providers have
 * always thrown (`Model provider <id> failed: <status> <body>`), so the vendor's own words reach the
 * user; `status`, `retryAfterMs` and `refused` are what `createRetryingModelProvider` reads to decide
 * whether to try again and how long to wait.
 */

import { parseGatewayAdmissionRefusal, readGatewayAdmissionRefusal, type GatewayAdmissionRefusal } from "./gateway-admission-refusal.js";
export type { GatewayAdmissionRefusal } from "./gateway-admission-refusal.js";
import { oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence, type OneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

/**
 * Statuses where the vendor did no work, so sending the request again cannot run it twice: 408 (timed out
 * waiting for the request), 409 (conflict), 429 (rate limited), the gateway statuses 502, 503 and 504, and 529
 * (Anthropic's `overloaded_error`: "The API is temporarily overloaded").
 * A 500 is not in the list: the server itself failed and may have started the work.
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status === 502 || status === 503 || status === 504 || status === 529;
}

/** A 429 that waiting cannot cure: the account is out of quota or credit, not briefly over a rate. */
const SPENT_QUOTA = /insufficient[_ ]quota|out of credits?|insufficient (?:credits?|balance|funds)|can only afford|payment required|credit balance is too low|billing[_ ](?:hard[_ ]limit|not[_ ]active)|exceeded[_ ]current[_ ]quota|used all available credits|monthly spending limit|enforced_spend_limit_reached|reached your (?:specified (?:workspace )?)?API usage limits/i;
/** Gemini says this of its limit per minute too: with a wait of at most five minutes and no day named, it passes. */
const UNCLEAR_QUOTA = /exceeded your current quota|plan and billing/i;
const PER_DAY = /per[ _-]?(?:day|week|month)/i;
const SHORT_WAIT_MS = 5 * 60 * 1000;
function isSpentQuota(message: string, retryAfterMs: number | undefined): boolean {
  if (SPENT_QUOTA.test(message)) return true;
  const passes = retryAfterMs !== undefined && retryAfterMs <= SHORT_WAIT_MS && !PER_DAY.test(message);
  return UNCLEAR_QUOTA.test(message) && !passes;
}

/** Header-derived dispatch state. A missing field on an explicit metadata object is unknown. */
export interface ModelProviderDispatchMetadata {
  readonly dispatched: true | false | "unknown";
}

/** Value-free allowance evidence captured from provider response headers. */
export interface ModelProviderRateLimitMetadata {
  readonly limitRequests?: number;
  readonly remainingRequests?: number;
  readonly limitTokens?: number;
  readonly remainingTokens?: number;
  readonly resetAtMs?: number;
}

/** A model provider's non-2xx answer. */
export class ModelProviderHttpError extends Error {
  /**
   * True when the vendor refused the request before doing any work (408, 409, 502, 503, 504, 529, or a 429 that
   * is not a spent quota), so sending it again duplicates nothing. It is NOT `replaySafe`: a bare
   * `createRetryingModelProvider` still resends nothing until you opt in with `isAdditionalReplaySafe`
   * (pass {@link isRefusedModelRequest}); `createProviderFromModel` does that for you.
   */
  readonly refused: boolean;
  /** Captured response-header evidence, never decoded from a response body. Absent on legacy generic errors. */
  declare readonly metadata?: ModelProviderDispatchMetadata;
  /** Present only for a validated, value-free gateway admission refusal. */
  declare readonly admissionRefusal?: GatewayAdmissionRefusal;
  /** Present only for a captured one-key response; never inferred from body metadata or generic provider headers. */
  declare readonly gatewayEvidence?: OneKeyGatewayEvidence;
  /** Value-free allowance/reset evidence captured from provider response headers. */
  declare readonly rateLimit?: ModelProviderRateLimitMetadata;
  constructor(
    message: string,
    readonly status: number,
    /** How long the vendor asked the caller to wait, from `Retry-After` or its rate-limit reset headers. */
    readonly retryAfterMs?: number,
    /** The vendor's error-type header (`x-amzn-errortype`), when it sends one. */
    readonly errorType?: string,
    /** Typed identity decoded from the HTTP body, never inferred from the message. */
    admissionRefusal?: GatewayAdmissionRefusal,
    gatewayEvidence?: OneKeyGatewayEvidence,
    dispatchMetadata?: ModelProviderDispatchMetadata,
    rateLimit?: ModelProviderRateLimitMetadata
  ) {
    super(message);
    withOneKeyGatewayEvidence(this, gatewayEvidence);
    if (rateLimit !== undefined) this.rateLimit = Object.freeze({ ...rateLimit });
    const dispatched = gatewayEvidence?.dispatched ?? dispatchMetadata?.dispatched;
    if (dispatched !== undefined) {
      Object.defineProperty(this, "metadata", {
        value: Object.freeze({ dispatched: dispatched === true ? true : dispatched === false ? false : "unknown" }),
        enumerable: true
      });
    }
    const identity = readGatewayAdmissionRefusal(admissionRefusal);
    if (identity !== undefined && identity.httpStatus === status) this.admissionRefusal = Object.freeze(identity);
    this.refused = isRetryableHttpStatus(status) && !(status === 429 && isSpentQuota(message, retryAfterMs));
  }
}

/**
 * Read captured gateway evidence or typed HTTP metadata, including causal/aggregate wrappers.
 * True dominates unknown, which dominates false. No body or message is inspected. Undefined
 * means no dispatch surface: legacy generic providers retain their existing refusal policy.
 * `gatewayOnly` restricts the read to captured one-key evidence, for the one-key failover predicate;
 * generic HTTP metadata alone must not acquire gateway authority. The default is unchanged.
 */
export function modelRequestDispatchState(error: unknown, gatewayOnly = false): true | false | "unknown" | undefined {
  const pending: unknown[] = [error];
  const seen = new WeakSet<object>();
  let observed: false | "unknown" | undefined;
  let visited = 0;
  while (pending.length > 0 && visited++ < 32) {
    const entry = pending.shift();
    if (entry === null || (typeof entry !== "object" && typeof entry !== "function")) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    try {
      let dispatched = oneKeyGatewayEvidenceOf(entry)?.dispatched;
      if (!gatewayOnly && dispatched === undefined && entry instanceof ModelProviderHttpError) {
        const metadata = entry.metadata;
        if (metadata !== undefined) {
          dispatched = metadata?.dispatched === true ? true : metadata?.dispatched === false ? false : "unknown";
        }
      }
      if (dispatched === true) return true;
      if (dispatched === "unknown") observed = "unknown";
      else if (dispatched === false && observed === undefined) observed = false;
      const cause = (entry as { cause?: unknown }).cause;
      if (cause !== undefined) pending.push(cause);
      const errors = (entry as { errors?: unknown }).errors;
      if (Array.isArray(errors)) {
        if (errors.length > 32) return "unknown";
        pending.push(...errors);
      }
    } catch {
      return "unknown";
    }
  }
  return pending.length > 0 ? "unknown" : observed;
}

/** A retryable refusal is replayable only when explicit dispatch evidence does not contradict it. */
export function isRefusedModelRequest(error: unknown): boolean {
  const dispatched = modelRequestDispatchState(error);
  return error instanceof ModelProviderHttpError && error.refused && (dispatched === undefined || dispatched === false);
}

/**
 * Builds the error for a non-2xx `response`, reading its body once. `detail` goes between status and body. `mask` is a
 * route's own: it goes first, because it knows longer values that hold the key.
 */
export async function modelProviderHttpError(providerId: string, response: Response, detail = "", mask?: (text: string) => string): Promise<ModelProviderHttpError> {
  const gatewayEvidence = oneKeyGatewayEvidenceOf(response);
  // The Core-built gateway fetch wrapper captures this response before body consumption. Its
  // per-response snapshot is the transport provenance: a direct vendor's identically named header
  // is ignored. Never infer authority from providerId, body metadata, or a request-id string.
  let bodyCut = false; const body = maskSentBearerTokens(await response.text().catch(() => { bodyCut = true; return ""; })); // a reply that quotes a Vertex bearer token shows it masked (vertex-token-guard.ts)
  const retryAfterMs = retryAfterMsFromHeaders(response.headers);
  const errorType = response.headers.get("x-amzn-errortype")?.split(":")[0] || undefined;
  const rateLimit = modelProviderRateLimitFromHeaders(response.headers, Date.now(), retryAfterMs);
  // The status, the wait and the class come from the body as it is; only what is shown is masked.
  return withMaskedText(withNamedWait(response.headers, withAnswerBodyCut(bodyCut, new ModelProviderHttpError(
    `Model provider ${providerId} failed: ${response.status} ${detail}${errorMessageBody(maskErrorBody(response, (text) => maskSentHeaders(response, mask?.(text) ?? text)), body)}${usedUpPlanNote(response)}`,
    response.status,
    retryAfterMs,
    errorType,
    parseGatewayAdmissionRefusal(response.status, body),
    gatewayEvidence,
    undefined,
    rateLimit
  ))), (text) => maskSentHeaders(response, mask?.(text) ?? text));
}

/** `error` with what it shows of the server's words masked. A mask that refuses withholds the words, and nothing else. */
function withMaskedText(error: ModelProviderHttpError, mask: (text: string) => string): ModelProviderHttpError {
  const masked = (text: string, withheld: string): string => {
    try {
      return mask(text);
    } catch {
      return withheld;
    }
  };
  const withheld = `Model provider failed: ${error.status} [diagnostic withheld].`;
  error.message = masked(error.message, withheld);
  if (error.stack !== undefined) error.stack = masked(error.stack, withheld);
  if (error.errorType !== undefined) Object.defineProperty(error, "errorType", { value: masked(error.errorType, "[withheld]") });
  // `capRef` is free text of the body.
  const refusal = error.admissionRefusal;
  if (refusal !== undefined) {
    const capRef = masked(refusal.capRef, "[withheld]");
    Object.defineProperty(error, "admissionRefusal", { value: Object.freeze({ ...refusal, capRef }) });
  }
  return error;
}

/**
 * The wait a vendor asks for, in ms: `retry-after-ms`, then `retry-after` (seconds or an HTTP date), then
 * the smallest of the `x-ratelimit-reset-*` durations (`20ms`, `7.66s`, `2m59.5s`, `1h2m`). Undefined if none.
 */
export function retryAfterMsFromHeaders(headers: Headers, now: number = answerClock(headers)): number | undefined {
  const msHeader = headers.get("retry-after-ms");
  const ms = Number(msHeader);
  if (msHeader !== null && msHeader.trim() !== "" && Number.isFinite(ms) && ms >= 0) return ms;
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    // A number is seconds; a negative one is junk, not a year for Date.parse to read.
    if (retryAfter.trim() !== "" && Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const resets: number[] = [];
  headers.forEach((value, name) => {
    if (!name.toLowerCase().startsWith("x-ratelimit-reset")) return;
    const ms = durationMs(value);
    if (ms !== undefined) resets.push(ms);
  });
  // Which limit tripped is unknown, so wait for the soonest reset: if that was not the one, the next 429 asks again.
  return resets.length > 0 ? Math.min(...resets) : limitEndWaitMs(headers, now);
}

/** Capture only numeric allowance headers and reset timestamps; response bodies remain untrusted text. */
export function modelProviderRateLimitFromHeaders(
  headers: Headers,
  now: number = Date.now(),
  retryAfterMs: number | undefined = retryAfterMsFromHeaders(headers, answerClock(headers, now))
): ModelProviderRateLimitMetadata | undefined {
  const numberHeader = (names: readonly string[]): number | undefined => {
    for (const name of names) {
      const value = headers.get(name);
      if (value === null || value.trim() === "") continue;
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return undefined;
  };
  const limitRequests = numberHeader([
    "x-ratelimit-limit-requests",
    "anthropic-ratelimit-requests-limit",
    "x-ratelimit-limit"
  ]);
  const remainingRequests = numberHeader([
    "x-ratelimit-remaining-requests",
    "anthropic-ratelimit-requests-remaining",
    "x-ratelimit-remaining"
  ]);
  const limitTokens = numberHeader([
    "x-ratelimit-limit-tokens",
    "anthropic-ratelimit-tokens-limit"
  ]);
  const remainingTokens = numberHeader([
    "x-ratelimit-remaining-tokens",
    "anthropic-ratelimit-tokens-remaining"
  ]);
  const resetAtMs = resetAtMsFromHeaders(headers, now, retryAfterMs);
  if (limitRequests === undefined && remainingRequests === undefined && limitTokens === undefined && remainingTokens === undefined && resetAtMs === undefined) {
    return undefined;
  }
  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {})
  };
}

function resetAtMsFromHeaders(headers: Headers, now: number, retryAfterMs: number | undefined): number | undefined {
  const ahead = answerClock(headers, now) - now;
  for (const name of [
    "anthropic-ratelimit-requests-reset",
    "anthropic-ratelimit-tokens-reset",
    "x-ratelimit-reset-at",
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens"
  ]) {
    const value = headers.get(name);
    if (value === null || value.trim() === "") continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds > 10_000_000_000 ? seconds - ahead : now + seconds * 1000;
    const duration = durationMs(value);
    if (duration !== undefined) return now + duration;
    const date = Date.parse(value);
    if (Number.isFinite(date)) return date - ahead;
  }
  return retryAfterMs !== undefined ? now + retryAfterMs : undefined;
}

function durationMs(value: string): number | undefined {
  const text = value.trim();
  if (!/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/.test(text)) return undefined;
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    total += Number(amount) * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000);
  }
  return Math.round(total);
}

/** Rebuild only an owned HTTP root; diagnostic rejection must not erase its value-free classifiers (registered into one-key-gateway-evidence.ts). */
function withheldGatewayHttpError(error: unknown, evidence: OneKeyGatewayEvidence): ModelProviderHttpError | undefined {
  try {
    if (oneKeyGatewayEvidenceOf(error) !== evidence || !(error instanceof ModelProviderHttpError)) return undefined;
    // Dropping a stronger causal dispatch veto must never turn this root into a replayable refusal.
    // Such compound failures retain the existing generic fail-closed fallback instead.
    if (modelRequestDispatchState(error) !== evidence.dispatched) return undefined;
    const status = ownField(error, "status");
    const refused = ownField(error, "refused");
    const retryAfterMs = ownField(error, "retryAfterMs");
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599
      || typeof refused !== "boolean") return undefined;
    const clean = new ModelProviderHttpError(
      "Gateway response diagnostic withheld.", status,
      typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? retryAfterMs : undefined,
      undefined, undefined, evidence
    );
    // In particular, do not recompute a quota-related 429 refusal from the replacement message.
    Object.defineProperty(clean, "refused", { value: refused, enumerable: true });
    // Never copy the old stack, cause, header strings, admission payload or arbitrary fields.
    return clean;
  } catch {
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { registerWithheldGatewayHttpError } from "./one-key-gateway-evidence.js";
import { ownField, regExpTest } from "./own-fields.js";
import { maskSentBearerTokens } from "./vertex-token-guard.js";
import { maskSentHeaders } from "./sent-key-mask.js";
import { markModelHttpAnswerBodyCut } from "./model-gateway-error-resend.js";
import { answerClock, errorMessageBody, maskErrorBody } from "./provider-error-body.js";

// After the imports it reads: compiled to CommonJS, an import runs where it stands (scripts/check-late-imports.mjs).
registerWithheldGatewayHttpError(withheldGatewayHttpError);

/** Marks the error for an answer whose body failed while it was read (a reset mid-body): it was not received whole. */
function withAnswerBodyCut(cut: boolean, error: ModelProviderHttpError): ModelProviderHttpError {
  if (cut) markModelHttpAnswerBodyCut(error);
  return error;
}

/**
 * Notes the wait on the error when `Retry-After` itself named it. `retryAfterMs` can also be the soonest reset of several
 * limits, which is good enough to try again and not a time to tell a person. The CLI reads it (chat/asked-wait.ts).
 */
function withNamedWait(headers: Headers, error: ModelProviderHttpError): ModelProviderHttpError {
  const named = new Headers();
  for (const name of ["retry-after-ms", "retry-after"]) {
    const value = headers.get(name);
    if (value !== null) named.set(name, value);
  }
  const now = Date.now();
  const clock = answerClock(headers, now);
  // For the moments that stand only in the body: the CLI reads them (chat/asked-wait.ts).
  if (clock !== now) Object.defineProperty(error, Symbol.for("omega.model-error.clock-ahead"), { value: clock - now });
  const end = limitEndWaitMs(headers, clock);
  const asked = retryAfterMsFromHeaders(named, clock);
  // A used-up plan can ask for a short wait too, and is still used up after it.
  const value = asked === undefined ? end : isUsedUpClaudePlan(headers) ? Math.max(asked, end ?? 0) : asked;
  if (value !== undefined && value <= LONGEST_LIMIT_MS) Object.defineProperty(error, Symbol.for("omega.model-error.named-wait"), { value });
  return error;
}

const isUsedUpClaudePlan = (headers: Headers): boolean => regExpTest(/^\s*rejected\s*$/iu, headers.get("anthropic-ratelimit-unified-status") ?? "");

/**
 * The wait until a used-up limit ends, for the headers that name a moment and not a wait: `anthropic-ratelimit-unified-reset`
 * of a Claude plan (Unix seconds), and `x-ratelimit-reset` when nothing is left (Unix milliseconds at OpenRouter, seconds
 * elsewhere). Undefined for a moment that is over or more than a year away.
 */
function limitEndWaitMs(headers: Headers, now: number): number | undefined {
  const moment = isUsedUpClaudePlan(headers) ? headers.get("anthropic-ratelimit-unified-reset")
    : headers.get("x-ratelimit-remaining")?.trim() === "0" ? headers.get("x-ratelimit-reset") : null;
  const unix = moment === null || moment.trim() === "" ? Number.NaN : Number(moment);
  const wait = (unix < 100_000_000_000 ? unix * 1000 : unix) - now;
  return wait > 0 && wait <= LONGEST_LIMIT_MS ? Math.ceil(wait) : undefined;
}

/** A wait that is longer than a year is no wait that anybody meant. */
const LONGEST_LIMIT_MS = 366 * 86_400_000;

/**
 * Said after the body of a 429 when only a header tells that the plan of the account is used up: the body of a Claude plan
 * reads like a limit per minute, and GitHub Copilot's is no more than `quota exceeded`. The CLI reads the words
 * (chat/usage-limit-error.ts). A Claude plan can also be used up for one kind of model alone.
 */
function usedUpPlanNote(response: Response): string {
  const { status, headers } = response;
  if (status !== 429) return "";
  if (!isUsedUpClaudePlan(headers)) return headers.get("x-ratelimit-exceeded")?.trim().toLowerCase() === "quota_exceeded" ? " Plan usage limit reached." : "";
  const isForOneKind = /^seven_day_(?:opus|sonnet)$/.test(headers.get("anthropic-ratelimit-unified-representative-claim")?.trim() ?? "");
  return isForOneKind ? " Plan usage limit reached for this model." : " Plan usage limit reached.";
}
