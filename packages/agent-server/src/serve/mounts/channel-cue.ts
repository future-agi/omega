/**
 * Working cues and pacing shared by the chat channels.
 *
 * A reply that is being written must never sit still on the screen: whenever 2.5 seconds pass with no visible change, the channel
 * refreshes its cue (Telegram typing, a Slack status or reaction, Teams typing), so the longest quiet stretch is the refresh period.
 * A cue is itself a change. {@link startCue} runs that rule for one reply; {@link createTokenBucket} paces the message calls of one
 * chat so previews, the cue and the final share one budget below the platform's published limits.
 */

/** The refresh period of a cue: no visible change for this long (milliseconds) and the next cue goes out. */
export const CUE_PERIOD_MS = 2_500;
/** A cue stops on its own after this long (milliseconds), so a lost run never leaves one repeating. */
export const CUE_MAX_MS = 120_000;

export interface CueOptions {
  /** Shows one cue. Resolves `false` (or throws) when the platform refuses it, which ends the cue; anything else counts as shown. */
  readonly send: () => unknown;
  /** The time without a change before the next cue, in milliseconds. Default {@link CUE_PERIOD_MS}. */
  readonly every?: number;
  /** The time after an accepted text change before the next cue, in milliseconds. Default `every`. A Telegram group uses 1500, so the screen changes at least every 2 s while text flows (its edits are 3.5 s apart). */
  readonly afterText?: number;
  /** The most time between two cues, in milliseconds, whatever else changed meanwhile. Unset: a text change keeps pushing the next cue out. A cue that expires on its own (Telegram typing lasts about 5 s) sets it so it is renewed while text flows. */
  readonly renewEvery?: number;
  /** Send the first cue at once. Default true: the first sign of life is the cue. */
  readonly sendFirst?: boolean;
  /** The cue ends after this long. Default {@link CUE_MAX_MS}. */
  readonly maxMs?: number;
  /** Ends the cue. */
  readonly signal?: AbortSignal;
  /** Called once when the cue ends on its own (a refused or failed cue, or `maxMs`), not when `stop()` or the signal ends it: a cue that toggles can then put itself back on. */
  readonly onEnd?: () => void;
}
export interface CueTicker {
  /** Records a visible change: an accepted text call (`"text"`) or a cue shown by someone else (`"cue"`). The next cue is due after it. */
  change(kind?: "text" | "cue"): void;
  /** Ends the cue. Safe to call twice. */
  stop(): void;
  /** How many cues were shown. */
  sent(): number;
}

/** Starts a cue for one reply. One cue is in flight at a time; every send failure ends it. */
export function startCue(options: CueOptions): CueTicker {
  const every = Math.max(1, options.every ?? CUE_PERIOD_MS), afterText = Math.max(1, options.afterText ?? every), maxMs = options.maxMs ?? CUE_MAX_MS;
  const began = Date.now();
  let lastAt = began, lastCueAt = began, lastKind: "text" | "cue" = "cue", done = false, inFlight = false, shown = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => { done = true; if (timer !== undefined) clearTimeout(timer); timer = undefined; options.signal?.removeEventListener("abort", stop); };
  const end = (): void => { const was = done; stop(); if (!was) { try { options.onEnd?.(); } catch { /* the cue is best effort */ } } };
  // The wall clock can step back (NTP, a resumed VM): a change time in the future would push every later cue out by the step.
  const now = (): number => { const at = Date.now(); if (lastAt > at) lastAt = at; if (lastCueAt > at) lastCueAt = at; return at; };
  const renew = options.renewEvery === undefined ? Infinity : Math.max(1, options.renewEvery);
  const dueAt = (): number => Math.min(lastAt + (lastKind === "text" ? afterText : every), lastCueAt + renew);
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (done || inFlight) return;
    timer = setTimeout(fire, Math.max(0, dueAt() - now())); timer.unref();
  };
  const show = (): void => {
    if (done || options.signal?.aborted === true) { stop(); return; }
    if (now() - began >= maxMs) { end(); return; }
    inFlight = true;
    void Promise.resolve().then(() => options.send()).then(
      result => { inFlight = false; if (done) return; if (result === false) { end(); return; } shown += 1; lastAt = lastCueAt = Date.now(); lastKind = "cue"; arm(); },
      () => { inFlight = false; end(); });
  };
  const fire = (): void => {
    timer = undefined;
    if (done || inFlight) return;
    // A timer may fire a hair early; a change since it was set pushes the due time out. A timer that fired after the clock stepped
    // back has waited its whole time on the timer clock: the cue is due.
    if (lastAt <= Date.now() && now() < dueAt()) { arm(); return; }
    lastAt = Math.min(lastAt, Date.now()); lastCueAt = Math.min(lastCueAt, Date.now());
    show();
  };
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted === true) done = true;
  else if (options.sendFirst === false) arm();
  else show();
  return {
    change(kind = "text") { if (done) return; lastAt = Date.now(); if (kind === "cue") lastCueAt = lastAt; lastKind = kind; arm(); },
    stop,
    sent: () => shown
  };
}

export interface TokenBucketSpec {
  /** The most calls that can go at once. */
  readonly capacity: number;
  /** Calls refilled per second. */
  readonly refillPerSec: number;
}
export interface TokenBucket {
  /** Resolves when a call may go, in the order callers asked; with `reserve` it also leaves that many tokens in the bucket (a preview leaves one for the final); rejects with the signal's reason when it aborts first. */
  take(signal?: AbortSignal, reserve?: number): Promise<void>;
}

/** A token bucket: a burst of `capacity`, then `refillPerSec` calls a second. Callers are served in order. */
export function createTokenBucket(spec: TokenBucketSpec): TokenBucket {
  const capacity = Math.max(1, spec.capacity), rate = Math.max(0.001, spec.refillPerSec) / 1000; // tokens per ms
  let tokens = capacity, at = Date.now(), tail: Promise<void> = Promise.resolve();
  // A clock that stepped back adds nothing (it must not push the bucket far below empty).
  const refill = (): void => { const now = Date.now(); tokens = Math.min(capacity, tokens + Math.max(0, now - at) * rate); at = now; };
  const wait = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(signal.reason); return; }
    const onAbort = (): void => { clearTimeout(handle); reject(signal!.reason); };
    const handle = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms); handle.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return {
    take(signal, reserve = 0) {
      const need = 1 + Math.max(0, Math.min(reserve, capacity - 1));
      const mine = tail.then(async () => {
        for (;;) {
          signal?.throwIfAborted();
          refill();
          if (tokens >= need) { tokens -= 1; return; }
          await wait(Math.ceil((need - tokens) / rate), signal);
        }
      });
      // An aborted waiter must not block the ones behind it, and it stops waiting at once, not when the ones ahead of it are served.
      tail = mine.catch(() => undefined);
      if (signal === undefined) return mine;
      return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(signal.reason);
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        mine.then(() => { signal.removeEventListener("abort", onAbort); resolve(); }, error => { signal.removeEventListener("abort", onAbort); reject(error); });
      });
    }
  };
}

const buckets = new Map<string, TokenBucket>();
const MAX_BUCKETS = 2_000;
/** The shared bucket of a key (a chat, a workspace and method), created with `spec` on first use. */
export function bucketFor(key: string, spec: TokenBucketSpec): TokenBucket {
  const known = buckets.get(key);
  if (known !== undefined) { buckets.delete(key); buckets.set(key, known); return known; } // most recently used last: eviction drops the least recently used
  if (buckets.size >= MAX_BUCKETS) buckets.delete(buckets.keys().next().value as string);
  const made = createTokenBucket(spec);
  buckets.set(key, made);
  return made;
}
/** Forgets every shared bucket. For tests that run several fixtures in one process, each with its own faked clock. */
export function resetBuckets(): void { buckets.clear(); }
