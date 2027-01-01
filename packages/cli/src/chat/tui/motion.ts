/**
 * W2-12 — the ONE motion controller for the chat TUI. It owns animation TIMING for the whole app:
 * every decorative timer (busy spinners, the pre-answer shimmer, the society swarm wave, the live
 * elapsed clocks) resolves its cadence here and subscribes through {@link subscribeMotion} instead of
 * arming its own interval. A companion lint (motion-lint.test.ts) fails if a routed animation
 * component reintroduces a raw timer, so this stays the single seam where motion can be slowed or
 * stopped for the whole surface at once.
 *
 * Three levels, persisted in the W1-06 preference store under the `motion` key:
 *   - `full`    — normal animation (the shipped default).
 *   - `reduced` — slower / minimal: every cadence stretched by {@link REDUCED_MOTION_FACTOR} so the
 *                 UI still breathes but stops flickering (prefers-reduced-motion territory).
 *   - `off`     — static: no timer arms at all, so a screen-reader / low-vision / motion-sensitive
 *                 operator gets a completely still surface. `/access on` sets this.
 *
 * The module is PURE — no React. The level→interval mapping and the timer-owning subscribe helper are
 * framework-agnostic and unit-tested with an injectable scheduler; the Ink components own only their
 * tiny `useState`/`useEffect` glue and read the current level from a prop. Keeping this React-free lets
 * the preference store validate the `motion` key against {@link MOTION_LEVELS} without pulling React
 * into its pure graph.
 */

/** The three motion levels, calmest last. Single source of truth for the `/motion` + `/access` copy. */
export const MOTION_LEVELS = ["full", "reduced", "off"] as const;

export type MotionLevel = (typeof MOTION_LEVELS)[number];

/** The shipped default — normal animation. */
export const DEFAULT_MOTION_LEVEL: MotionLevel = "full";

/** How much slower `reduced` runs than `full`: a 90ms sweep becomes 270ms, a 1s clock becomes 3s. */
export const REDUCED_MOTION_FACTOR = 3;

/**
 * How much slower an ESSENTIAL clock runs at `off` than at `full`. `off` stops decoration, not
 * information: an elapsed counter is how a person tells a long turn from a hung one, and frozen at
 * "0s" it said "hung" for every turn. At 1 s base it refreshes every 5 s — a still screen that still
 * proves the work is alive.
 */
export const OFF_ESSENTIAL_FACTOR = 5;

/** Type guard: is this a known motion level (exact, case-sensitive)? Pure. */
export function isMotionLevel(value: unknown): value is MotionLevel {
  return typeof value === "string" && (MOTION_LEVELS as readonly string[]).includes(value);
}

/** Normalize any input to a valid level (lowercased); anything unknown → {@link DEFAULT_MOTION_LEVEL}. Pure. */
export function resolveMotionLevel(raw: unknown): MotionLevel {
  if (typeof raw === "string") {
    const lc = raw.toLowerCase();
    if (isMotionLevel(lc)) {
      return lc;
    }
  }
  return DEFAULT_MOTION_LEVEL;
}

/** Motion is animating at all only when the level is not `off`. Pure. */
export function motionEnabled(level: MotionLevel): boolean {
  return level !== "off";
}

/**
 * The effective frame interval (ms) for a base cadence at this level, or `undefined` when NO timer
 * should arm: `off` (always), and any non-finite / non-positive base. `reduced` stretches the cadence
 * by {@link REDUCED_MOTION_FACTOR}; `full` uses the base unchanged. Pure — this is the mapping the unit
 * tests pin (`full`→base, `reduced`→base×factor, `off`→no motion).
 */
export function motionIntervalMs(level: MotionLevel, baseMs: number, essential = false): number | undefined {
  if (!Number.isFinite(baseMs) || baseMs <= 0) {
    return undefined;
  }
  if (level === "off") {
    return essential ? Math.round(baseMs * OFF_ESSENTIAL_FACTOR) : undefined;
  }
  return level === "reduced" ? Math.round(baseMs * REDUCED_MOTION_FACTOR) : Math.round(baseMs);
}

/**
 * The timer primitives {@link subscribeMotion} drives. Injectable so tests exercise the arm/dispose
 * contract deterministically without wall-clock timers; production uses the platform globals.
 */
export interface MotionScheduler {
  readonly setInterval: (handler: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

/** The platform scheduler — the sole place in the TUI that arms an animation timer. */
const defaultMotionScheduler: MotionScheduler = {
  setInterval: (handler, ms) => setInterval(handler, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

interface SharedMotionEntry {
  readonly intervalMs: number;
  readonly onTick: () => void;
  nextAt: number;
}

interface SharedMotionBucket {
  readonly setTimeoutFn: typeof globalThis.setTimeout;
  readonly clearTimeoutFn: typeof globalThis.clearTimeout;
  readonly subscribers: Set<SharedMotionEntry>;
  handle: ReturnType<typeof setTimeout> | undefined;
}

// Keyed by the active timer function so production uses a single shared clock (0 timers when idle,
// at most 1 when active), while test files that toggle fake/real timers never inherit leaked timers
// from an earlier timer realm.
const sharedBuckets = new WeakMap<typeof globalThis.setTimeout, SharedMotionBucket>();

function bucketFor(
  setTimeoutFn: typeof globalThis.setTimeout,
  clearTimeoutFn: typeof globalThis.clearTimeout,
): SharedMotionBucket {
  let bucket = sharedBuckets.get(setTimeoutFn);
  if (bucket === undefined) {
    bucket = { setTimeoutFn, clearTimeoutFn, subscribers: new Set(), handle: undefined };
    sharedBuckets.set(setTimeoutFn, bucket);
  }
  return bucket;
}

function clearBucketClock(bucket: SharedMotionBucket): void {
  if (bucket.handle !== undefined) {
    bucket.clearTimeoutFn(bucket.handle);
    bucket.handle = undefined;
  }
}

function scheduleBucketClock(bucket: SharedMotionBucket): void {
  clearBucketClock(bucket);
  if (bucket.subscribers.size === 0) return;
  const now = Date.now();
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of bucket.subscribers) {
    if (entry.nextAt < earliest) earliest = entry.nextAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(0, Math.round(earliest - now));
  bucket.handle = bucket.setTimeoutFn(() => tickBucket(bucket), delay);
  bucket.handle.unref?.();
}

function tickBucket(bucket: SharedMotionBucket): void {
  bucket.handle = undefined;
  if (bucket.subscribers.size === 0) return;
  const now = Date.now();
  const due: SharedMotionEntry[] = [];
  for (const entry of Array.from(bucket.subscribers)) {
    if (!bucket.subscribers.has(entry)) continue;
    if (now >= entry.nextAt) {
      const steps = Math.max(1, Math.floor((now - entry.nextAt) / entry.intervalMs) + 1);
      entry.nextAt += steps * entry.intervalMs;
      if (entry.nextAt <= now) entry.nextAt = now + entry.intervalMs;
      due.push(entry);
    }
  }
  for (const entry of due) {
    if (bucket.subscribers.has(entry)) {
      entry.onTick();
    }
  }
  scheduleBucketClock(bucket);
}

/** Number of active platform animation timers in the current timer realm (0 when idle, at most 1 when animating). */
export function activeMotionTimerCount(): number {
  const bucket = sharedBuckets.get(globalThis.setTimeout);
  return bucket?.handle === undefined ? 0 : 1;
}

/** Number of active animation subscribers riding the current shared clock. */
export function activeMotionSubscriberCount(): number {
  return sharedBuckets.get(globalThis.setTimeout)?.subscribers.size ?? 0;
}

export interface MotionSubscription {
  /** The current motion level. */
  readonly level: MotionLevel;
  /** The animation's natural cadence at `full` (ms). */
  readonly baseMs: number;
  /** When false the timer never arms (e.g. a society panel with nothing running yet). Default true. */
  readonly active?: boolean;
  /**
   * An informational clock (an elapsed counter), not decoration: it keeps ticking at `off`, at
   * {@link OFF_ESSENTIAL_FACTOR}× its base cadence. Default false.
   */
  readonly essential?: boolean;
  /** Called once per effective tick. */
  readonly onTick: () => void;
}

export function subscribeMotion(
  sub: MotionSubscription,
  scheduler: MotionScheduler = defaultMotionScheduler,
): () => void {
  const intervalMs = sub.active === false ? undefined : motionIntervalMs(sub.level, sub.baseMs, sub.essential === true);
  if (intervalMs === undefined) {
    return () => {};
  }
  if (scheduler === defaultMotionScheduler) {
    const bucket = bucketFor(globalThis.setTimeout, globalThis.clearTimeout);
    const entry: SharedMotionEntry = {
      intervalMs,
      onTick: sub.onTick,
      nextAt: Date.now() + intervalMs,
    };
    bucket.subscribers.add(entry);
    scheduleBucketClock(bucket);
    return () => {
      if (bucket.subscribers.delete(entry)) {
        scheduleBucketClock(bucket);
      }
    };
  }
  const handle = scheduler.setInterval(sub.onTick, intervalMs);
  return () => scheduler.clearInterval(handle);
}

/** Env switch for a still TUI (`OMEGA_REDUCED_MOTION=1`): every animation holds, clocks keep counting. */
export const REDUCED_MOTION_ENV = "OMEGA_REDUCED_MOTION";
/** Alias env switch for disabling decorative animation (`OMEGA_NO_ANIMATION=1`). */
export const NO_ANIMATION_ENV = "OMEGA_NO_ANIMATION";

/**
 * The motion level a launch must start at regardless of the saved `/motion`, or undefined to use the
 * saved one: `off` when `OMEGA_REDUCED_MOTION` or `OMEGA_NO_ANIMATION` is set to anything but
 * `0`/`false`/`no`/`off`, or when stdout is not a terminal (a pipe, a log, CI), where repainted
 * animation frames are only noise. Session-only: nothing is persisted, and `/motion` still changes
 * it afterwards. Pure.
 */
export function launchMotionOverride(env: Readonly<Record<string, string | undefined>>, stdoutIsTTY: boolean): MotionLevel | undefined {
  for (const key of [REDUCED_MOTION_ENV, NO_ANIMATION_ENV] as const) {
    const raw = (env[key] ?? "").trim().toLowerCase();
    if (raw.length > 0 && !["0", "false", "no", "off"].includes(raw)) return "off";
  }
  return stdoutIsTTY ? undefined : "off";
}
