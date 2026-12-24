/**
 * A society member's execution deadline that stops counting while the member waits on a person (an approval card):
 * the member's `perSubtaskMs` budget pauses, and the run's wall clock (`hardCapMs`) keeps counting.
 */

/** Node's longest `setTimeout` delay; a longer wait is re-armed. */
const MAX_TIMER_MS = 2_147_483_647;

/** Which limit ended a wait that the member did not finish in time. */
export type SocietyMemberDeadlineCut = "budget" | "wall";

export interface SocietyMemberDeadline {
  /** Pauses the budget until the returned release is called. Holds may overlap; a release is idempotent. */
  readonly hold: () => () => void;
  /** The time held so far, the current hold included: how far the member's own deadline has moved. */
  readonly pausedMs: () => number;
  /** Waits for `promise`: `undefined` when it settled in time, else the limit that ended the wait. Rethrows its rejection. */
  readonly wait: (promise: Promise<unknown>) => Promise<SocietyMemberDeadlineCut | undefined>;
}

export function createSocietyMemberDeadline(
  budgetMs: number,
  hardCapMs: number,
  now: () => number = Date.now,
): SocietyMemberDeadline {
  for (const [name, value] of [
    ["budget", budgetMs],
    ["hard cap", hardCapMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(
        `Society member ${name} must be a non-negative safe integer, got ${String(value)}.`,
      );
    }
  }
  const startedAt = now();
  let holds = 0;
  let pausedSince: number | undefined;
  let pausedMs = 0;
  let wake: (() => void) | undefined;
  const notify = (): void => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  return {
    hold() {
      if (holds === 0) pausedSince = now();
      holds += 1;
      notify();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds === 0 && pausedSince !== undefined) {
          pausedMs += now() - pausedSince;
          pausedSince = undefined;
        }
        notify();
      };
    },
    pausedMs: () => pausedMs + (pausedSince !== undefined ? now() - pausedSince : 0),
    async wait(promise) {
      let outcome: { readonly error: unknown } | "ok" | undefined;
      void promise.then(
        () => {
          outcome = "ok";
          notify();
        },
        (error: unknown) => {
          outcome = { error };
          notify();
        },
      );
      while (outcome === undefined) {
        const at = now();
        const wallLeft = startedAt + hardCapMs - at;
        const budgetLeft =
          holds > 0 ? Number.POSITIVE_INFINITY : budgetMs - (at - startedAt - pausedMs);
        if (wallLeft <= 0 && wallLeft < budgetLeft) return "wall";
        if (budgetLeft <= 0) return "budget";
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(
            resolve,
            Math.min(MAX_TIMER_MS, Math.max(0, Math.min(wallLeft, budgetLeft))),
          );
        });
        clearTimeout(timer);
        wake = undefined;
      }
      if (outcome !== "ok") throw outcome.error;
      return undefined;
    },
  };
}
