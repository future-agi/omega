/**
 * Which place a card names for a command. What Omega finds in the words of a line can be text: `<\/h1>` in a check that runs
 * with `node <<'JS'` looks like the path `/h1`. The question stays, and a real place outside is always named: only where a
 * path is no place on this computer, and stands in the text of a program or in a tag of it alone, the card leaves it out.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { realPlace } from "./looking-commands.js";

const INTERPRETER = String.raw`(?:node|bun|deno|python[\d.]*|ruby|perl|php)`;
const QUOTED = String.raw`(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*')`;
const RUNS_THEM = "[$`]\\(|`";
/** `node -e "…"`: the text of a program as an argument. */
const PROGRAM = new RegExp(
  String.raw`(^|[;&|\n]\s*)(${INTERPRETER}(?:\s+-[\w-]+(?:=\S+)?)*\s+-{1,2}(?:e|c|p|pe|r|eval|print)[\s=]+)(${QUOTED})`,
  "gu",
);
/** `node <<'JS'` and the lines to `JS`. The program is the command right in front, and nothing gets what it prints. */
const PROGRAM_BELOW = new RegExp(
  String.raw`(^|[;&\n]\s*)(${INTERPRETER}(?:\s+-[\w-]*(?:=\S+)?)*\s*<<-?\s*(["'])(\w+)\3[ \t]*\n)([\s\S]*?\n)?[ \t]*\4(?=\n|$)`,
  "gu",
);
/** Who hands a text to a shell, or to another computer, can mean each path in it. */
const HANDS_ON =
  /\b(?:(?:ba|z|da|k|fi|c|tc)?sh|eval|source|ssh|su|sudo|docker|podman|kubectl|xargs|watch|parallel|env)\b/u;

/** Whether `place` is in `command` only text of a program, and no place on this computer. When in doubt it is one. */
export function isTextOfProgram(command: string, place: string): boolean {
  if (!/^\/[^/]/u.test(place) || !command.includes(place) || HANDS_ON.test(command)) return false;
  const besidePrograms = command
    .replace(PROGRAM_BELOW, "$1$2")
    .replace(PROGRAM, (all: string, before: string, start: string, text: string) =>
      text.startsWith('"') && new RegExp(RUNS_THEM, "u").test(text) ? all : `${before}${start}`,
    );
  if (besidePrograms.includes(place) || existsSync(place)) return false;
  // `</h1>` and `<\/h1>`. Every other path of a program can be one that it is about to make, with all the folders on the way:
  // it is left out only when nothing of it is there.
  const parts = command.split(place);
  const isTag =
    /^\/[a-z][\w-]*$/iu.test(place) &&
    parts.every(
      (part, at) =>
        (at === parts.length - 1 || /<\\?$/u.test(part)) && (at === 0 || part.startsWith(">")),
    );
  return isTag || !existsSync(`/${place.split("/")[1]}`);
}

/** Whether a command runs in the open folder itself, which the first line of the card names. */
export const isOpenFolder = (root: string | undefined, cwd: string): boolean =>
  root !== undefined && realPlace(path.resolve(root, cwd)) === realPlace(path.resolve(root));
