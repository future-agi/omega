/** The part of a SQLite handle a checkpoint needs. */
interface CheckpointDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

/**
 * Fold the WAL into the main file and empty it, retrying a checkpoint a reader blocks with a short backoff for up to `waitMs`
 * (the busy timeout is lifted for the attempts, so the wait stays bounded). True when the checkpoint completed: not busy, and every
 * frame of the log checkpointed (an in-memory database answers -1 for both).
 */
export function checkpointSqliteWal(db: CheckpointDatabase, waitMs = 2_000): boolean {
  const timeout = Number(
    (db.prepare("PRAGMA busy_timeout;").get() as { timeout?: unknown } | undefined)?.timeout ?? 0,
  );
  const pause = new Int32Array(new SharedArrayBuffer(4)),
    deadline = performance.now() + waitMs;
  db.exec("PRAGMA busy_timeout = 0;");
  try {
    for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
      try {
        const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE);").get() as
          | { busy?: unknown; log?: unknown; checkpointed?: unknown }
          | undefined;
        if (
          row !== undefined &&
          Number(row.busy) === 0 &&
          Number(row.log) === Number(row.checkpointed)
        )
          return true;
      } catch {
        // a locked database: retried below, and reported as a residual when the wait runs out
      }
      if (performance.now() >= deadline) return false;
      Atomics.wait(pause, 0, 0, delay);
    }
  } finally {
    db.exec(
      `PRAGMA busy_timeout = ${Number.isFinite(timeout) && timeout >= 0 ? Math.trunc(timeout) : 0};`,
    );
  }
}
