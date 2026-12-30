import type { ModelRequest } from "@omega/core";
import {
  DEFAULT_MODEL_TRANSPORT_RETRY_POLICY,
  isModelTransportFinal,
  isModelTransportRetriesExhausted,
  modelRequestDispatchState,
  isTransientModelError,
  modelRetryDelayMs,
  modelRetryEnabled,
  namedModelRetries
} from "@omega/core";
import { isModelUnavailableError } from "./model-unavailable-error.js";
import { valueAfter } from "./utils.js";

/** The TUI uses the core transport default unless the user explicitly overrides it. */
export const DEFAULT_CHAT_MAX_RETRIES = DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxRetries;
export const CHAT_RETRY_DELAY_CAP_MS = DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs;
/** Keep an opt-in retry window bounded even when a caller passes an unexpectedly large value. */
export const MAX_CHAT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

export function resolveMaxRetries(args: readonly string[], env: NodeJS.ProcessEnv): number {
  return resolveExplicitMaxRetries(args, env) ?? DEFAULT_CHAT_MAX_RETRIES;
}

/**
 * Undefined means the user did not select a retry count, so core defaults must apply. `OMEGA_MODEL_RETRY=off` selects 0,
 * whatever number a flag gives: each request is sent once.
 */
export function resolveExplicitMaxRetries(args: readonly string[], env: NodeJS.ProcessEnv): number | undefined {
  if (!modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) return 0;
  const raw = valueAfter(args, "--max-retries");
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** Resolve the opt-in post-budget retry window, expressed in seconds on the CLI. */
export function resolveRetryWindowMs(args: readonly string[], env: NodeJS.ProcessEnv): number {
  const given = resolveExplicitRetryWindowMs(args) ?? 0;
  return modelRetryEnabled(env.OMEGA_MODEL_RETRY, true) ? given : 0;
}

/** Undefined means the user did not select a retry window. Zero explicitly disables it. */
export function resolveExplicitRetryWindowMs(args: readonly string[]): number | undefined {
  const raw = valueAfter(args, "--retry-window");
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error("--retry-window must be a non-negative finite number of seconds.");
  }
  return Math.min(MAX_CHAT_RETRY_WINDOW_MS, Math.floor(seconds * 1000));
}

/** The `retry` option of a core model provider. */
export interface ModelRetryOption {
  readonly retry?: false | ModelRetryOptions;
}

/**
 * `maxRetries` as the `retry` option of a core model provider. Undefined leaves the provider's own default;
 * 0, or `OMEGA_MODEL_RETRY=off`, turns its retry off. An account whose plan is used up is asked once. `waits`: told of
 * each wait, where another layer hides them (inner-waits.ts).
 */
export function modelRetryOption(maxRetries: number | undefined, env: NodeJS.ProcessEnv, waits: Pick<ModelRetryOptions, "onRetry" | "onRetryResume"> = {}): ModelRetryOption {
  if (maxRetries === 0 || !modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) return maxRetries === undefined ? {} : { retry: false };
  return { retry: withModelMaxRetryAfterFromEnv(exceptUsedUpPlan({ sleep: waitBetweenTries, ...waits, ...(maxRetries === undefined ? { rateLimitBackoff: RATE_LIMIT_BACKOFF } : namedModelRetries(maxRetries)) }), env) };
}

export function retryDelayMs(attempt: number): number {
  return modelRetryDelayMs(
    Math.max(0, attempt - 1),
    DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.baseDelayMs,
    DEFAULT_MODEL_TRANSPORT_RETRY_POLICY.maxDelayMs
  );
}

export function isTransientChatError(error: unknown): boolean {
  return classifyTransientChatError(error, false);
}

/**
 * Classify a transport-final error for the bounded turn retry window. A final marker is normally
 * an outer-loop veto, but a wrapper that spent a retry has already consumed its own budget and may
 * safely be given one fresh, trace-free turn pass. Replay-forbidden and non-transient errors still
 * fail closed.
 */
export function isTransientChatErrorForRetryWindow(error: unknown): boolean {
  return classifyTransientChatError(error, true);
}

function classifyTransientChatError(error: unknown, allowExhaustedFinal: boolean): boolean {
  if (allowExhaustedFinal) {
    // A request with captured gateway authority may already have reached the provider. The
    // bounded turn retry is only safe when that authority explicitly proves it did not dispatch.
    const dispatched = modelRequestDispatchState(error);
    if (dispatched === true || dispatched === "unknown") return false;
  }
  if (isModelTransportFinal(error) && !(allowExhaustedFinal && (isModelTransportRetriesExhausted(error) || isRefusedForThePlan(error)))) return false;
  const chain = errorCauseChain(error);
  // A model the account cannot use fails the same way on every attempt, even behind a 503 status.
  if (chain.some((entry) => isModelUnavailableError(typeof entry === "string" ? entry : entry instanceof Error ? entry.message : "")) || lacksModelInPlan(error)) return false;
  // Nor does an account without credit or quota get any back by waiting. So `--retry-window` does not wait for one.
  if (chain.some(isSpentAccount) || (!allowExhaustedFinal && (isPlanUsedUp(error) || chain.some((entry) => entry instanceof Error && isHeldOpen(entry.message))))) return false; // held open: it would stand at the end of the queue once more
  if (chain.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const metadata = entry as TransportErrorMetadata;
    return metadata.replaySafe === false || metadata.phase === "stream";
  })) {
    return false;
  }

  const typedRetryability = chain.find((entry) =>
    typeof entry === "object"
    && entry !== null
    && typeof (entry as TransportErrorMetadata).retryable === "boolean"
  ) as TransportErrorMetadata | undefined;
  if (typeof typedRetryability?.retryable === "boolean") {
    // Abort semantics remain authoritative even when a transport wrapper is malformed.
    if (chain.some((entry) => isAbortShape(entry))) return false;
    return typedRetryability.retryable;
  }
  return isTransientModelError(error);
}

interface TransportErrorMetadata {
  readonly phase?: unknown;
  readonly replaySafe?: unknown;
  readonly retryable?: unknown;
  readonly cause?: unknown;
}

function errorCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 5 && !seen.has(current)) {
    chain.push(current);
    seen.add(current);
    current = typeof current === "object" ? (current as TransportErrorMetadata).cause : undefined;
  }
  return chain;
}

function isAbortShape(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError"
    || record.code === "ABORT_ERR"
    || record.code === "ERR_ABORTED"
    || record.code === "UND_ERR_ABORTED";
}

/** The longest wait of a refused request that a retry waits out, as in core's retry wrapper. */
const SHORT_WAIT_MS = 60_000; /** Longer where the person let a retry wait longer: such a limit is waited out, so it is no used-up plan. */ const waitedOutMs = (): number => Math.max(SHORT_WAIT_MS, resolveModelMaxRetryAfterMs(undefined, process.env[MODEL_MAX_RETRY_AFTER_ENV]));
/**
 * True when the plan of the account, or a limit of it, is used up until it resets, so asking again at once cannot help. A
 * limit that is counted by the minute, or for which the provider names a wait of a minute at the most, passes by itself: a
 * rate limit. One that lasts longer than a retry waits is used up.
 */
export function isPlanUsedUp(error: unknown): boolean {
  const chain = errorCauseChain(error).filter((entry): entry is Error => entry instanceof Error);
  if (modelErrorHttpStatus(error) === 429 && usedUpMs(error, undefined, waitedOutMs()) > 0) return true;
  return chain.some((entry) => isUsageLimitError(entry.message)) && !chain.some(passesByItself);
}

function passesByItself(error: Error): boolean {
  if (countsByTheMinute(error.message)) return true;
  const { retryAfterMs } = error as { retryAfterMs?: unknown };
  // ChatGPT names the wait in its answer, not in a header.
  const wait = typeof retryAfterMs === "number" ? retryAfterMs : namedWaitMs(error);
  return (wait > 0 || retryAfterMs === 0) && wait <= waitedOutMs();
}

/** A plan that is used up is asked once, so no retry was spent. It resets by itself, and `--retry-window` can wait for that. */
function isRefusedForThePlan(error: unknown): boolean {
  return modelErrorHttpStatus(error) === 429 && isPlanUsedUp(error);
}

/** `options` of a retry wrapper that asks an account whose plan is used up only once. */
export function exceptUsedUpPlan(options: ModelRetryOptions): ModelRetryOptions {
  const passes = options.isTransient ?? isTransientModelError;
  return { ...options, isTransient: (error) => !isPlanUsedUp(error) && !lacksModelInPlan(error) && passes(error) };
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { MODEL_MAX_RETRY_AFTER_ENV, modelErrorHttpStatus, resolveModelMaxRetryAfterMs, withModelMaxRetryAfterFromEnv, type ModelRetryOptions } from "@omega/core"; import { waitBetweenTries } from "./inner-waits.js";
import { isSpentAccount } from "../providers/quota-failover.js"; import { isHeldOpen } from "./held-open-words.js";
import { countsByTheMinute, isNotInPlan, isUsageLimitError, namedWaitMs, RATE_LIMIT_WAIT_MS, usedUpMs } from "./usage-limit-error.js"; // not from auth-error-hint.ts, which would load the full screen into every command

/**
 * How long a model call waits for a rate limit to pass: longer than the minute that most of them count. Not when the user
 * named the number of tries: that number then holds. And not for a plan that is used up or an account without credit,
 * which gets nothing back in that time, nor for a call {@link BESIDE_THE_WORK}.
 */
export { RATE_LIMIT_WAIT_MS };
/**
 * The agents of the chat's own calls beside the work: a look at the answer or at the state of the turn, and a summary of
 * the chat. The work is done or goes on without them, and no line tells of their waits, so they keep to the usual tries.
 */
const BESIDE_THE_WORK: ReadonlySet<string> = new Set(["chat-model-skeptic-verifier", "chat-finding-kind", "chat-metacognition-monitor", "chat-forage-relevance", "chat-compaction"]);
export const RATE_LIMIT_BACKOFF = {
  totalMs: ({ error, request }: { readonly error: unknown; readonly request: ModelRequest }): number =>
    BESIDE_THE_WORK.has(request.agent.id) || isPlanUsedUp(error) || lacksModelInPlan(error) || errorCauseChain(error).some(isSpentAccount) ? 0 : RATE_LIMIT_WAIT_MS
};

/** Whether the plan of the key does not have the model that was asked ({@link isNotInPlan}). */
export const lacksModelInPlan = (error: unknown): boolean =>
  errorCauseChain(error).some((entry) => entry instanceof Error && isNotInPlan(entry.message));

/** The first wait of a run that is parked because its provider is away, and the longest one. */
const PARK_BASE_MS = 500;
export const PARK_LONGEST_WAIT_MS = 5 * 60_000;
/** The wait before probe `probe` (from 1) of a parked run: half a second, 1 s, 2 s, 4 s, up to five minutes. So a short time given with `--retry-window` is used, and a long one does not ask thousands of times. */
export function parkDelayMs(probe: number): number {
  return Math.min(PARK_LONGEST_WAIT_MS, PARK_BASE_MS * 2 ** Math.min(16, Math.max(0, probe - 1)));
}

/**
 * Whether the provider is away: its server fails, is overloaded or limits the rate, or it cannot be reached. Waiting helps
 * then. It does not after a stop, for a key that is refused, an account without credit, a model it does not have, or a
 * request it does not take. In contrast to {@link isTransientChatErrorForRetryWindow} this also says yes when the answer
 * had begun: the caller goes on from what is settled, and does not send the same request again.
 */
export function isProviderOutage(error: unknown): boolean {
  const chain = errorCauseChain(error);
  if (chain.some(isAbortShape) || chain.some(isSpentAccount) || lacksModelInPlan(error)
    || chain.some((entry) => entry instanceof Error && (entry.name === "TurnRetryWindowExpiredError" || isModelUnavailableError(entry.message)))) return false;
  const status = modelErrorHttpStatus(error);
  if (status !== undefined) return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
  return modelStreamStalledEnvelopeOf(error) !== undefined || chain.some((entry) => isTransientModelError(entry));
}

/** Whether the request that failed may have been sent and paid for: it is then not sent a second time as it is. */
export function mayHaveBeenDispatched(error: unknown): boolean {
  const state = modelRequestDispatchState(error);
  return state === true || state === "unknown";
}
import { modelStreamStalledEnvelopeOf } from "@omega/core";
