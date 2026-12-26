/**
 * Whether the answer that a person waits for is being checked right now, for the busy line.
 *
 * After a change the runtime keeps the answer back until a second look has judged it. Nothing comes from the model of the
 * chat meanwhile, and the line would go on to say that it thinks.
 */
const checks = new Set<object>();

/** Note that a check has begun; the returned function ends the note. */
export function noteAnswerCheck(): () => void {
  const check = {};
  checks.add(check);
  return () => void checks.delete(check);
}

/** What the busy line says while a check goes on. */
export const answerCheckWait = (): string | undefined =>
  checks.size > 0 ? "checking the answer" : undefined;
