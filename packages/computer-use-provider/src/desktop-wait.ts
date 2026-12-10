/** Waiting on what a desktop shows: the screen holds still, or a window with a title appears. Shared by the desktops that implement `waitForStill` and `waitForWindow`. */
import { createHash } from "node:crypto";

import { ownOption } from "./own-options.js";
import { ComputerDesktopError } from "./sandbox-provider-exec.js";

/** Options of `waitForStill`. */
export interface WaitForStillOptions {
  /** The longest the call waits, in milliseconds. A wait that is not over by then rejects with a `ComputerDesktopError` whose reason is `wait_timeout`. @default 10000 */
  readonly timeoutMs?: number;
  /** How long the screen must show the same pixels, in milliseconds, counted from the screenshot that first showed them. Two identical screenshots are needed whatever this is. @default 300 */
  readonly stableMs?: number;
  /** The pause between screenshots, in milliseconds. The next screenshot starts after the last one returned, so a slow screenshot path sets the pace. @default 50 */
  readonly intervalMs?: number;
  /** Stops the wait; it rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

/** What `waitForStill` reports. */
export interface WaitForStillResult {
  /** Milliseconds from the call to the screenshot that ended the wait. */
  readonly waitedMs: number;
  /** Milliseconds the final frame had been unchanged when the wait ended; at least `stableMs`. */
  readonly stableMs: number;
  /** Screenshots taken. */
  readonly screenshots: number;
}

/** Options of `waitForWindow`. */
export interface WaitForWindowOptions {
  /** The longest the call waits, in milliseconds. @default 10000 */
  readonly timeoutMs?: number;
  /** The pause between looks at the window titles, in milliseconds. @default 100 */
  readonly intervalMs?: number;
  /** Stops the wait; it rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

/** What `waitForWindow` reports. */
export interface WaitForWindowResult {
  /** The first visible window title that holds the text asked for. */
  readonly title: string;
  /** Milliseconds from the call to the look that found it. */
  readonly waitedMs: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STABLE_MS = 300;
const DEFAULT_STILL_INTERVAL_MS = 50;
const DEFAULT_WINDOW_INTERVAL_MS = 100;

function positive(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive number of milliseconds`);
  return value;
}

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be zero or a positive number of milliseconds`);
  return value;
}

function timeout(message: string): ComputerDesktopError {
  return new ComputerDesktopError("wait_timeout", message);
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(signal.reason); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** `work` raced against `ms` and the signal; whatever `work` settles with after that is dropped. */
async function within<T>(work: Promise<T>, ms: number, signal: AbortSignal | undefined, onTimeout: () => Error): Promise<T> {
  work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (signal?.aborted === true) reject(signal.reason);
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Takes screenshots one after another until the screen has shown the same bytes for `stableMs`. Frames are compared by the SHA-256 of the PNG
 * bytes, so any changed pixel (a blinking cursor, a clock, an animation) restarts the count; a screen that never holds still ends in the timeout.
 */
export async function waitForStillScreen(screenshot: () => Promise<Uint8Array>, options: WaitForStillOptions = {}): Promise<WaitForStillResult> {
  const timeoutMs = positive("timeoutMs", ownOption(options, "timeoutMs") ?? DEFAULT_TIMEOUT_MS);
  const stableMs = nonNegative("stableMs", ownOption(options, "stableMs") ?? DEFAULT_STABLE_MS);
  const intervalMs = nonNegative("intervalMs", ownOption(options, "intervalMs") ?? DEFAULT_STILL_INTERVAL_MS);
  if (stableMs > timeoutMs) throw new RangeError("stableMs must not exceed timeoutMs");
  const signal = ownOption(options, "signal");
  const failure = (): ComputerDesktopError => timeout(`the screen did not stay still for ${stableMs} ms within ${timeoutMs} ms. Check that nothing on the screen keeps changing, or raise timeoutMs.`);
  const started = performance.now();
  const deadline = started + timeoutMs;
  let last: string | undefined;
  let since = started;
  let screenshots = 0;
  for (;;) {
    if (signal?.aborted === true) throw signal.reason;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw failure();
    const png = await within(screenshot(), remaining, signal, failure);
    screenshots += 1;
    const at = performance.now();
    const hash = createHash("sha256").update(png).digest("hex");
    if (hash !== last) {
      last = hash;
      since = at;
    } else if (at - since >= stableMs) {
      return { waitedMs: at - started, stableMs: at - since, screenshots };
    }
    const wait = Math.min(intervalMs, deadline - performance.now());
    if (wait > 0) await pause(wait, signal);
  }
}

/** Looks at the visible window titles until one holds `text`. */
export async function waitForWindowTitle(titles: () => Promise<readonly string[]>, text: string, options: WaitForWindowOptions = {}): Promise<WaitForWindowResult> {
  if (typeof text !== "string" || text.length === 0) throw new TypeError("waitForWindow needs the title text to wait for");
  const timeoutMs = positive("timeoutMs", ownOption(options, "timeoutMs") ?? DEFAULT_TIMEOUT_MS);
  const intervalMs = nonNegative("intervalMs", ownOption(options, "intervalMs") ?? DEFAULT_WINDOW_INTERVAL_MS);
  const signal = ownOption(options, "signal");
  const failure = (): ComputerDesktopError => timeout(`no window titled ${JSON.stringify(text)} appeared within ${timeoutMs} ms. Check the app started, or raise timeoutMs.`);
  const started = performance.now();
  const deadline = started + timeoutMs;
  for (;;) {
    if (signal?.aborted === true) throw signal.reason;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw failure();
    const found = (await within(titles(), remaining, signal, failure)).find((title) => title.includes(text));
    if (found !== undefined) return { title: found, waitedMs: performance.now() - started };
    const wait = Math.min(intervalMs, deadline - performance.now());
    if (wait > 0) await pause(wait, signal);
  }
}
