/**
 * How many members of an elastic team work at once when nobody set a width. It begins with a few and lets one more in
 * every second, and one for each member that finishes, until the provider refuses a call for its rate or its load (it
 * does so at once, not when the work is done). Then half as many work, and one more once that many have finished. So a
 * team is as fast as the provider allows, and slows down when it does not.
 */
export interface GrowingWidth {
  /** Runs `work` when there is room for it. A cancel ends the wait. */
  run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** The provider refused a call, or it is being sent again: fewer members work at once from here on. */
  refused(): void;
  /** How many may work at once now. */
  current(): number;
}

const GROW_EVERY_MS = 1_000;

export function createGrowingWidth(start: number, most: number): GrowingWidth {
  let width = Math.min(start, most);
  let working = 0;
  let refusals = 0;
  // Calls refused together are one sign, not many: the width is halved once until a member has finished.
  let halved = false;
  let finishedSinceGrown = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting: Array<() => void> = [];
  const next = (): void => {
    while (working < width && waiting.length > 0) {
      working += 1;
      waiting.shift()!();
    }
    if (timer === undefined && waiting.length > 0 && refusals === 0 && width < most)
      timer = setTimeout(() => {
        timer = undefined;
        if (refusals === 0) width = Math.min(most, width + 1);
        next();
      }, GROW_EVERY_MS);
    else if (waiting.length === 0) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const grow = (): void => {
    finishedSinceGrown += 1;
    if (refusals > 0 && finishedSinceGrown < width) return;
    finishedSinceGrown = 0;
    width = Math.min(most, width + 1);
  };
  const turn = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason);
        return;
      }
      const begin = (): void => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      };
      const cancel = (): void => {
        const at = waiting.indexOf(begin);
        if (at < 0) return;
        waiting.splice(at, 1);
        next();
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      waiting.push(begin);
      next();
    });
  return {
    async run(work, signal) {
      await turn(signal);
      const refusalsBefore = refusals;
      let finished = false;
      try {
        const result = await work();
        finished = true;
        return result;
      } finally {
        working -= 1;
        if (finished) halved = false;
        if (finished && refusals === refusalsBefore) grow();
        next();
      }
    },
    refused() {
      refusals += 1;
      if (halved) return;
      halved = true;
      finishedSinceGrown = 0;
      width = Math.max(1, Math.floor(Math.min(width, Math.max(1, working)) / 2));
    },
    current: () => width,
  };
}
