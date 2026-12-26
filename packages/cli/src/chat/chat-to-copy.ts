import { quotedToCopy } from "../copy-line.js";
import { goOnCommand, onNextLine } from "./go-on-command.js";

/**
 * The id of a saved chat in a command that a person copies: as it is, or in quotes, so that a chat somebody named themselves
 * opens too. The id can come from a file of the project, which `--continue` takes: one that no quotes keep stands as SESSION.
 */
export function chatToCopy(sessionId: string): string {
  return quotedToCopy(sessionId) ?? "SESSION";
}

/** What a chat ends with once it is saved. */
export function savedChatLine(sessionId: string): string {
  const { command, note } = goOnCommand();
  return `session saved — resume: ${command} (or --session ${chatToCopy(sessionId)})${onNextLine(note)}\n`;
}
