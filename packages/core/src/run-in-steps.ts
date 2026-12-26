/** Work that takes long on a big text, written as a generator that yields wherever it may pause. */
export type Steps<T> = Generator<undefined, T>;

/** The result of `steps`, without a pause. */
export function runAtOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
  }
}

/**
 * The result of `steps`. At a `yield` that comes more than `everyMs` after the last pause, whatever waits for the process has
 * its turn first: a key that was pressed, a timer, an answer from the network.
 */
export async function runInSteps<T>(steps: Steps<T>, everyMs = 50): Promise<T> {
  let since = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
    if (performance.now() - since < everyMs) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    since = performance.now();
  }
}
