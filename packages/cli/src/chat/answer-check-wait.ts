/**
 * Whether the answer that a person waits for is being checked right now, for the busy line.
 *
 * After a change a second look judges the answer. Nothing comes from the model of the chat meanwhile, and the line would go
 * on to say that it thinks. The answer stands above it already: the person has to see that the check is still open.
 */
const checks = new Set<object>();
const listeners = new Set<(isOpen: boolean) => void>();
const tell = (): void => {
  for (const listener of listeners) listener(checks.size > 0);
};

/** Note that a check has begun; the returned function ends the note. */
export function noteAnswerCheck(): () => void {
  const check = {};
  checks.add(check);
  tell();
  return () => {
    checks.delete(check);
    tell();
  };
}

/** Hears when a check begins and when the last one has ended; the returned function ends that. */
export function followAnswerChecks(listener: (isOpen: boolean) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** What the busy line says while a check goes on. */
export const answerCheckWait = (): string | undefined =>
  checks.size > 0 ? "checking the answer" : undefined;

/**
 * For the options of a run whose surface shows the answer before its check, says that the check is open, and what it found. Core
 * reads it under this symbol (runtime.ts): no name of its public API.
 */
export const SHOWN_BEFORE_CHECK: object = {
  [Symbol.for("omega.runtime.shown-before-check")]: true,
};
