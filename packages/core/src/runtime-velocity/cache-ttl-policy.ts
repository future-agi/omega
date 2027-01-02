/**
 * How long a prompt-cache write should live, and how to keep it alive through a long tool call.
 *
 * A five-minute write costs less than a one-hour write, and every read starts its lifetime again at no extra charge.
 * So requests that follow each other within five minutes need only the short lifetime. Two cases need more: a tool that
 * runs longer than that (a keep-alive read bridges it), and a conversation that waits for a person (one-hour writes).
 */
import type { ModelUsage } from "../types.js";

/** The lifetime of a prompt-cache write. */
export type CacheWriteTtl = "5m" | "1h";

/** The lifetime of a cache write when nothing is known about the gap to the next request. */
export const DEFAULT_CACHE_WRITE_TTL: CacheWriteTtl = "5m";
/** A keep-alive read starts this long after the last request started: 30 seconds before a five-minute entry ends. */
export const CACHE_KEEP_ALIVE_INTERVAL_MS = 270_000;
/** Keep-alive reads for one tool span at most, which bridges about 55 minutes. */
export const CACHE_KEEP_ALIVE_MAX_BEATS = 12;

const TTL_MS: Readonly<Record<CacheWriteTtl, number>> = { "5m": 300_000, "1h": 3_600_000 };

/**
 * The lifetime to write with. `expectedIdleMs` is the longest usual gap between the starts of two requests of the
 * conversation. Only a gap that a one-hour entry survives and a five-minute entry does not makes the dearer write
 * worth it: after a longer gap both have ended.
 */
export function chooseCacheWriteTtl(
  options: { readonly expectedIdleMs?: number } = {},
): CacheWriteTtl {
  const idle = options.expectedIdleMs;
  return idle !== undefined && idle >= TTL_MS["5m"] && idle < TTL_MS["1h"]
    ? "1h"
    : DEFAULT_CACHE_WRITE_TTL;
}

/** What one token costs to read from the cache and to write to it, in any one currency unit. */
export interface CacheRates {
  readonly read: number;
  readonly write: number;
}

/**
 * How many keep-alive reads cost no more than the one new write they avoid, up to {@link CACHE_KEEP_ALIVE_MAX_BEATS}.
 * Zero when a write costs no more than a read, or when the write rate is not a number.
 */
export function keepAliveBeatLimit(rates?: CacheRates): number {
  if (rates === undefined || !(rates.read > 0)) return CACHE_KEEP_ALIVE_MAX_BEATS;
  const paidOff = Math.floor((rates.write - rates.read) / rates.read + 1e-9);
  return paidOff > 0 ? Math.min(CACHE_KEEP_ALIVE_MAX_BEATS, paidOff) : 0;
}

/**
 * The reads a caller may have: a whole number from 0 to `ceiling`. A caller can only lower the ceiling. What is not a
 * number says nothing and gives the ceiling; a fraction is rounded down.
 */
export function boundedBeats(asked: unknown, ceiling: number): number {
  if (typeof asked !== "number" || Number.isNaN(asked)) return ceiling;
  return Math.max(0, Math.min(ceiling, Math.floor(asked)));
}

/** A caller's interval when an entry can outlive it, else the usual one. A timer takes a delay that is no number for 1 ms. */
function boundedInterval(asked: unknown): number {
  return typeof asked === "number" && asked > 0 && asked < TTL_MS["5m"]
    ? Math.max(1, asked)
    : CACHE_KEEP_ALIVE_INTERVAL_MS;
}

/** What {@link startCacheKeepAlive} needs: when the entry was last used, how to read it again, and when to stop. */
export interface CacheKeepAliveOptions {
  /** When the last request that read or wrote the entry started, in the time of `now`. */
  readonly lastRequestStartedAtMs: number;
  /** Reads the cached prefix once. Resolves to false when the route cannot, which ends the keep-alive. */
  readonly refresh: (signal: AbortSignal) => Promise<boolean>;
  readonly signal?: AbortSignal | undefined;
  /** Above 0 and below five minutes. Any other value gives {@link CACHE_KEEP_ALIVE_INTERVAL_MS}. */
  readonly intervalMs?: number;
  /** At most {@link CACHE_KEEP_ALIVE_MAX_BEATS}, whatever is asked for. */
  readonly maxBeats?: number;
  readonly now?: () => number;
}

/** A running keep-alive of one cached prefix. */
export interface CacheKeepAlive {
  /** Ends it, stops a read that is still running and waits for it. Resolves to how many reads succeeded. */
  stop(): Promise<number>;
}

/**
 * Reads the cached prefix every `intervalMs` until `stop()`, the signal, a failed read or `maxBeats` ends it. It never
 * reads an entry that has already ended (a machine that slept): that read would pay for a new write.
 */
export function startCacheKeepAlive(options: CacheKeepAliveOptions): CacheKeepAlive {
  const now = options.now ?? Date.now;
  const intervalMs = boundedInterval(options.intervalMs);
  const maxBeats = boundedBeats(options.maxBeats, CACHE_KEEP_ALIVE_MAX_BEATS);
  const controller = new AbortController();
  let lastStart = options.lastRequestStartedAtMs;
  let beats = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;

  const end = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    controller.abort();
  };
  const beat = async (): Promise<void> => {
    const startedAt = now();
    if (startedAt - lastStart >= TTL_MS["5m"]) return;
    let isRead = false;
    try {
      isRead = await options.refresh(controller.signal);
    } catch {
      // A keep-alive only saves money. Its failure never reaches the run.
    }
    if (!isRead) return;
    beats += 1;
    lastStart = startedAt;
    schedule();
  };
  const schedule = (): void => {
    if (controller.signal.aborted || beats >= maxBeats) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        running = beat();
      },
      Math.max(0, lastStart + intervalMs - now()),
    );
    timer.unref?.();
  };

  if (options.signal?.aborted === true) controller.abort();
  options.signal?.addEventListener("abort", end, { once: true });
  schedule();
  return {
    async stop() {
      options.signal?.removeEventListener("abort", end);
      end();
      await running;
      return beats;
    },
  };
}

/** A call's cache writes by lifetime. Both counts are absent when nothing says how the writes were split. */
export interface CacheWriteTiers {
  readonly fiveMinute?: number;
  readonly oneHour?: number;
}

/** The split of `usage`'s cache writes. An unreported split is absent, never zero. */
export function cacheWriteTiers(
  usage: Pick<ModelUsage, "cacheWriteInputTokens" | "cacheWrite1hInputTokens"> | undefined,
): CacheWriteTiers {
  const written = usage?.cacheWriteInputTokens;
  const reported = usage?.cacheWrite1hInputTokens;
  if (written === undefined || reported === undefined) return {};
  const oneHour = Math.min(Math.max(reported, 0), written);
  return { fiveMinute: written - oneHour, oneHour };
}

/**
 * `usage` with its cache writes put to the lifetime the request asked for, when the reply reports writes without their
 * split. Every marker of a request carries one lifetime, so without this a one-hour write would be priced as a
 * five-minute one. A split that the reply does report always stands.
 */
export function withRequestedCacheTier<Usage extends ModelUsage | undefined>(
  usage: Usage,
  ttl: CacheWriteTtl | undefined,
): Usage {
  const written = usage?.cacheWriteInputTokens ?? 0;
  if (ttl !== "1h" || written <= 0 || usage?.cacheWrite1hInputTokens !== undefined) return usage;
  return { ...usage, cacheWrite1hInputTokens: written };
}
