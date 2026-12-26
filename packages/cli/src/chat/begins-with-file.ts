/** What a line in the message box is, from its text. The first screen of the chat loads this file, so it takes nothing of Omega along. */
import { existsSync } from "node:fs";

/**
 * A line that begins with a file, as when one is dragged onto the window: `/srv/pics/logo.png what is this?`. It is a message: no
 * command of the chat has a second `/` in its name. `isCommand` is asked for a command of the person's own that has one.
 */
export function beginsWithFile(line: string, isCommand?: (word: string) => boolean): boolean {
  const word = /^\/(?:\\.|[^\s\\])*/u.exec(line.trimStart())?.[0];
  return word !== undefined && word.indexOf("/", 1) > 0 && isCommand?.(word.toLowerCase()) !== true;
}

/**
 * The same for a file or a folder at the very top of the disk, `/notes.txt` or `/tmp`, which looks like a command: the disk is asked. Not
 * on Windows, where such a name belongs to whatever drive the chat stands on.
 */
export function beginsWithTopFile(
  line: string,
  isCommand: (word: string) => boolean,
  platform = process.platform,
): boolean {
  const typed = /^\/(?:\\.|[^\s\\])+/u.exec(line)?.[0];
  if (platform === "win32" || typed === undefined || isCommand(typed.toLowerCase())) return false;
  return existsSync(typed.replace(/\\(.)/gu, "$1"));
}

/**
 * Whether a row of the person is a command or a `!` line, which opens no turn. The messages that can be edited or gone back to have
 * numbers; every place that counts them asks here, or a number means another message there.
 */
export const opensNoTurn = (text: string): boolean =>
  text.startsWith("!") || (text.startsWith("/") && !beginsWithFile(text));
