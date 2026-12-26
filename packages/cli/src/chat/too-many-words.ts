/** A command of so many words that the gate does not look at each of them: it does not run, and the model and the person read why. */
import {
  builtInToolCallName,
  stripQuotedDataHeredocBodies,
  terminalExecArgumentsNeedShell,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "@omega/core";
import { lineOfShell, MOST_WORDS, TOO_MANY_WORDS } from "./line-of-shell.js";
import { terminalExecPlanOf } from "./terminal-exec-plan.js";
import { commandLineFromArgs } from "./utils.js";

const FOR_THE_MODEL =
  "Not run: this command is too long to be checked. It has more than 125,000 words. The person was not asked. " +
  "Do the same work in several shorter commands, or write the words to a file first, in parts, and let a program read them from there.";

/**
 * The answer to a call with more than {@link MOST_WORDS} words, or undefined. A long text in quotes is one word. `readWords`
 * puts the words of a shell line into its third argument, as the look for places outside the folder reads them.
 */
export function refuseTooManyWords(
  request: ToolApprovalRequest,
  readWords: (line: string, programs: string[], words: string[]) => unknown,
): Omit<ToolApprovalDecision, "reviewerId"> | undefined {
  const isProgram =
    builtInToolCallName(request) === "terminal_exec" &&
    !terminalExecArgumentsNeedShell(request.arguments);
  const plan = isProgram ? terminalExecPlanOf(request.arguments) : undefined;
  const argv = plan?.kind === "argv" ? plan.argv : [];
  const line = isProgram ? lineOfShell(argv) : commandLineFromArgs(request.arguments);
  const words: string[] = [];
  // Each word takes one character or more.
  if (line !== undefined && line.length > MOST_WORDS)
    readWords(stripQuotedDataHeredocBodies(line), [], words);
  if (Math.max(argv.length, words.length) <= MOST_WORDS) return undefined;
  return {
    approved: false,
    reason: TOO_MANY_WORDS,
    metadata: {
      posture: "sandbox-policy",
      reasonForModel: FOR_THE_MODEL,
      offersAnotherWay: true,
      isSameEffect: true,
    },
  };
}
