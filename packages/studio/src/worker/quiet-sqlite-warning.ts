/**
 * Node 22 prints "ExperimentalWarning: SQLite is an experimental feature" on stderr the first time `node:sqlite` loads.
 * The Studio worker loads it for its run store, and `omega serve` and `omega dev` copy the worker's stderr to the
 * terminal. The omega CLI drops this one warning in its own process (packages/cli/src/quiet-sqlite-warning.ts); the
 * worker drops it the same way. Every other warning still prints. A process flag such as --no-warnings would hide them
 * all, so the filter wraps `process.emitWarning` instead.
 */
export function isSqliteExperimentalWarning(warning: unknown, type: unknown): boolean {
  const message = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  const name = typeof type === "string" ? type : warning instanceof Error ? warning.name : "";
  return name === "ExperimentalWarning" && /^SQLite is an experimental feature/.test(message);
}

/** Wraps `proc.emitWarning` so the SQLite ExperimentalWarning is dropped and every other warning passes through as given. */
export function installQuietSqliteWarning(proc: NodeJS.Process = process): void {
  const original = proc.emitWarning.bind(proc) as (...args: unknown[]) => void;
  proc.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const first = rest[0];
    const type = typeof first === "string" ? first : (first as { type?: unknown } | undefined)?.type;
    if (isSqliteExperimentalWarning(warning, type)) return;
    original(warning, ...rest);
  }) as typeof proc.emitWarning;
}
