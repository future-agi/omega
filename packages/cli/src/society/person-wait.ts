/**
 * The terminal's side of the clocks that stand still while a team's helpers wait for a person (work-clock.ts in core).
 *
 * Core keeps them under a symbol: no name of its public API. A core without them counts every second, as before.
 */

/** A limit on work: it stands still while the work waits for a person. */
export interface TeamClock {
  run<T>(work: () => T): T;
  stoodMs(): number;
  after(ms: number, end: () => void): () => void;
  stop(): void;
}

interface SocietyClocks {
  readonly WorkClock: new (of: "team" | "member", now?: () => number) => TeamClock;
  readonly asksPerson: () => () => void;
  readonly countsEverything: <T>(work: () => T) => T;
}

function clocks(): SocietyClocks | undefined {
  return (globalThis as { [key: symbol]: unknown })[Symbol.for("omega.society.clocks")] as
    | SocietyClocks
    | undefined;
}

/** A clock for a team of its own. Work started in `run` belongs to it. */
export function teamClock(): TeamClock {
  const known = clocks();
  if (known !== undefined) return new known.WorkClock("team");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => clearTimeout(timer);
  return {
    run: (work) => work(),
    stoodMs: () => 0,
    after: (ms, end) => {
      timer = setTimeout(end, Math.min(ms, 2_147_483_647));
      return stop;
    },
    stop,
  };
}

/** Asks a person. The limits of the helper that asks stand still until the answer, also while the question waits its turn. */
export async function whilePersonIsAsked<T>(ask: () => Promise<T>): Promise<T> {
  const decided = clocks()?.asksPerson();
  try {
    return await ask();
  } finally {
    decided?.();
  }
}

/** The total of a team started in `work` counts every second, also those in which it waits for a person. */
export function countingEverything<T>(work: () => T): T {
  const known = clocks();
  return known === undefined ? work() : known.countsEverything(work);
}
