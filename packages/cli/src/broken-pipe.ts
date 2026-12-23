/** Streams that should end quietly when their reader disappears. */
export interface ErrorEventStream {
  on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown;
}

/** A closed pipe (EPIPE) or a gone terminal (EIO): the reader went away; nothing is wrong with the command. */
export function isReaderGone(error: NodeJS.ErrnoException): boolean {
  return error.code === "EPIPE" || error.code === "EIO";
}

/** Set on the terminal streams while the full-screen chat is open (chat/tui/entry.tsx). */
const TUI_WRITE_ERROR_GUARD_MARKER = Symbol.for("omega.tui.writeErrorGuardActive");

/**
 * The full-screen chat saves its session and restores the terminal when the terminal goes away, so its own listener
 * decides about that write error; exiting here would skip the save.
 */
export function tuiHandlesWriteError(stream: object, error: NodeJS.ErrnoException): boolean {
  return (
    (stream as { readonly [key: symbol]: unknown })[TUI_WRITE_ERROR_GUARD_MARKER] === true &&
    (error.code === "EIO" || error.code === "EBADF")
  );
}

/**
 * Avoid turning a closed terminal or pipe into an uncaught exception. Other stream errors are
 * deliberately re-thrown so they keep their normal crash and telemetry path.
 */
export function installBrokenPipeHandlers(
  streams: readonly ErrorEventStream[],
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const handleError = (stream: ErrorEventStream, error: NodeJS.ErrnoException): void => {
    if (tuiHandlesWriteError(stream, error)) {
      return;
    }
    if (!isReaderGone(error)) {
      throw error;
    }
    exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  };

  for (const stream of streams) {
    stream.on("error", (error) => {
      handleError(stream, error);
    });
  }
}
