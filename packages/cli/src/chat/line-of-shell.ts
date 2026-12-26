/** The line that a shell runs when a program starts it with one: `bash -lc LINE`, `sh -e -c LINE`, `bash -o pipefail -lc LINE`. */
import path from "node:path";
import { regExpExec, regExpReplace } from "../own-fields.js";

const SHELLS: ReadonlySet<string> = new Set("ash bash dash fish ksh mksh rbash sh zsh".split(" "));
/** The options of bash that take a file. */
const TAKES_A_FILE: ReadonlySet<string> = new Set(["--rcfile", "--init-file"]);
/** The options of fish whose value it runs, the first ones before the line. */
const RUN_BY_FISH = /^(?:-C|--(?:init-)?command)(?:=(.*))?$/s;

/** The longest line that is rated beside the call that starts it. */
export const LONGEST_RATED_LINE = 16_000;

/** A command of more words is not checked, so it does not run (too-many-words.ts). Linux starts no shell with a line of that size. */
export const MOST_WORDS = 125_000;
/** What the person reads then. It is the whole text of the refusal, and the chat's row about the step knows it by that. */
export const TOO_MANY_WORDS =
  "This command is too long to be checked: it has more than 125,000 words. It did not run, and nobody was asked.";

/** The text the shell reads as commands. Undefined for any other program and for a shell without a line. */
export function lineOfShell(argv: readonly string[]): string | undefined {
  // `wsl bash -lc LINE` and `wsl -d Ubuntu -- bash -lc LINE`: the shell of the Linux beside this Windows.
  const at = nameOf(argv[0]) === "wsl" ? argv.findIndex((word) => SHELLS.has(nameOf(word))) : 0;
  if (at < 0 || !SHELLS.has(nameOf(argv[at]))) return undefined;
  const isFish = nameOf(argv[at]) === "fish";
  const lines: string[] = [];
  let hasLine = false;
  let next = at + 1;
  for (; next < argv.length; next += 1) {
    const word = argv[next]!;
    if (word === "-" || word === "--") {
      next += 1;
      break;
    }
    const byFish = isFish ? regExpExec(RUN_BY_FISH, word) : null;
    if (byFish !== null) lines.push(byFish[1] ?? argv[(next += 1)] ?? "");
    else if (word.startsWith("--")) {
      if (TAKES_A_FILE.has(word)) next += 1;
    } else if (word.length > 1 && (word.startsWith("-") || word.startsWith("+"))) {
      if (word.startsWith("-") && word.includes("c")) hasLine = true;
      // `-o pipefail` and `-O extglob` take the next word, also inside `-lco`.
      next += [...word].filter((letter) => letter === "o" || letter === "O").length;
    } else break;
  }
  if (hasLine && argv[next] !== undefined) lines.push(argv[next]!);
  return lines.length === 0 ? undefined : lines.join("\n");
}

/** The name of a program without its folder, its version (`bash-5.2`) and `.exe`. */
const nameOf = (program: string | undefined): string =>
  regExpReplace(
    path.win32.basename(program ?? ""),
    /(?<=[a-z])-?(?:\d[\d.]*)?(?:\.exe)?$/i,
    "",
  ).toLowerCase();

/**
 * Whether `sign`, which stands in no quotes and behind no backslash, belongs to the shell and not to a word: `(ls ..)` is `ls ..`.
 * `word` is what stands directly in front of it, and `open` holds for each bracket that is open whether it was such a sign. The
 * brackets of `f()` and `$(` stay in their word, and so does `}`: glued to a word it is a letter of the name for the shell.
 */
export function isShellBracket(sign: string, word: string | undefined, open: boolean[]): boolean {
  // `!(ls ..)` is `! (ls ..)`.
  const opens = word === undefined || word === "!";
  if (sign === "(") open.push(opens);
  if (sign === "(") return opens;
  return sign === ")" && ((open.pop() ?? true) || word === undefined || !word.includes("("));
}
