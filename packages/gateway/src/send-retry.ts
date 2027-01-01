/**
 * Bounded retry of one outbound send. A send that fails with `retryable: true` (a throttle, a server error or a
 * transport failure) is attempted again, at most {@link SEND_RETRY_MAX_ATTEMPTS} times in all. The wait before a retry
 * is the platform's `retryAfterMs` when it gave one, else exponential backoff with jitter, and never more than
 * {@link SEND_RETRY_MAX_WAIT_MS}. A refusal (`retryable` not true) is returned at once. An aborted `signal` ends the
 * wait and the send by throwing the signal's reason.
 */
import type { SendResult } from "./types.js";

/** Attempts one send gets, the first included. */
export const SEND_RETRY_MAX_ATTEMPTS = 3;
/** Attempts a final reply gets when its caller asks for more than the default: the first plus five retries. */
export const SEND_RETRY_FINAL_MAX_ATTEMPTS = 6;
/** The longest wait before a retry, whatever the platform asked for. */
export const SEND_RETRY_MAX_WAIT_MS = 60_000;
const BACKOFF_BASE_MS = 500;

/** Options of {@link sendWithRetry}. */
export interface SendRetryOptions {
  /** Ends the wait between attempts and refuses another attempt once aborted (the mount's closing signal). */
  readonly signal?: AbortSignal;
  /** Attempts in all, the first included. Default {@link SEND_RETRY_MAX_ATTEMPTS}; a larger value is clamped to {@link SEND_RETRY_FINAL_MAX_ATTEMPTS} and applies only to a throttle (a result with `retryAfterMs`); other transient failures stop at the default. */
  readonly maxAttempts?: number;
  /** A stated wait longer than this (milliseconds) is not waited: the throttled result is returned at once. Default: no limit. */
  readonly maxAskedMs?: number;
  /** Extra jitter on a stated wait, as a fraction of it (clamped to 0.1), so callers do not retry in step. Default 0. */
  readonly retryAfterJitter?: number;
  /** The wait ceiling in milliseconds. Default {@link SEND_RETRY_MAX_WAIT_MS}; a larger value is clamped to it. */
  readonly maxWaitMs?: number;
  /** Jitter source in [0, 1). Default `Math.random`; tests pass a constant. */
  readonly random?: () => number;
  /** Waits `ms`, rejecting when `signal` aborts. Default is a timer; tests pass a fake clock. */
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

const timer = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted === true) { reject(signal.reason); return; }
  const onAbort = (): void => { clearTimeout(handle); reject(signal!.reason); };
  const handle = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});

/** The codes of a request that never left: no connection to the platform was made. */
const NEVER_LEFT = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|ERR_INVALID_URL|CERT_.+|ERR_TLS_.+|DEPTH_ZERO_.+|SELF_SIGNED_.+|UNABLE_TO_.+)$/u;

/** What a request that threw says of a sent message: sending again may help, and unless it never left, the platform may have taken it. */
export function noAnswer(error: unknown): Pick<SendResult, "retryable" | "unanswered"> {
  const codes: string[] = [];
  const look = (value: unknown, depth: number): void => {
    if (depth > 4 || typeof value !== "object" || value === null) return;
    const { code, cause, errors } = value as { readonly code?: unknown; readonly cause?: unknown; readonly errors?: unknown };
    if (typeof code === "string") codes.push(code);
    look(cause, depth + 1);
    if (Array.isArray(errors)) for (const one of errors) look(one, depth + 1);
  };
  look(error, 0);
  return codes.length > 0 && codes.every((code) => NEVER_LEFT.test(code)) ? { retryable: true } : { retryable: true, unanswered: true };
}

/** Runs `attempt` until it succeeds, is refused, or runs out of attempts; returns the last result. */
export async function sendWithRetry(attempt: () => Promise<SendResult>, options: SendRetryOptions = {}): Promise<SendResult> {
  const attempts = Math.max(1, Math.min(options.maxAttempts ?? SEND_RETRY_MAX_ATTEMPTS, SEND_RETRY_FINAL_MAX_ATTEMPTS));
  const jitter = Math.max(0, Math.min(options.retryAfterJitter ?? 0, 0.1));
  const ceiling = Math.max(0, Math.min(options.maxWaitMs ?? SEND_RETRY_MAX_WAIT_MS, SEND_RETRY_MAX_WAIT_MS));
  const random = options.random ?? Math.random, sleep = options.sleep ?? timer;
  for (let made = 1; ; made += 1) {
    options.signal?.throwIfAborted();
    const result = await attempt();
    // Only a throttle (the platform stated a wait) earns the extra attempts; any other transient failure keeps the default.
    if (result.success || result.retryable !== true || made >= (result.retryAfterMs !== undefined ? attempts : Math.min(attempts, SEND_RETRY_MAX_ATTEMPTS))) return result;
    const asked = result.retryAfterMs;
    if (asked !== undefined && options.maxAskedMs !== undefined && asked > options.maxAskedMs) return result;
    const wait = asked !== undefined && Number.isFinite(asked) && asked >= 0
      ? Math.min(asked + Math.floor(asked * jitter * random()), ceiling) : Math.min(BACKOFF_BASE_MS * 2 ** (made - 1) + Math.floor(random() * BACKOFF_BASE_MS), ceiling);
    await sleep(wait, options.signal);
  }
}
