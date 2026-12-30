/**
 * Bounded auto-retry for the TUI turn path.
 *
 * Pure retry loop around a single turn run. Classification (transient vs fatal) and the backoff
 * curve are REUSED from `../retry-policy.js` — this module adds only what the TUI needs on top:
 *  - an abortable wait (Esc/Ctrl-C aborts the retry wait instantly via the turn's AbortSignal),
 *  - a plain-words reason + HUD status line (`↻ retrying 1/2 — rate limited, waiting 1.2s`) —
 *    the narration lives in the status row ONLY, never the transcript,
 *  - a caller-supplied `attemptLeftNoTrace` guard: a retry re-runs the WHOLE turn, so it is only
 *    safe while the failed attempt left no trace (no streamed text, no executed tools). Anything
 *    else falls through to the caller's classified error copy.
 */
import { isModelTransportFinal, isModelTransportRetriesExhausted } from "@omega/core";
import { isTransientChatError, isTransientChatErrorForRetryWindow, retryDelayMs } from "../retry-policy.js";
import { errorCauseChain, isCodexTransportShape, isModelProviderOperationDeadlineError, providerPause, turnRetryReason, type ReplaySafetyShape } from "../turn-retry-reason.js";
export { isModelProviderOperationDeadlineError, providerPause, turnRetryReason };

/** One retry-wait notification: retry N of M is about to run after `delayMs`. */
export interface TurnRetryWait {
  /** 1-based retry number (retry 1 of `maxRetries`). */
  readonly retry: number;
  readonly maxRetries: number;
  readonly delayMs: number;
  /** Remaining opt-in post-budget retry window, when this is a bounded-window retry. */
  readonly windowRemainingMs?: number;
  /** Plain-words cause for the HUD ("rate limited", "network error", …). */
  readonly reason: string;
  readonly error: unknown;
}

export interface RunTurnWithRetryOptions<T> {
  /** One attempt of the turn (the caller closes over its RunInput + signal). */
  run(): Promise<T>;
  /**
   * Retry-attempt budget after the first POST; <=0 disables retry. Typed inner transport attempts
   * consume this same budget.
   */
  readonly maxRetries: number;
  /** Whether the attempt that just failed is not counted: a vendor refused the key, see typed-retry-count.ts. */
  readonly isFree?: () => boolean;
  /** The turn's abort signal — aborting kills the retry wait instantly and stops further attempts. */
  readonly signal: AbortSignal;
  /**
   * Return false when the failed attempt already produced visible output or side effects
   * (streamed text, executed tools) — the error then falls through instead of retrying.
   */
  attemptLeftNoTrace?(): boolean;
  /** Fired BEFORE the backoff wait — render the HUD status line here. */
  onRetryWait?(wait: TurnRetryWait): void;
  /** Fired after the wait, right before the re-run — restore the working label here. */
  onRetryResume?(wait: TurnRetryWait): void;
  /** Injectable wait for tests; defaults to `abortableSleep`. */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
  /** Injectable classifier for tests; defaults to `isTransientChatError`. */
  isTransient?(error: unknown): boolean;
  /** Injectable backoff for tests; defaults to `retryDelayMs`. */
  delayFor?(retry: number): number;
  /**
   * Opt-in post-budget retry window for trace-free transient failures. The ordinary retry/failover
   * budget is still consumed first; this window never replays a turn that produced output or tools.
   */
  readonly retryWindowMs?: number;
  /** Injectable clock for deterministic retry-window tests. */
  now?(): number;
  /**
   * The recovery hook — resume/failover decision hook. When provided it REPLACES the default
   * transient + no-trace gate: given the failed attempt it decides whether to retry and may
   * perform the side effects a non-trivial recovery needs BEFORE the backoff wait (rebind the
   * provider for a failover, emit the failover/resume receipt), then returns `{ retry }`.
   * The abort + budget guards stay with this loop, so a hook can never overrun `maxRetries` or
   * fight an Esc. Absent ⇒ the default retry behavior (`isTransient(error) && no-trace`).
   */
  planRecovery?(attempt: TurnRetryAttempt): Promise<TurnRecoveryOutcome> | TurnRecoveryOutcome;
}

/** The failed attempt handed to `planRecovery` — enough to decide resume vs failover vs fail. */
export interface TurnRetryAttempt {
  readonly error: unknown;
  /** 1-based number of the retry this failure would trigger (retry `retry` of `maxRetries`). */
  readonly retry: number;
  readonly maxRetries: number;
  /** The default no-trace verdict for this attempt (`attemptLeftNoTrace?.()`, true when absent). */
  readonly attemptLeftNoTrace: boolean;
}

/** What `planRecovery` decided: retry (the loop backs off + re-runs) or not (the error rethrows). */
export interface TurnRecoveryOutcome {
  readonly retry: boolean;
  /** Allow the bounded post-budget retry window when no configured failover remains. */
  readonly retryWindow?: boolean;
}

/** The last trace-free transient error after the opt-in retry window elapsed. */
export class TurnRetryWindowExpiredError extends Error {
  readonly elapsedMs: number;
  readonly lastError: unknown;

  constructor(elapsedMs: number, lastError: unknown) {
    super(`Provider remained unavailable after waiting ${formatDelaySeconds(elapsedMs)}; retry window expired.`, { cause: lastError });
    this.name = "TurnRetryWindowExpiredError";
    this.elapsedMs = Math.max(0, elapsedMs);
    this.lastError = lastError;
  }
}

export function isTurnRetryWindowExpiredError(error: unknown): error is TurnRetryWindowExpiredError {
  return error instanceof TurnRetryWindowExpiredError;
}

/**
 * Run a turn with transient-failure retry. Resolves with the first successful attempt's result;
 * rethrows the last error when the failure is fatal, the attempt left a trace, the signal aborted,
 * or the retry budget/window is exhausted — so the caller's existing classified error copy renders.
 */
export async function runTurnWithRetry<T>(options: RunTurnWithRetryOptions<T>): Promise<T> {
  const isTransient = options.isTransient ?? isTransientChatError;
  const delayFor = options.delayFor ?? retryDelayMs;
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const requestedMaxRetries = Math.floor(options.maxRetries);
  const maxRetries = Number.isFinite(requestedMaxRetries) ? Math.max(0, requestedMaxRetries) : 0;
  const requestedRetryWindowMs = Math.floor(options.retryWindowMs ?? 0);
  const retryWindowMs = Number.isFinite(requestedRetryWindowMs) ? Math.max(0, requestedRetryWindowMs) : 0;
  let attemptSlotsUsed = 0;
  let retryWindowStartedAt: number | undefined;
  let retryWindowAllowed = false, windowProbes = 0;
  while (true) {
    try {
      return await options.run();
    } catch (error) {
      attemptSlotsUsed += options.isFree?.() === true ? 0 : retryAttemptCost(error);
      const retry = attemptSlotsUsed;
      // Abort and replay safety stay with the loop so no recovery hook can replay an accepted
      // provider request or fight an Esc. The post-budget window is admitted below only for a
      // trace-free transient failure and only when the caller explicitly opted into it.
      if (options.signal.aborted || transportReplayForbidden(error)) {
        throw error;
      }
      const noTrace = options.attemptLeftNoTrace === undefined || options.attemptLeftNoTrace();
      let willRetry = false;
      if (retry <= maxRetries) {
        if (options.planRecovery !== undefined) {
          // The recovery hook — the hook owns the resume/failover/re-request choice (and any rebind side effect).
          const outcome = await options.planRecovery({ error, retry, maxRetries, attemptLeftNoTrace: noTrace });
          willRetry = outcome.retry;
          retryWindowAllowed = outcome.retryWindow === true;
        } else {
          // The default retry policy — retry only a transient failure that left no trace.
          willRetry = isTransient(error) && noTrace;
        }
      }
      const retryWindowCandidate = retryWindowMs > 0
        && maxRetries > 0
        && noTrace
        && (isTransientChatErrorForRetryWindow(error) || (!isModelTransportFinal(error) && isTransient(error)))
        && (retry > maxRetries || retryWindowAllowed ||
          (options.planRecovery === undefined && isModelTransportRetriesExhausted(error)));
      if (!willRetry && retryWindowCandidate) {
        const failedAt = now();
        retryWindowStartedAt ??= failedAt;
        const elapsedMs = Math.max(0, failedAt - retryWindowStartedAt);
        const remainingMs = retryWindowMs - elapsedMs;
        if (remainingMs <= 0) {
          throw new TurnRetryWindowExpiredError(elapsedMs, error);
        }
        const wait: TurnRetryWait = {
          retry,
          maxRetries,
          delayMs: Math.min(Math.max(0, options.delayFor?.(retry) ?? parkDelayMs(windowProbes += 1)), remainingMs), // a long outage is not asked every eight seconds
          windowRemainingMs: remainingMs,
          reason: turnRetryReason(error),
          error
        };
        options.onRetryWait?.(wait);
        await sleep(wait.delayMs, options.signal);
        // Esc/Ctrl-C during the wait: stop instantly and surface the original failure.
        if (options.signal.aborted) {
          throw error;
        }
        const afterWaitElapsedMs = Math.max(0, now() - retryWindowStartedAt);
        if (afterWaitElapsedMs >= retryWindowMs) {
          throw new TurnRetryWindowExpiredError(afterWaitElapsedMs, error);
        }
        options.onRetryResume?.(wait);
        continue;
      }
      if (!willRetry) {
        throw error;
      }
      const wait: TurnRetryWait = {
        retry,
        maxRetries,
        delayMs: delayFor(retry),
        reason: turnRetryReason(error),
        error
      };
      options.onRetryWait?.(wait);
      await sleep(wait.delayMs, options.signal);
      // Esc/Ctrl-C during the wait: stop instantly and surface the original failure.
      if (options.signal.aborted) {
        throw error;
      }
      options.onRetryResume?.(wait);
    }
  }
}

/** Count every pre-header POST reported by the typed transport against the outer retry budget. */
export function retryAttemptCost(error: unknown): number {
  if (!isCodexTransportShape(error) || error.phase !== "request") return 1;
  const attempts = typeof error.attempts === "number" ? error.attempts : error.requestAttempts;
  return typeof attempts === "number" && Number.isFinite(attempts)
    ? Math.max(1, Math.floor(attempts))
    : 1;
}

export function transportReplayForbidden(error: unknown): boolean {
  return errorCauseChain(error).some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const metadata = entry as ReplaySafetyShape;
    return metadata.replaySafe === false
      || (isCodexTransportShape(entry) && metadata.phase === "stream");
  });
}

export interface ModelProviderOperationDeadlineRecoveryInput {
  readonly error: unknown;
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  readonly activeEpoch: boolean;
  readonly userAborted: boolean;
}

/** A deadline may continue only from an active, fully settled post-tool checkpoint. */
export function canRecoverModelProviderOperationDeadline(
  input: ModelProviderOperationDeadlineRecoveryInput
): boolean {
  return isModelProviderOperationDeadlineError(input.error)
    && input.activeEpoch
    && !input.userAborted
    && Number.isSafeInteger(input.toolsStarted)
    && Number.isSafeInteger(input.toolsSettled)
    && input.toolsStarted > 0
    && input.toolsSettled === input.toolsStarted;
}

/**
 * May this turn continue from its last SETTLED tool checkpoint instead of dying?
 *
 * The mirror of `canRecoverModelProviderOperationDeadline` above, for the general transport case, and
 * the single place that decision is made — it used to be an inline conjunction in the controller,
 * which is why nobody noticed it excluded the commonest failure of all.
 *
 * `toolsSettled === toolsStarted` is the checkpoint: every tool the model asked for has a result, so
 * a continuation replays no side effect. A tool still in flight is NOT a checkpoint and stays fatal.
 */
export function canContinueFromSettledToolCheckpoint(input: {
  readonly error: unknown;
  readonly toolsStarted: number;
  readonly toolsSettled: number;
  readonly activeEpoch: boolean;
  readonly userAborted: boolean;
}): boolean {
  return input.activeEpoch
    && !input.userAborted
    && Number.isSafeInteger(input.toolsStarted)
    && Number.isSafeInteger(input.toolsSettled)
    && input.toolsSettled > 0
    && input.toolsSettled === input.toolsStarted
    && isPostToolProviderContinuationError(input.error);
}

/**
 * A settled post-tool checkpoint may start a fresh provider continuation after a TRANSPORT failure.
 * This is intentionally separate from `runTurnWithRetry`: replay-forbidden failures must never rerun
 * the failed provider operation, and a continuation is not a rerun.
 *
 * WHY BOTH PHASES. A continuation is a NEW request built from the settled tool results already in
 * the transcript — it is not a replay of the POST that failed, so `replaySafe` (a statement about
 * re-sending THAT request) does not govern it. The predicate used to admit `phase:"stream"` and
 * refuse `phase:"request"`, which is backwards on its own terms: a stream-phase failure means the
 * server ACCEPTED the request and began generating, while a request-phase failure means no response
 * headers ever arrived. If the accepted-and-generating case may be continued from, so may the
 * strictly weaker one.
 *
 * The cost of that inversion, measured on the corpus-10k campaign: nine attempts across six families
 * died with `CodexTransportError … phase=request` ("TLS record integrity failure" — a poisoned pooled
 * HTTP/2 session), destroying 13, 14, 16, 17, 18, 19, 25 and 41 already-settled tool calls. The
 * transport had ALREADY retired the poisoned session and set `preferFreshHttp1`, so the continuation
 * this predicate now permits goes out on a fresh, healthy connection.
 *
 * Borrowed from kimi-code's `stepRetry` domain: its `isRetryableGenerateError` treats every
 * `APIConnectionError` as retryable with no replay analysis at all, and re-enqueues the failed STEP
 * rather than failing the turn ("the retry rides the normal step numbering"). We keep the stricter
 * replay rule for a true rerun and adopt the step-granular survival for the continuation.
 *
 * Semantic rejections (a 4xx the model can never satisfy, an auth failure) are NOT transport failures
 * and are unaffected: they reach here only via `isTransientChatError`, which already refuses them.
 * A user abort is likewise excluded — it never reaches this predicate as a transport shape, and the
 * explicit guard keeps that true if a future wrapper changes.
 */
export function isPostToolProviderContinuationError(error: unknown): boolean {
  if (errorCauseChain(error).some((entry) => isAbortShape(entry))) return false;
  if (isModelProviderOperationDeadlineError(error) || isTransientChatError(error)) return true;
  return errorCauseChain(error).some((entry) => isCodexTransportShape(entry));
}

function isAbortShape(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { readonly name?: unknown; readonly code?: unknown };
  return record.name === "AbortError"
    || record.code === "ABORT_ERR"
    || record.code === "ERR_ABORTED"
    || record.code === "UND_ERR_ABORTED";
}

/** HUD status line for a retry wait: `↻ retrying 1/2 — rate limited, waiting 1.2s`. No count while nothing was counted yet, see {@link RunTurnWithRetryOptions.isFree}. */
export function formatTurnRetryStatus(wait: TurnRetryWait): string {
  const progress = wait.retry === 0 ? "" : wait.windowRemainingMs === undefined ? ` ${wait.retry}/${wait.maxRetries}` : ` ${wait.retry}`;
  const remaining = wait.windowRemainingMs === undefined
    ? ""
    : `, ${formatDelaySeconds(wait.windowRemainingMs)} left`;
  return `↻ retrying${progress} — ${wait.reason}, waiting ${formatDelaySeconds(wait.delayMs)}${remaining}`;
}

/**
 * HUD status line for a TRANSPORT backoff: `↻ reconnecting 1/3 — rate limited, waiting 0.5s`.
 * Deliberately not "retrying": a whole-turn retry re-runs the pass (tools may run again), while a
 * transport retry re-sends one model request that provably never reached the model — nothing
 * re-runs. The two must stay distinguishable at a glance. A limit or an overload of the provider is
 * no broken connection: it says so, without a count, because the tries for it are not counted.
 */
export function formatTransportRetryStatus(wait: TurnRetryWait): string {
  const pause = providerPause(wait.error);
  if (pause !== undefined) return `↻ ${pause}; trying again in ${formatDelaySeconds(wait.delayMs)}`;
  return `↻ reconnecting ${wait.retry}/${wait.maxRetries} — ${wait.reason}, waiting ${formatDelaySeconds(wait.delayMs)}`;
}

function formatDelaySeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1).replace(/\.0$/, "")}s`;
}

/** Sleep that ends the moment `signal` aborts (resolves — the caller decides what aborting means). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A run is parked: the provider is away, and the run goes on by itself once it answers. */
export interface ParkedWait {
  /** The probe that comes after this wait, from 1. */
  readonly probe: number;
  readonly delayMs: number;
  /** What is left of the time the person gave (`--retry-window`). */
  readonly remainingMs: number;
  readonly reason: string;
  readonly error: unknown;
}

export interface ParkedRunOptions<T> {
  /** One attempt. The first one is the run itself; each later one goes on from the last safe point. */
  readonly attempt: (probe: number) => Promise<T>;
  /** Asked after each failure: the run stands at a safe point, and its provider is away. Any other failure ends the run as ever. */
  readonly mayPark: (error: unknown) => boolean;
  /** Something of the run has settled since it was asked last: the provider was back in between, so the time begins anew. */
  readonly hasMoved?: () => boolean;
  /** How long to wait in all. 0 never parks. */
  readonly windowMs: number;
  readonly signal: AbortSignal;
  readonly onPark?: (wait: ParkedWait) => void;
  readonly onProbe?: (wait: ParkedWait) => void;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

/**
 * Runs `attempt`, and when its provider goes away for longer than the usual retries, parks the run: it waits, longer each
 * time, asks again, and goes on. The last probe comes when the time is up; when that one fails too, the run ends with a
 * {@link TurnRetryWindowExpiredError} that says how long it waited.
 */
export async function runParkedThroughOutage<T>(options: ParkedRunOptions<T>): Promise<T> {
  const now = options.now ?? Date.now, sleep = options.sleep ?? abortableSleep;
  let probe = 0;
  let since: number | undefined;
  while (true) {
    try {
      return await options.attempt(probe);
    } catch (error) {
      if (!(options.windowMs > 0) || options.signal.aborted || !options.mayPark(error)) throw error;
      if (options.hasMoved?.() === true) { probe = 0; since = undefined; }
      since ??= now();
      const waited = Math.max(0, now() - since), remainingMs = options.windowMs - waited;
      if (remainingMs <= 0) throw new TurnRetryWindowExpiredError(waited, error);
      probe += 1;
      const wait: ParkedWait = { probe, delayMs: Math.min(parkDelayMs(probe), remainingMs), remainingMs, reason: turnRetryReason(error), error };
      options.onPark?.(wait);
      await sleep(wait.delayMs, options.signal);
      if (options.signal.aborted) throw error;
      options.onProbe?.(wait);
    }
  }
}

/** `rate limited; the run is parked at its last finished step and goes on by itself: next try in 20s, 58m left` */
export function parkedLine(wait: ParkedWait): string {
  return `${wait.reason}; the run is parked at its last finished step and goes on by itself: next try in ${inWords(wait.delayMs)}, ${inWords(wait.remainingMs)} left`;
}

function inWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1_000));
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}
import { parkDelayMs } from "../retry-policy.js";
