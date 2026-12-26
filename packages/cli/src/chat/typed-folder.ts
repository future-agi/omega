/**
 * The folder in which the lines behind `!` run. A line that is only `cd src` changes it for the lines after it, as in a shell.
 * Each `!` line is a program of its own, so nothing else would remember it. It stays inside the folder that is open in the
 * chat, where alone a command may start, and the commands of the model are not touched by it.
 */
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isPathInsideRoot } from "@omega/core";
import { nameOnScreen } from "./terminal-text-sanitizer.js";

export interface TypedFolder {
  /** Below the open folder, `.` for that folder itself. */
  readonly now: string;
  /** Goes to where `cd` with these words leads, and says so, or why not. */
  readonly go: (words: readonly string[]) => TypedMove;
  /** Why no line can run there any more. Nothing runs in another folder than the person thinks. */
  readonly gone: () => string | undefined;
  /** The line as a shell in the open folder would need it: for the card, the saved answers and the model. */
  readonly withPlace: (line: string) => string;
  /** Said once in a chat, behind a line such as `cd src && ls`: in a shell the next one would run in `src`. */
  readonly afterCd: (line: string) => string | undefined;
}

export interface TypedMove {
  readonly moved: boolean;
  readonly said: string;
}

/** `root`: the folder that is open in the chat. */
export function createTypedFolder(root: string): TypedFolder {
  let now = ".";
  let before = ".";
  let isSaid = false;
  const shop = nameOnScreen(path.basename(root)) || "this folder";
  const said = (folder: string): string => (folder === "." ? shop : nameOnScreen(folder));
  const isFolder = (place: string): boolean => {
    try {
      return (
        statSync(place).isDirectory() && isPathInsideRoot(realpathSync(root), realpathSync(place))
      );
    } catch {
      return false;
    }
  };
  const no = (why: string): TypedMove => ({ moved: false, said: why });
  return {
    get now() {
      return now;
    },
    go: (words) => {
      const [typed = root] = words; // alone it leads home, and that is the open folder here
      if (words.length > 1) return no("cd takes one folder. Put a name with blanks in quotes.");
      const place = typed === "-" ? path.join(root, before) : path.resolve(root, now, typed);
      if (typed.startsWith("~") || !isPathInsideRoot(root, place) || leadsOutside(root, place))
        return no(
          `A line behind ! stays in ${shop}, the folder that is open here. /cd opens another one.`,
        );
      if (!isFolder(place)) return no(`There is no folder ${nameOnScreen(typed)} in ${said(now)}.`);
      before = now;
      now = path.relative(root, place).split(path.sep).join("/") || ".";
      return { moved: true, said: `The lines behind ! run in ${said(now)} now.` };
    },
    gone: () =>
      now === "." || isFolder(path.join(root, now))
        ? undefined
        : `${said(now)} is not there any more, so nothing ran. ! cd goes back to ${shop}.`,
    afterCd: (line) => {
      if (isSaid || !/(?:^|[;&|(]\s*)cd\s+[^\s;&|]/u.test(line)) return undefined;
      isSaid = true;
      return `The next line runs in ${said(now)} again. Only a line that is nothing but cd stays there.`;
    },
    withPlace: (line) => (now === "." ? line : `cd ${quoted(now)} && ${line}`),
  };
}

/** A link on the way leads out of the open folder. */
function leadsOutside(root: string, place: string): boolean {
  try {
    return !isPathInsideRoot(realpathSync(root), realpathSync(place));
  } catch {
    return false; // it is not there
  }
}

const quoted = (folder: string): string =>
  /^[\w./@+-]+$/u.test(folder) && !folder.startsWith("-")
    ? folder
    : `'${folder.replaceAll("'", "'\\''")}'`;
