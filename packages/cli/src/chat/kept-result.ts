import { SandboxProtectedPathMutationError, type SandboxCommandResult } from "@omega/core";
import { printableLine } from "./terminal-text-sanitizer.js";

const CHANGED = " changed while this command ran, by it or by another program.";

/** The line for a protected path that is not as it was before the command. */
function changedMeanwhile(
  error: SandboxProtectedPathMutationError,
  result: SandboxCommandResult,
): string {
  // Another check than the one for a change: its own words say what it found.
  if (error.message.startsWith("Sandbox anti-leak policy cannot confirm")) return error.message;
  const more = /\(and (\d+ more protected paths?), /.exec(error.message)?.[1];
  const where = `${error.protectedPath}${more === undefined ? "" : ` and ${more}`}`;
  const now = error.reverted
    ? `Omega put ${error.protectedPath} back.`
    : `The change of ${error.protectedPath} stays.`;
  const isComplete =
    !error.reverted && !result.timedOut && result.cancelled !== true && result.signal === undefined;
  return `${where}${CHANGED} ${now}${isComplete ? " The command need not run again for this." : ""}`;
}

/**
 * Runs `run`, and keeps the result of a command that ran when the sandbox then found a protected path changed: its stderr ends
 * with a line that says so. A refusal before the command started is thrown on.
 */
export async function keepingResult(
  run: () => Promise<SandboxCommandResult>,
): Promise<SandboxCommandResult> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof SandboxProtectedPathMutationError) || error.commandResult === undefined)
      throw error;
    const result = error.commandResult;
    const newLine = result.stderr === "" || result.stderr.endsWith("\n") ? "" : "\n";
    const line = printableLine(changedMeanwhile(error, result));
    return { ...result, stderr: `${result.stderr}${newLine}omega: ${line}\n` };
  }
}

/** That line of a result, for a record that a script reads: it names a "protected path:", as such a record always did. */
export function pathChangeOf(content: Readonly<Record<string, unknown>>): string | undefined {
  const { exitCode, stderr } = content;
  if (typeof exitCode !== "number" || typeof stderr !== "string") return undefined;
  const line = stderr
    .split("\n")
    .filter((each) => each.startsWith("omega: ") && each.includes(CHANGED))
    .at(-1);
  return line === undefined ? undefined : `protected path: ${line.slice("omega: ".length)}`;
}
