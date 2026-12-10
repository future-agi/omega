/**
 * Internal to this package (not exported from its index): the error a desktop start rejects with when a
 * Stop overtook the boot. The controller and the vendor runs treat it as a control change, and every
 * other start failure as a failure. A boot that failed, or a teardown of the late boot that failed, is
 * kept as its `cause` (an `AggregateError` when both failed).
 */
export class DesktopBootOvertakenError extends Error {
  override readonly name = "DesktopBootOvertakenError";
  constructor(options?: { readonly cause?: unknown }) {
    super("the desktop session stopped while it was starting", options);
  }
}

/**
 * How long a start asked for after a Stop waits for a boot that Stop overtook, in milliseconds. A boot
 * that settles in time is torn down before the next one begins; one that never settles (a desktop whose
 * start hangs) no longer blocks every later start, and is left to the newer session if it settles later.
 */
export const OVERTAKEN_BOOT_WAIT_MS = 30_000;

/** Settles when `promise` settles, or after `ms`, whichever comes first; the timer never outlives it. */
export function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([promise.then(() => undefined, () => undefined), bound]).finally(() => clearTimeout(timer));
}
