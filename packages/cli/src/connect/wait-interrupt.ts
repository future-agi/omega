/** Ctrl-C while a sign-in waits for the browser or for a code that is approved elsewhere. */
export interface WaitInterrupt {
  /** Aborts at the first Ctrl-C. */
  readonly signal: AbortSignal;
  /** Gives Ctrl-C back. Call it as soon as the wait is over. */
  release(): void;
}

/**
 * Listens for Ctrl-C until {@link WaitInterrupt.release}. Without this, the interrupt ends Omega before it can say
 * that nothing was stored, and on Windows the shell shows a status like -1073741510. The first Ctrl-C aborts the
 * signal; a second one ends Omega in the usual way.
 */
export function interruptibleWait(
  proc: Pick<NodeJS.Process, "once" | "removeListener"> = process,
): WaitInterrupt {
  const controller = new AbortController();
  const onInterrupt = (): void => controller.abort();
  proc.once("SIGINT", onInterrupt);
  return {
    signal: controller.signal,
    release: () => void proc.removeListener("SIGINT", onInterrupt),
  };
}

/** Waits `ms`, and no longer once `signal` aborts: a timer that is left would keep a cancelled command running. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted === true) done();
    else signal?.addEventListener("abort", done);
  });
}
