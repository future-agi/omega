// Work over many records that lets the program do other things in between: one concern. The work is written once, as a
// generator that yields wherever it can stop for a moment. `atOnce` runs it without a stop, for a caller that needs the
// answer at once; `inPieces` stops whenever the work has kept the program for a while.

export type Pieces<T> = Generator<void, T, void>;

/** How long work keeps the program before it lets it draw, read keys or answer a request. A piece may run a few ms on. */
const PAUSE_AFTER_MS = 10;

/** Lets the program do other things when it has been kept for a while, and answers undefined when it has not. */
export type Pause = () => Promise<void> | undefined;

/** One pause for everything a call does, one step after the other. */
export function createPause(): Pause {
  let last = performance.now();
  return () => {
    if (performance.now() - last < PAUSE_AFTER_MS) return undefined;
    return new Promise((resolve) => {
      setImmediate(() => {
        last = performance.now();
        resolve();
      });
    });
  };
}

export async function inPieces<T>(work: Pieces<T>, pause: Pause): Promise<T> {
  for (;;) {
    const piece = work.next();
    if (piece.done === true) return piece.value;
    const other = pause();
    if (other !== undefined) await other;
  }
}

export function atOnce<T>(work: Pieces<T>): T {
  for (;;) {
    const piece = work.next();
    if (piece.done === true) return piece.value;
  }
}

/** `[...items].map(make)`. */
export function* mapped<T, R>(items: Iterable<T>, make: (item: T) => R): Pieces<R[]> {
  const made: R[] = [];
  for (const item of items) {
    made.push(make(item));
    if (made.length % 50 === 0) yield;
  }
  return made;
}
