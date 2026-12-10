// A rollback a cancel promised and has not applied yet: one concern. A cancel with action `rollback` that hits its deadline answers 503,
// but the client was promised the run's deletion once the step returns. From that deadline until the owed rollback has been applied
// (or abandoned) the run is owed, and a thread start must treat it as busy: the start would otherwise run beside a record that is
// about to be deleted together with its thread link and policy. Keyed by the server's run registry, like the scheduler.

const owed = new WeakMap<object, Map<string, number>>();

/** Marks `runId` as owing a rollback until the returned release runs (idempotent; several cancels may owe the same run). */
export function oweRollback(registry: object, runId: string): () => void {
  let runs = owed.get(registry);
  if (runs === undefined) { runs = new Map(); owed.set(registry, runs); }
  runs.set(runId, (runs.get(runId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (runs.get(runId) ?? 1) - 1;
    if (count <= 0) runs.delete(runId); else runs.set(runId, count);
  };
}

export function rollbackOwed(registry: object, runId: string): boolean {
  return owed.get(registry)?.has(runId) === true;
}
