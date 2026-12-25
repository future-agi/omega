import { planTerminalExecCommand, type TerminalExecCommandPlan } from "@omega/core";
import { ownField } from "../own-fields.js";

/**
 * What a `terminal_exec` call starts, from its raw arguments: the words of a program, or a line that only a shell can run.
 * Without `args` the tool takes the text of `command` apart itself. So whoever judges such a call asks here, as the tool does,
 * and never looks at `args` alone. Undefined without a command: then nothing starts.
 */
export function terminalExecPlanOf(call: unknown): TerminalExecCommandPlan | undefined {
  const command = ownField(call, "command");
  const words = ownField(call, "args");
  if (typeof command !== "string" || command.trim() === "") return undefined;
  const isText = (word: unknown): word is string => typeof word === "string";
  return planTerminalExecCommand(command, Array.isArray(words) ? words.filter(isText) : []);
}
