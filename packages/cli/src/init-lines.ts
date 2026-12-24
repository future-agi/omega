/** The few lines of `omega init` that every start of the CLI needs; the command itself is loaded when it runs. */

/**
 * The next commands of a declared agent: one run of the spec in this terminal, Omega's terminal chat (which does not read
 * omega.agent.json), the spec served with Studio, and the spec deployed to local Docker.
 */
export const INIT_DECLARED_COMMANDS = [
  'omega run --spec omega.agent.json --input "hello"',
  "omega chat",
  "omega serve --token-file .omega/serve/token --create-token-file",
  "omega deploy --local-docker",
] as const;

/** What the terminal shows for a failure of init instead of its message: what happened, then the command to run, line by line. */
const initExplanations = new WeakMap<object, readonly string[]>();

/** Keeps the lines beside the error, not in it: a program that calls init still gets the original error and its message. */
export function initExplained(error: unknown, lines: readonly string[] | undefined): unknown {
  if (lines !== undefined && typeof error === "object" && error !== null)
    initExplanations.set(error, lines);
  return error;
}

/** The lines for the failure writer; undefined for a failure whose own message is shown. */
export function initFailureLines(error: unknown): readonly string[] | undefined {
  return typeof error === "object" && error !== null ? initExplanations.get(error) : undefined;
}
