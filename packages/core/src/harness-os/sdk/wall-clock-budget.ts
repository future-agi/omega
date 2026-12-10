// The wall-clock half of an agent process's budget: a timer that fires at `maxWallMs` even when
// `main` never calls `ctx.recordSpend`. The other budget dimensions stay cooperative (they are
// checked when spend is recorded).

/** A running deadline for one agent process. */
export interface WallClockDeadline {
  /** Aborted when the deadline fires; handed to `main` as `ctx.signal`. */
  readonly signal: AbortSignal;
  /** Resolves when the deadline fires; never resolves when there is no deadline or it is cancelled. */
  readonly expired: Promise<void>;
  /** Stop the timer (call once `main` has settled). Safe to call more than once. */
  cancel(): void;
}

/**
 * Start a deadline of `maxWallMs` milliseconds. With no `maxWallMs`, or when breaches do not kill
 * (`enforce` false), the signal never aborts and `expired` never resolves. `onExpire` runs once, before
 * the signal aborts, so listeners see the process already marked killed.
 */
export function startWallClockDeadline(
  maxWallMs: number | undefined,
  enforce: boolean,
  onExpire: () => void
): WallClockDeadline {
  const controller = new AbortController();
  if (maxWallMs === undefined || !enforce || !Number.isFinite(maxWallMs)) {
    return { signal: controller.signal, expired: new Promise<void>(() => {}), cancel: () => {} };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timer = undefined;
      onExpire();
      controller.abort(new Error(`wall-clock budget of ${maxWallMs} ms exceeded`));
      resolve();
    }, Math.max(0, maxWallMs));
  });
  return {
    signal: controller.signal,
    expired,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    }
  };
}
