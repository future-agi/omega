type Cleanup = () => void | Promise<unknown>;
type AsyncCloseable = { close(): Promise<void> };

function reportCleanupErrors(errors: readonly unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Postgres revision-stop test cleanup failed");
}

async function runCleanups(cleanups: readonly Cleanup[]): Promise<void> {
  const errors: unknown[] = [];
  for (const cleanup of cleanups) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  reportCleanupErrors(errors);
}

/** Runs teardown in registration-reverse order, including schema cleanup after a failure. */
export function runRevisionStopPostgresCleanups(cleanups: Cleanup[]): Promise<void> {
  return runCleanups(cleanups.splice(0).reverse());
}

/** Stops the server and waits for the first close of each Postgres pool owner. */
export function closeRevisionStopPostgresServer(
  store: { close(): void }, external: AsyncCloseable, ledger: AsyncCloseable, handle?: AsyncCloseable
): Promise<void> {
  return runCleanups([
    () => handle?.close(),
    async () => {
      // StudioDevStore.close() starts both async closes without awaiting them. A second close can return before pool.end().
      // Drain these pools first so a sweep or cancellation in progress cannot still hold locks when the schema is dropped.
      const results = await Promise.allSettled([external.close(), ledger.close()]);
      reportCleanupErrors(results.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    },
    () => store.close()
  ]);
}
