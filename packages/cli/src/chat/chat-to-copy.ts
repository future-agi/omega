import { quotedToCopy } from "../copy-line.js";
import { goOnCommand, onNextLine } from "./go-on-command.js";

/**
 * The id of a saved chat in a command that a person copies: as it is, or in quotes, so that a chat somebody named themselves
 * opens too. The id can come from a file of the project, which `--continue` takes: one that no quotes keep stands as SESSION.
 */
export function chatToCopy(sessionId: string): string {
  return quotedToCopy(sessionId) ?? "SESSION";
}

/** What a chat without a person at the terminal ends with once it is saved. Scripts read it since 1.0, so its words stay. */
export function savedChatLineForScripts(sessionId: string): string {
  const { command, note } = goOnCommand();
  return `session saved — resume: ${command} (or --session ${chatToCopy(sessionId)})${onNextLine(note)}\n`;
}

/**
 * What a chat of a person ends with once it is saved: one line with the command that goes on with it. That is the short one for the newest chat of
 * the folder; while another chat is open there, that one can be newer by then, so the command names this chat.
 */
export function savedChatLine(sessionId: string, isAnotherOpen = false): string {
  const { command, note } = goOnCommand(isAnotherOpen ? { session: sessionId } : {});
  const line = command.includes('"')
    ? `Saved. This goes on here: ${command}`
    : `Saved. "${command}" goes on here.`;
  return `${line}${onNextLine(note)}\n`;
}
