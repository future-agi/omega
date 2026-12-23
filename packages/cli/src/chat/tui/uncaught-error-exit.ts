import { formatChatClosedByCrash, namesResumeCommand } from "./turn-error-copy.js";

export interface UncaughtErrorProcess {
  on(event: "uncaughtException", listener: (error: unknown) => void): unknown;
  removeListener(event: "uncaughtException", listener: (error: unknown) => void): unknown;
}

export interface UncaughtErrorExitOptions {
  /** Only a chat that reads from and draws on a terminal: a chat fed by a pipe ends as Node ends it. */
  readonly atTerminal: boolean;
  /** What this chat prints on a normal exit: the command that opens it again, when it is saved. */
  readonly exitText: () => string;
  /** Put the terminal back, print the text and end with a failure code. Must do nothing the second time. */
  readonly close: (text: string) => void;
}

/**
 * An error that nobody caught (thrown in a timer or an event listener, not while drawing) leaves a chat whose state
 * cannot be trusted, so the chat closes. Node's own answer is a stack trace on the terminal; this says what happened and
 * how to go on. The crash record does not depend on it: `installCrashHook` has written it before any listener here runs.
 * Returns the way back to Node's own answer, for a chat that ends normally.
 */
export function closeOnUncaughtError(
  options: UncaughtErrorExitOptions,
  processRef: UncaughtErrorProcess = process,
): () => void {
  if (!options.atTerminal) return () => {};
  let closing = false;
  const listener = (error: unknown): void => {
    if (closing) return; // a timer that throws again while the chat is being closed
    closing = true;
    let exitText = "";
    try {
      exitText = options.exitText();
    } catch {
      // the chat cannot say how it is opened again
    }
    const reason = error instanceof Error && error.message !== "" ? error.message : error;
    options.close(`${formatChatClosedByCrash(reason, namesResumeCommand(exitText))}\n${exitText}`);
  };
  processRef.on("uncaughtException", listener);
  return () => {
    if (!closing) processRef.removeListener("uncaughtException", listener);
  };
}
