/**
 * Whether this process is the `omega` command itself: set by `runMainUntilExit` before it runs a command. Only then does a
 * command take over SIGINT and SIGTERM, arm a shutdown deadline or call `process.exit`. A program that calls `main()` in
 * its own process keeps its signal listeners and its exit: `main()` sets `process.exitCode` and returns.
 */
let binOwnsProcess = false;

/** Marks this process as the `omega` command (runMainUntilExit only). */
export function markBinOwnsProcess(): void {
  binOwnsProcess = true;
}

/** True only under the `omega` command, so a command may take over the process's signals and exit it. */
export function commandOwnsProcess(): boolean {
  return binOwnsProcess;
}
