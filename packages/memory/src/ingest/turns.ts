/** How long a crawl works on before other work gets a turn. */
const MAX_TURN_MS = 20;

/**
 * Gives other work a turn. Call the returned function often: it answers undefined until the last turn is
 * {@link MAX_TURN_MS} ago, then a promise that resolves once the event loop has gone round.
 */
export function takeTurns(): () => Promise<void> | undefined {
  let started = performance.now();
  return () =>
    performance.now() - started <= MAX_TURN_MS
      ? undefined
      : new Promise<void>((resolve) => {
          setImmediate(() => {
            started = performance.now();
            resolve();
          });
        });
}
