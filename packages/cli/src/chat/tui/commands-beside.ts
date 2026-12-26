import { redactSensitiveText } from "../local-diagnostics.js";
import { COMMAND_OF_A_STEP } from "../process-registry.js";
import type { GovernedCommandRow } from "./governed-process-groups.js";

/** What the chat knows of the command that a process belongs to. */
export interface CommandOfProcess {
  /** As it was started: `bash -lc npm start`. */
  readonly expectedCommand: string;
  /** Its own program is over. */
  readonly ended: boolean;
  /** The process group that it was started in. */
  readonly group?: number | undefined;
}

/**
 * How a process of a command stands in the list of what runs: by the words of the command, and whether a step of an answer
 * waits for it. The process that was started is the command itself, or the program with which Omega watches over it: a step
 * names the command, and neither runs beside the chat, also not in the moment in which it ends. What goes on when it is over
 * does run beside the chat.
 */
export function commandRow(
  row: GovernedCommandRow,
  command: CommandOfProcess | undefined,
): { readonly command: string; readonly detail?: string } {
  if (command === undefined) return { command: row.command };
  const isItself = row.leaderIsGone !== true && row.pid === command.group;
  const isOfTheGroup = row.pgid === command.group;
  return {
    command: isOfTheGroup
      ? redactSensitiveText(command.expectedCommand.replace(/^(?:\S*\/)?(?:ba|z|da)?sh -l?c /u, ""))
      : row.command,
    ...(isItself || !command.ended ? { detail: COMMAND_OF_A_STEP } : {}),
  };
}
