/**
 * Two ways a line gives a word a meaning its text does not show: another program behind a known name
 * (`hash -p ./bin/tool npm`), and a declaration that sets more names than it spells (`export $KV`).
 */
import { regExpExec, regExpTest } from "./own-fields.js";
import type { OmegaShellCommandWordDetails } from "./worker-command-segments.js";

/** The names a line gives to other programs. */
export interface ShellRenames {
  /** Names that may start the launcher. */
  readonly launchers: Set<string>;
  /** Names of a program only the environment shows (`alias t="$TOOL"`). */
  readonly unknown: Set<string>;
  /** Files the line makes from the launcher's own (`cp ./bin/omega x`), each by its last part. */
  readonly copies: Set<string>;
  /** Names that may stand for a word of its command (`alias d=deploy`). */
  readonly words: Set<string>;
  /** The line gives a program to a name it does not show, so any name may start the launcher. */
  any: boolean;
}

/** How the caller reads one word: whether it may be the launcher, or the word this is about. */
export interface ShellRenameReader {
  readonly mayLaunch: (text: string, literal: string | undefined) => boolean;
  readonly isUnknown: (text: string, literal: string | undefined) => boolean;
  readonly mayBeWord: (text: string, literal: string | undefined) => boolean;
}

/** The shells' own tables of names: bash's two, and zsh's. */
const NAME_TABLE =
  /^(?:BASH_CMDS|BASH_ALIASES|commands|aliases|galiases|functions)(?:\[([^\]]*)\])?\+?=/;
const BASH_TABLE = /^BASH_(?:CMDS|ALIASES)\b/;
const EXPANDS = /[$`]/;
/** What may stand before a builtin, also in a shell call whose script lost its quotes (`bash -c hash -p …`). */
const LEADS_ON = /^(?:command|builtin|time|bash|sh|zsh|-.*)$/;

/** The builtins that set a variable, or an element of one, that their words name. */
const SETS_BY_NAME = /^(?:export|readonly|declare|typeset|local|printf|read|mapfile|readarray)$/;

/** The index of the builtin a command runs, behind what may stand before one. Only its first words are read. */
function builtinWord(literals: readonly (string | undefined)[]): number {
  let at = 0;
  while (literals[at] !== undefined && LEADS_ON.test(literals[at]!)) at += 1;
  return at;
}

/** The program of a path: only its last part names it, unless an unquoted expansion may split the word. */
function pathProgram(
  text: string,
  literal: string | undefined,
  splits: boolean,
): readonly [string, string | undefined] {
  if (literal !== undefined || splits) return [text, literal];
  const last = text.slice(text.lastIndexOf("/") + 1);
  return EXPANDS.test(last) || last.includes("}") ? [text, undefined] : [last, last];
}

/**
 * Note the names one command gives to other programs. Returns whether a name now starts a file the command names, as a
 * folder in front of `PATH` can do.
 */
export function noteRenames(
  words: OmegaShellCommandWordDetails,
  renames: ShellRenames,
  reader: ShellRenameReader,
): boolean {
  const { texts, literals, splits, assignments } = words;
  const launches = (text: string, literal: string | undefined): boolean =>
    reader.mayLaunch(text, literal) || (literal !== undefined && renames.launchers.has(literal));
  const unknown = (text: string, literal: string | undefined): boolean =>
    reader.isUnknown(text, literal) || (literal !== undefined && renames.unknown.has(literal));
  const add = (name: string | undefined, names = renames.launchers): void => {
    if (name === undefined || EXPANDS.test(name)) renames.any = true;
    else names.add(name);
  };
  const alias = (name: string | undefined, value: string, literal: boolean): void => {
    const parts = value.split(/\s+/).filter((part) => part !== "");
    if (parts.some((part) => launches(part, literal ? part : undefined))) add(name);
    else if (parts.some((part) => unknown(part, literal ? part : undefined)))
      add(name, renames.unknown);
    if (
      name !== undefined &&
      parts.some(
        (part) => reader.mayBeWord(part, literal ? part : undefined) || renames.words.has(part),
      )
    )
      renames.words.add(name);
  };
  let startsFile = false;
  const at = builtinWord(literals);
  const program = literals[at] ?? "";
  // `BASH_CMDS['npm']=…`, with its key in quotes, reads as the command's first word.
  let set = at;
  while (texts[set]?.includes("]") === true && regExpTest(NAME_TABLE, texts[set]!)) set += 1;
  const settings = regExpTest(SETS_BY_NAME, program) ? texts : texts.slice(at, set);
  for (const text of [...assignments, ...settings]) {
    const table = regExpExec(NAME_TABLE, text);
    if (table === null) {
      if (BASH_TABLE.test(text) || /=BASH_(?:CMDS|ALIASES)$/.test(text))
        renames.any = startsFile = true;
      continue;
    }
    const value = text.slice(table[0].length);
    if (/^BASH_CMDS|^commands/.test(text)) startsFile = true;
    if (table[1] === undefined) renames.any = true;
    else alias(table[1].replace(/['"]/g, ""), value, !EXPANDS.test(value));
  }
  if (program !== "hash" && program !== "alias" && program !== "enable") return startsFile;
  const option = (letter: string): number =>
    literals.findIndex(
      (word, index) => index > at && new RegExp(`^-[A-Za-z]*${letter}`).test(word ?? texts[index]!),
    );
  if (program !== "enable") {
    for (let index = at + 1; index < texts.length; index += 1) {
      const equals = texts[index]!.indexOf("=");
      if (equals <= 0) {
        if (program === "alias" && literals[index] === undefined) renames.any = true;
        continue;
      }
      alias(
        texts[index]!.slice(0, equals),
        texts[index]!.slice(equals + 1),
        literals[index] !== undefined,
      );
    }
  }
  if (program === "alias") return startsFile;
  const given = option(program === "hash" ? "p" : "f");
  if (given < 0) return startsFile;
  // `hash -p FILE NAME…` and `enable -f FILE NAME…`, the file also joined to the option. What a loaded file does is its own.
  const joined = /^-[A-Za-z]*?[pf](.+)$/s.exec(texts[given]!)?.[1];
  const file = joined === undefined ? given + 1 : given;
  const started = pathProgram(
    joined ?? texts[file] ?? "$",
    joined === undefined || literals[given] === undefined ? literals[file] : joined,
    splits[file] === true,
  );
  const names =
    program === "enable" || launches(...started)
      ? renames.launchers
      : unknown(...started)
        ? renames.unknown
        : undefined;
  if (names !== undefined)
    for (let index = file + 1; index < texts.length; index += 1) add(literals[index], names);
  return true;
}

/** Programs that make their last operand from the ones before it. */
const COPIES = /^(?:cp|mv|ln|link|install)$/;

/** Note the file a command makes from the launcher's own program, copied or linked. `isLauncher` reads one source, `pathsOf` a new name that may be a variable's. */
export function noteCopies(
  { texts, literals, writes }: OmegaShellCommandWordDetails,
  copies: Set<string>,
  isLauncher: (text: string) => boolean,
  pathsOf: (text: string) => readonly string[],
): void {
  const program = literals[0]?.slice(literals[0].lastIndexOf("/") + 1) ?? "";
  const isCat = program === "cat" && writes !== undefined;
  if (!isCat && !COPIES.test(program)) return;
  const operands = texts.slice(1).filter((text) => !text.startsWith("-"));
  const made = isCat ? writes : operands.splice(-1);
  if (!operands.some(isLauncher)) return;
  for (const file of made.flatMap(pathsOf)) {
    const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
    if (name !== "" && !EXPANDS.test(name)) copies.add(name);
  }
}

/** The builtins that set the variables they name. */
export const SHELL_DECLARATIONS: ReadonlySet<string> = new Set([
  "export",
  "readonly",
  "declare",
  "typeset",
  "local",
]);
const NAMES_ONE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

/** The index of a command's declaration word, also behind `command` and `builtin`, or -1. */
export function declarationWord(literals: readonly (string | undefined)[]): number {
  const at = builtinWord(literals);
  return SHELL_DECLARATIONS.has(literals[at] ?? "") ? at : -1;
}

/**
 * Whether a command sets variables whose names come out of an expansion: `export $KV`, or `\export a=$b`, where bash splits
 * the value because the declaration is not written plainly. `spelled` tells whether the line itself holds that text.
 */
export function setsUnseenNames(
  { texts, literals, splits, assigns }: OmegaShellCommandWordDetails,
  spelled: (text: string) => boolean,
): boolean {
  const at = declarationWord(literals);
  if (at >= 0)
    return texts.some(
      (text, index) =>
        index > at &&
        literals[index] === undefined &&
        !(at === 0 && assigns[index] === true) &&
        (splits[index] === true || !NAMES_ONE.test(text)) &&
        spelled(text),
    );
  if (literals[0] === "printf" && literals[1]?.startsWith("-v") === true)
    return literals[1] === "-v" && literals[2] === undefined && spelled(texts[2] ?? "");
  const named = (text: string, index: number): boolean =>
    literals[index] === undefined && !text.includes("$(") && !text.includes("`") && spelled(text);
  if (literals[0] === "getopts") return named(texts[2] ?? "", 2);
  return (
    /^(?:read|mapfile|readarray)$/.test(literals[0] ?? "") &&
    texts.some((text, index) => index > 0 && named(text, index))
  );
}

/**
 * Whether an `eval` sets a variable whose name (`eval "$k=$v"`), or whose whole assignment (`eval "$kv"`), is in a variable
 * of the line. `setsMore` tells whether a variable's value holds an assignment.
 */
export function evalSets(
  { texts, literals }: OmegaShellCommandWordDetails,
  readsLine: (text: string) => boolean,
  setsMore: (name: string) => boolean,
): boolean {
  if (literals[0] !== "eval") return false;
  return texts.some((text, index) => {
    if (index === 0 || literals[index] !== undefined || !readsLine(text)) return false;
    const whole = /^\s*\$\{([A-Za-z_]\w*)\}/.exec(text)?.[1];
    return /^\s*\w*\$\{\w+\}[\w${}]*=/.test(text) || (whole !== undefined && setsMore(whole));
  });
}

/** One program of a substitution that hands on what files hold: `$(grep -v '^#' .env | xargs)`. */
const FILE_STAGE = String.raw`(?:(?:cat|e?grep|head|tail|sort|uniq|cut)(?:\s+(?:'[^']*'|"[^"$${"`"}]*"|[^\s'"()<>$${"`"};&|]+))*|sed(?:\s+-[Enr]+)*\s+'(?:s/[^'/]*//[gI]*|/[^'/]*/d)(?:;\s*(?:s/[^'/]*//[gI]*|/[^'/]*/d))*'(?:\s+[^\s'"()<>$${"`"};&|]+)*|xargs(?:\s+-(?:0|r|d\s*'\\n'))*)`;
const FILE_READ = new RegExp(
  String.raw`\$\(\s*(?:<\s*[^\s'"()<>$${"`"};&|]+|${FILE_STAGE}(?:\s*\|\s*${FILE_STAGE})*)\s*\)`,
  "g",
);

/** Whether every substitution of the line only hands on what files hold: the environment's text, not the line's. */
export function substitutesOnlyFiles(line: string): boolean {
  return !/\$\(|`/.test(line.replace(FILE_READ, ""));
}
