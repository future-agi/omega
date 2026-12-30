// Bounded in-flight concurrency admission control for `omega serve`.
// Protects single-replica and containerized deployments from unbounded queueing / collapse
// under bursts by immediately shedding excess run-starting requests with `429 Too Many Requests`
// and a `Retry-After` header while keeping `/health` and read endpoints fast and responsive.

import { availableParallelism } from "node:os";

/** Default bounded concurrent run cap per `omega serve` replica when unset (CPU-sized, bounded 4..32). */
export const DEFAULT_SERVE_MAX_CONCURRENT_RUNS = Math.max(4, Math.min(32, availableParallelism() * 2));

/** Default `Retry-After` header (in whole seconds) emitted on overload `429` responses. */
export const DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS = 1;

/** Environment variable overriding the per-replica concurrent run admission cap (`1..100000`, or `0`/`off`/`false`). */
export const SERVE_MAX_CONCURRENT_RUNS_ENV = "OMEGA_SERVE_MAX_CONCURRENT_RUNS";

/** Environment variable overriding the `Retry-After` seconds header on overload `429` responses (`1..3600`). */
export const SERVE_OVERLOAD_RETRY_AFTER_ENV = "OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS";

/**
 * A person's decision takes no place in the cap and is not shed: a run that waits for one keeps its place, so a full server
 * that refused the decision would stay full.
 */
export const DECISION_OPERATIONS: ReadonlySet<string> = new Set(["decideApproval", "resolveInterrupt", "resolveInterrupts"]);

const MAX_CONFIGURABLE_CONCURRENCY = 100_000;
const MAX_RETRY_AFTER_SECONDS = 3_600;

/** Options configuring concurrency limits and `Retry-After` responses for the serve overload gate. */
export interface ServeOverloadGateOptions {
  /** Positive integer cap on concurrent admitted runs, or `false` to disable overload shedding. */
  readonly maxConcurrentRuns?: number | false | undefined;
  /** Whole seconds to advertise in the `Retry-After` header when shedding load (default: 1). */
  readonly retryAfterSeconds?: number | undefined;
  /** Optional live count of active/queued runs already held by Studio/worker (bounds async 202 runs too). */
  readonly activeRuns?: (() => number) | undefined;
}

/** Point-in-time concurrency and rejection counters reported by a {@link ServeOverloadGate}. */
export interface ServeOverloadSnapshot {
  readonly maxConcurrentRuns: number | false;
  readonly retryAfterSeconds: number;
  readonly inFlight: number;
  readonly activeRuns: number;
  readonly rejectedCount: number;
}

/** Concurrency admission gate that sheds excess run-starting requests with HTTP 503. */
export interface ServeOverloadGate {
  readonly maxConcurrentRuns: number | false;
  readonly retryAfterSeconds: number;
  /** Try to admit one run-starting request; returns an idempotent release callback, or `undefined` when overloaded. */
  tryAcquire(): (() => void) | undefined;
  /** Snapshot current admission counters without side effects. */
  snapshot(): ServeOverloadSnapshot;
}

function ownEnv(env: NodeJS.ProcessEnv | undefined, key: string): string | undefined {
  if (env === undefined || !Object.hasOwn(env, key)) return undefined;
  const raw = env[key];
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Resolve `maxConcurrentRuns` from explicit option or `OMEGA_SERVE_MAX_CONCURRENT_RUNS`.
 * Fails fast at startup on malformed values instead of silently falling back.
 */
export function resolveServeMaxConcurrentRuns(
  option: number | false | undefined,
  env: NodeJS.ProcessEnv = process.env
): number | false {
  if (option !== undefined) {
    if (option === false) return false;
    if (typeof option !== "number" || !Number.isSafeInteger(option) || option < 1 || option > MAX_CONFIGURABLE_CONCURRENCY) {
      throw new Error(`maxConcurrentRuns must be a positive integer (1..${MAX_CONFIGURABLE_CONCURRENCY}) or false.`);
    }
    return option;
  }
  const raw = ownEnv(env, SERVE_MAX_CONCURRENT_RUNS_ENV)?.trim();
  if (raw === undefined || raw === "") return DEFAULT_SERVE_MAX_CONCURRENT_RUNS;
  const lowered = raw.toLowerCase();
  if (lowered === "0" || lowered === "off" || lowered === "false") return false;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${SERVE_MAX_CONCURRENT_RUNS_ENV} must be a positive integer (1..${MAX_CONFIGURABLE_CONCURRENCY}), 0, off, or false.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CONFIGURABLE_CONCURRENCY) {
    throw new Error(`${SERVE_MAX_CONCURRENT_RUNS_ENV} must be between 1 and ${MAX_CONFIGURABLE_CONCURRENCY}.`);
  }
  return parsed;
}

/**
 * Resolve `retryAfterSeconds` from explicit option or `OMEGA_SERVE_OVERLOAD_RETRY_AFTER_SECONDS`.
 */
export function resolveServeOverloadRetryAfterSeconds(
  option: number | undefined,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (option !== undefined) {
    if (typeof option !== "number" || !Number.isSafeInteger(option) || option < 1 || option > MAX_RETRY_AFTER_SECONDS) {
      throw new Error(`overloadRetryAfterSeconds must be an integer between 1 and ${MAX_RETRY_AFTER_SECONDS}.`);
    }
    return option;
  }
  const raw = ownEnv(env, SERVE_OVERLOAD_RETRY_AFTER_ENV)?.trim();
  if (raw === undefined || raw === "") return DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${SERVE_OVERLOAD_RETRY_AFTER_ENV} must be an integer between 1 and ${MAX_RETRY_AFTER_SECONDS}.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_RETRY_AFTER_SECONDS) {
    throw new Error(`${SERVE_OVERLOAD_RETRY_AFTER_ENV} must be an integer between 1 and ${MAX_RETRY_AFTER_SECONDS}.`);
  }
  return parsed;
}

/**
 * Create a synchronous O(1) bounded in-flight concurrency gate for `omega serve` run starts.
 */
export function createServeOverloadGate(options: ServeOverloadGateOptions = {}): ServeOverloadGate {
  const maxConcurrentRuns = Object.hasOwn(options, "maxConcurrentRuns") && options.maxConcurrentRuns !== undefined
    ? options.maxConcurrentRuns
    : DEFAULT_SERVE_MAX_CONCURRENT_RUNS;
  const retryAfterSeconds = Object.hasOwn(options, "retryAfterSeconds") && options.retryAfterSeconds !== undefined
    ? options.retryAfterSeconds
    : DEFAULT_SERVE_OVERLOAD_RETRY_AFTER_SECONDS;
  const readActiveRuns = Object.hasOwn(options, "activeRuns") && typeof options.activeRuns === "function"
    ? options.activeRuns
    : undefined;

  let inFlight = 0;
  let rejectedCount = 0;

  const safeActiveRuns = (): number => {
    if (readActiveRuns === undefined) return 0;
    try {
      const value = readActiveRuns();
      return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    } catch {
      return 0;
    }
  };

  return {
    maxConcurrentRuns,
    retryAfterSeconds,
    tryAcquire(): (() => void) | undefined {
      if (maxConcurrentRuns === false) {
        return () => undefined;
      }
      const occupied = Math.max(inFlight, safeActiveRuns());
      if (occupied >= maxConcurrentRuns) {
        rejectedCount += 1;
        return undefined;
      }
      inFlight += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight = Math.max(0, inFlight - 1);
      };
    },
    snapshot(): ServeOverloadSnapshot {
      return {
        maxConcurrentRuns,
        retryAfterSeconds,
        inFlight,
        activeRuns: safeActiveRuns(),
        rejectedCount
      };
    }
  };
}
