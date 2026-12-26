/**
 * Time in which the app was reading keys.
 *
 * While the process is busy nothing is painted and keys wait in the terminal; afterwards they arrive all at
 * once. So only time in which the event loop was turning counts: a gap much longer than one tick was the
 * process being busy.
 */

const TICK_MS = 50;

export interface ReadingClock {
  /** Start, or start again from zero. */
  restart(): void;
  /** Reading time since the last start, never more than the limit. Zero before the first start. */
  elapsed(): number;
  /** Started, and the limit is not reached yet. */
  counting(): boolean;
  stop(): void;
}

/** Counts up to `limitMs` and then stops its own timer, so a prompt left open costs nothing. */
export function createReadingClock(limitMs: number, now: () => number = Date.now): ReadingClock {
  let timer: ReturnType<typeof setInterval> | undefined;
  let passed = 0;
  let countedAt = 0;
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
  };
  const count = (): void => {
    if (timer === undefined) return;
    const at = now();
    passed = Math.min(limitMs, passed + Math.min(Math.max(0, at - countedAt), TICK_MS * 2));
    countedAt = at;
    if (passed >= limitMs) stop();
  };
  return {
    restart() {
      stop();
      passed = 0;
      countedAt = now();
      timer = setInterval(count, TICK_MS);
      timer.unref?.();
    },
    elapsed() {
      count();
      return passed;
    },
    counting() {
      count();
      return timer !== undefined;
    },
    stop,
  };
}

/** One turn announces the keys, Ink reads them two turns later and holds a lone Esc back for one more. */
const WAITING_KEY_TURNS = 5;

/** Calls `done` when the keys that wait in the terminal now have been handled. Returns how to stop it. */
export function afterWaitingKeys(done: () => void): () => void {
  let left = WAITING_KEY_TURNS;
  const next = (): void => {
    left -= 1;
    if (left === 0) done();
    else turn = setImmediate(next);
  };
  let turn = setImmediate(next);
  return () => clearImmediate(turn);
}
