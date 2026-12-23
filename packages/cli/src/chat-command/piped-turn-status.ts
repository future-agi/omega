/**
 * What a piped `omega chat` session reports about turns that failed. Later lines still run after a failed turn, so the
 * exit status alone does not say which one it was.
 */

/** The most turn numbers one line names. */
const NAMED = 20;

/** One line for stderr that names the failed turns, or undefined when none failed. */
export function failedPipedTurnsLine(failed: readonly number[], turns: number): string | undefined {
  if (failed.length === 0) return undefined;
  if (failed.length > NAMED) {
    return `omega chat: ${failed.length} of ${turns} turns failed, the first ones are ${failed.slice(0, NAMED).join(", ")}.\n`;
  }
  const last = failed.at(-1)!;
  const names =
    failed.length === 1 ? `turn ${last}` : `turns ${failed.slice(0, -1).join(", ")} and ${last}`;
  return `omega chat: ${names} of ${turns} failed.\n`;
}

/**
 * Do the failed turns of piped input make the command exit 1? With `--json`, any of them does. In plain text only when no
 * turn was answered. Apart from this, a plain session exits 1 when its last turn failed and no `/exit` followed.
 */
export function pipedTurnsFailTheCommand(input: {
  readonly failed: number;
  readonly answered: number;
  readonly json: boolean;
}): boolean {
  return input.failed > 0 && (input.json || input.answered === 0);
}
