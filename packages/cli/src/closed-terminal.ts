/**
 * What happens to a terminal program whose terminal is gone (its window was closed): its input ends, and each write to
 * the terminal, sometimes a read too, fails with EIO (EBADF once its descriptor is closed) on a later tick. A stream error nobody handles ends the process as
 * a crash, in the middle of the shutdown the hang-up signal started. No imports: the entry point and the fast command
 * path load this at startup.
 */
let endProcess: (() => void) | undefined;

/** While `end` is set, a terminal that is gone calls it (each time, so it must do its work once) instead of crashing the process. */
export function endOnClosedTerminal(end: (() => void) | undefined): void {
  endProcess = end;
}

/** Whether `error` means that the terminal behind `stream` is gone and the program shuts down for it. */
export function closedTerminalEndsProcess(
  stream: { readonly isTTY?: boolean },
  error: NodeJS.ErrnoException,
): boolean {
  if (
    endProcess === undefined ||
    stream.isTTY !== true ||
    (error.code !== "EIO" && error.code !== "EBADF")
  )
    return false;
  endProcess();
  return true;
}
