/**
 * @module program-names
 *
 * Windows starts `git.exe`, `GIT` and `git` as the same program, and macOS starts `GIT` as `git`. A line is judged as it is
 * written and once more with the plain names, and the stricter answer counts. On Linux these are different programs.
 *
 * The core and the CLI package each have this file, with the same text (chat/program-names.test.ts in the CLI checks it).
 */

/** What a shell takes out of a word: quotes, and a backslash, also at the end of a line. */
const JOINT = String.raw`(?:["'$]|\\(?:\r?\n)?)*`;
/**
 * What Windows may leave out of a program's name, at the end of a word: `.exe`, also in parts (`"git".exe`) or with dots after it.
 * The empty group at the end holds where the word ends. It is no condition, so a long run of endings is read only once.
 */
const NAME_ENDING = new RegExp(
  String.raw`(?<=[\p{L}\p{N}_+-])${JOINT}(?:\.${JOINT}(?:${["exe", "com", "cmd", "bat"].map((ending) => [...ending].join(JOINT)).join("|")})["']*)+(?:\.["']*)*(?:(?=["'\x60\s;&|()<>{}]|$)()|)`,
  "giu",
);
/** A path in quotes up to its last name, which may hold blanks; or a word; or one character that ends a command or a quote. */
const WORD_OR_BREAK =
  /(?<=["'])(?:[a-z]:|~|\.{1,2})?[\\/](?:(?:(?!\s-|\s[\\/])[^"'`\n;&|(){}:=<>\\/])*[\\/])*[^\s"'`;&|(){}<>\\/]+|(?:\\[ \t]|[^\s;&|(){}`"'])+|[;&|(){}`"'\n]/giu;
/** What may stand before a program in the same command: an assignment, an option, a number (`timeout 5`), a redirection, a word of the shell or a program that starts it. */
const BEFORE_PROGRAM =
  /^(?:[a-z_]\w*=.*|-.*|\d+[smhd]?|\d*[<>].*|\/[a-z]|!|if|then|elif|else|while|until|do|coproc|(?:.*\/)?(?:sudo|doas|env|command|builtin|eval|exec|nohup|nice|ionice|time|timeout|xargs|stdbuf|setsid|caffeinate|taskset|chroot|busybox|winpty|start|cmd))$/iu;
/** An option after which `find` names a program. */
const NAMES_PROGRAM = /^-(?:exec|ok)(?:dir)?$/u;
const PLAIN_WORD = /^\\?[a-z][\w+\\-]*(?:\.\d+)*$/iu;

/** `line` with the plain names of the programs in it, or `line` itself where they are plain or this system has only one name for each. */
export function withPlainProgramNames(line: string): string {
  if (process.platform !== "win32" && process.platform !== "darwin") return line;
  const short =
    process.platform === "win32"
      ? line.replace(NAME_ENDING, (ending: string, wordEnds: string | undefined) =>
          wordEnds === undefined && !/["']$/u.test(ending)
            ? ending
            : ending.replace(/[^"']/gu, "").replace(/(["'])\1/gu, ""),
        )
      : line;
  if (!/[A-Z]/u.test(short)) return short;
  let atProgram = true;
  let afterOption = false;
  return short.replace(WORD_OR_BREAK, (word, at: number) => {
    if (/^[;&|(){}`"'\n]$/u.test(word)) {
      atProgram = true;
      afterOption = false;
      return word;
    }
    if (!atProgram) {
      atProgram = NAMES_PROGRAM.test(word);
      return word;
    }
    // The word after an option may be its value (`sudo -u bob`) or the program itself.
    atProgram = afterOption || BEFORE_PROGRAM.test(word);
    afterOption = word.startsWith("-");
    const folder =
      Math.max(word.lastIndexOf("/"), /^[a-z]:/iu.test(word) ? word.lastIndexOf("\\") : -1) + 1;
    const name = word.slice(folder);
    if (short.startsWith("${", at - 2)) return word; // the name of a variable: `${PATH}` and `${path}` are two of them
    return PLAIN_WORD.test(name) ? word.slice(0, folder) + name.toLowerCase() : word;
  });
}

/** What `judge` says of the line and of its plain names: the first answer that is one. */
export function firstOfBothNames<T>(
  line: string,
  judge: (line: string) => T | undefined,
): T | undefined {
  const plain = withPlainProgramNames(line);
  return judge(line) ?? (plain === line ? undefined : judge(plain));
}
