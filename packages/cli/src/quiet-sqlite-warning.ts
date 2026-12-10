/**
 * Node 22 prints "ExperimentalWarning: SQLite is an experimental feature" on stderr the first time
 * `node:sqlite` loads. Omega uses it for local run stores; the notice is noise for a newcomer and the
 * docs' example outputs omit it. Drop only that one warning; every other warning still prints.
 */
export function isSqliteExperimentalWarning(warning: unknown, type: unknown): boolean {
  const message = typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
  const name = typeof type === "string" ? type : warning instanceof Error ? warning.name : "";
  return name === "ExperimentalWarning" && /^SQLite is an experimental feature/.test(message);
}

export function installQuietSqliteWarning(proc: NodeJS.Process = process): void {
  const original = proc.emitWarning.bind(proc) as (...args: unknown[]) => void;
  proc.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const first = rest[0];
    const type = typeof first === "string" ? first : (first as { type?: unknown } | undefined)?.type;
    if (isSqliteExperimentalWarning(warning, type)) { return; }
    original(warning, ...rest);
  }) as typeof proc.emitWarning;
}

installQuietSqliteWarning();
