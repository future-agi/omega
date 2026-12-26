/**
 * @module windows-programs
 *
 * Which files a program started on Windows may open: `cmd /c TEXT` and PowerShell read their text by rules of their own, and a
 * program there gets a pattern as it is written and looks for the files itself. A word that is known to name a protected file is
 * refused; one that names a file nobody can tell from the text is asked about.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { askDisk, openedSpelling } from "./disk-paths.js";
import { regExpExec, regExpTest } from "./own-fields.js";
import {
  fieldGlobSegments,
  type GlobSegment,
  literalSegments,
  matchGlobSegment,
} from "./shell-line-glob.js";
import { pathsOfAddress, windowsSpellings } from "./windows-paths.js";

export type WindowsValues = Readonly<Record<string, string | undefined>>;

/** What is asked of the sandbox while the words are read. */
export interface WindowsChecks {
  readonly env: WindowsValues;
  /** The folders for temporary files, where Git Bash has its `/tmp`. */
  readonly temp: readonly string[];
  readonly targets: readonly { readonly path: string; readonly matched: string }[];
  /** Names that are protected in every folder. */
  readonly names: readonly string[];
  readonly protectedPathOf: (absolute: string) => Promise<string | undefined>;
  /** Where a path really leads, undefined for one that is not there. */
  readonly realPath: (absolute: string) => Promise<string | undefined>;
}

/** A word that a program may open, as it is written once its values are filled in. */
interface OpenedWord {
  readonly text: string;
  /** The program surely opens what a pattern finds; for another one a pattern is asked about. */
  readonly isSure: boolean;
  /** The program looks for the name in every folder below, too (`findstr /s`). */
  readonly isDeep: boolean;
  /** Read out of a longer word (`/f:NAME`) or a text, so that nobody else looks at it. */
  readonly isPart: boolean;
  /** Where the program may run. */
  readonly folders: ReadonlySet<string>;
}

interface Reading {
  /** Where the command starts, and every folder a `cd` of it leads to. */
  readonly folders: Set<string>;
  /** Where it may be now: after `cd src &&` only there, for a `cd` that fails ends the row. */
  now: ReadonlySet<string>;
  readonly words: OpenedWord[];
  readonly questions: Set<string>;
  readonly started: StartedInText[];
}

/** A program that a text for cmd or PowerShell starts, with its words, and the folders it may run in. */
export interface StartedInText {
  readonly words: readonly string[];
  readonly folders: readonly string[];
}

const setOf = (names: string): ReadonlySet<string> => new Set(names.split(" "));

/** Programs that open each file a pattern finds. */
const OPENS_PATTERNS = setOf(
  "type more copy move del erase ren rename print findstr find sort fc comp xcopy robocopy certutil forfiles expand compact cipher " +
    "cat head tail tac less cp mv rm ln cut uniq nl od xxd hexdump strings base64 diff cmp tee tar bsdtar zip gzip grep egrep fgrep sed " +
    "awk gawk perl wc md5sum sha1sum sha256sum rsync scp get-content gc copy-item cpi move-item mi select-string sls " +
    "import-csv import-clixml get-filehash",
);
/** Commands of cmd whose words are text, no files. */
const TAKES_TEXT = setOf(
  "echo echo. rem set title cls ver exit date time prompt color setlocal endlocal path pause goto vol verify shift",
);
/** Commands of cmd that only show the names a pattern finds. */
const LISTS = setOf("dir where tree");
/** Options whose value says what a program leaves out. */
const LEAVES_OUT = setOf(
  "--ignore --ignore-dir --ignore-glob --ignore-pattern --exclude --exclude-dir --extend-exclude --testPathIgnorePatterns " +
    "--coveragePathIgnorePatterns --modulePathIgnorePatterns --watchPathIgnorePatterns",
);
const CHANGES_FOLDER = setOf("cd chdir pushd set-location sl push-location");
const BASH_LIKE = setOf("bash sh dash zsh");
const POWERSHELL = setOf("powershell pwsh");

const EVERY_NAME = /^[*?]+(?:\.[*?]+)?$/;
const WILDCARD = /[*?[{]/;
/** Stands in a word for the folder the command runs in, and for a value nobody can tell from the text. */
const HERE = "\u0001";
const NOT_KNOWN = "\u0002";
/** A `$` in single quotes, which PowerShell leaves as it is. */
const PLAIN_DOLLAR = "\u0003";

const VALUE_NOT_KNOWN = "a file whose name is known only when the command runs";
const PATTERN_FINDS =
  "a pattern that finds a protected file, for a program that may open what it finds";
const TEXT_NOT_SEEN = "cmd or PowerShell gets its commands from somewhere else than this line";
const TOO_MANY = "more words than are read for programs on Windows";
const OWN_SHARE_WORD =
  "a path through a share of this computer: its folder is not known, so it may be a protected file";

const MAX_WORDS = 20_000;
const MAX_FOLDERS = 64;
const MAX_DEPTH = 6;
/** So many names of a protected folder are compared with a pattern for every folder below; past it the pattern counts as finding one. */
const MAX_LISTED = 500;

/** The name of a program without its folder and its ending. `C:` alone is a command of cmd: it goes to that drive. */
export const windowsProgramName = (word: string): string => {
  const name = word.replace(/^@+/, "");
  if (regExpTest(/^[a-z]:$/i, name)) return name.toLowerCase();
  return path.win32
    .basename(name)
    .replace(/\.(?:exe|cmd|bat|com)\.*$/i, "")
    .toLowerCase();
};

const valueOf = (env: WindowsValues, name: string): string | undefined => {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) if (key.toLowerCase() === wanted) return value;
  return undefined;
};

/** Values that Windows and cmd give a program although its environment does not name them. */
const GIVEN_BY_WINDOWS =
  "COMSPEC HOMEDRIVE HOMEPATH LOGONSERVER PATH PATHEXT SYSTEMDRIVE SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR".split(
    " ",
  );

/** `env` with those values as Omega itself has them, and with any other name Omega has: so a path behind such a name is known, too. */
export function withWindowsValues(env: WindowsValues): WindowsValues {
  const out: Record<string, string | undefined> = { ...env };
  const known = new Set(Object.keys(env).map((name) => name.toLowerCase()));
  for (const name of [...GIVEN_BY_WINDOWS, ...Object.keys(process.env)])
    if (!known.has(name.toLowerCase())) out[name] = valueOf(process.env, name);
  const system = valueOf(out, "systemroot");
  if (valueOf(out, "comspec") === undefined && system !== undefined)
    out.COMSPEC = `${system}\\System32\\cmd.exe`;
  return out;
}

/** `%NAME%`, `%NAME:~2,3%` and `%NAME:a=b%` as cmd fills them in before it reads the text. */
function filledForCmd(text: string, env: WindowsValues): string {
  // With one of these a value is read once more, late, or by another cmd that has it.
  const mayChange = regExpTest(/(?:^|[\s&|(@])(?:call|set)[\s"]|\s\/v(?::on)?\b/i, text);
  const fill = (
    whole: string,
    sign: string,
    name: string,
    part: string | undefined,
    at: number,
    all: string,
  ): string => {
    const folder = regExpTest(/^(?:cd|__cd__|=[a-z]:)$/i, name);
    if (folder && part === undefined) return `${HERE}${regExpTest(/^__/, name) ? "\\" : ""}`;
    if (regExpTest(/^(?:date|time|random|errorlevel|cmdextversion|=exitcode)$/i, name)) return "0";
    const system = valueOf(env, "systemroot");
    const isApp = regExpTest(/^__appdir__$/i, name) && system !== undefined;
    const value = folder ? undefined : isApp ? `${system}\\System32\\` : valueOf(env, name);
    if (value === undefined && part === ":" && !mayChange) return whole; // `%gd:%s` of git holds no value
    if (value === undefined) {
      // `--format=%h%s` holds no value; a name in front of a folder, or at the end, would be one.
      const isNamed = regExpTest(/^(?:[\\/%!"'\s&|<>),;=]|$)/, all.slice(at + whole.length));
      return mayChange || sign === "!" || part !== undefined || isNamed ? NOT_KNOWN : whole;
    }
    if (part === undefined) return value;
    const cut = /^:~(-?\d+)(?:,(-?\d+))?$/.exec(part);
    if (cut !== null) {
      const rest = value.slice(Number(cut[1]));
      return cut[2] === undefined ? rest : rest.slice(0, Number(cut[2]));
    }
    const change = /^:([^=]+)=(.*)$/.exec(part);
    if (change === null || change[1]!.startsWith("*")) return NOT_KNOWN;
    const wanted = change[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return value.replace(new RegExp(wanted, "gi"), () => change[2]!);
  };
  return text.replace(
    /([%!])(=[a-z]:|=?[^%!\s:=]+)(:[^%!\n]*)?\1/gi,
    (
      whole: string,
      sign: string,
      name: string,
      part: string | undefined,
      at: number,
      all: string,
    ) => fill(whole, sign, name, part, at, all),
  );
}

/** What PowerShell fills in: values of the environment, the home folder and the folder it runs in. Any other `$NAME` is not known. */
function filledForPowerShell(word: string, env: WindowsValues): string {
  const home = valueOf(env, "userprofile") ?? valueOf(env, "home") ?? NOT_KNOWN;
  return word
    .replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, "")
    .replace(/^~(?=[\\/]|$)/, () => home)
    .replace(/\$(?:\{([\w:]+)\}|((?:env:)?\w+))/gi, (_, braces?: string, plain?: string) => {
      const name = braces ?? plain ?? "";
      if (regExpTest(/^env:/i, name)) return valueOf(env, name.slice(4)) ?? NOT_KNOWN;
      if (regExpTest(/^home$/i, name)) return home;
      return regExpTest(/^pwd$/i, name) ? HERE : NOT_KNOWN;
    })
    .replaceAll(PLAIN_DOLLAR, "$");
}

interface TextCommands {
  readonly commands: string[][];
  /** For each command whether `&&` stands behind it. */
  readonly goesOn: ReadonlySet<number>;
  /** The files behind `<` and `>`. */
  readonly targets: string[];
  /** What one command shows is handed to another one or to a file, or a loop reads it. */
  readonly handsOn: boolean;
}

/**
 * The commands of a text, each as its words without quotes. `escape` makes the next sign a plain one. For cmd a `(` inside a word is a
 * plain sign, and so is a `)` that closes nothing.
 */
function commandsOf(
  text: string,
  escape: string,
  parts: RegExp,
  ends: RegExp,
  quotes: string,
): TextCommands {
  const commands: string[][] = [[]];
  const targets: string[] = [];
  const goesOn = new Set<number>();
  let word: string | undefined;
  let quote = "";
  let redirect = "";
  let handsOn = false;
  const isCmd = escape === "^";
  let open = 0;
  const isPlainBracket = (sign: string) =>
    isCmd &&
    ((sign === "(" && word !== undefined && !regExpTest(/^@+$/, word)) ||
      (sign === ")" && open === 0));
  const endWord = () => {
    if (word === undefined) return;
    if (redirect === "") commands.at(-1)!.push(word);
    else targets.push(word);
    handsOn ||= redirect === ">" && !regExpTest(/^(?:nul|\$null)$/i, word);
    redirect = "";
    word = undefined;
  };
  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i]!;
    if (quote !== "") {
      if (sign === quote) quote = "";
      else if (sign === escape && quote === '"' && escape === "`") word += text[(i += 1)] ?? "";
      else word += sign === "$" && quote === "'" ? PLAIN_DOLLAR : sign;
    } else if (quotes.includes(sign)) {
      quote = sign;
      word ??= "";
    } else if (sign === escape) {
      word = (word ?? "") + (text[(i += 1)] ?? "");
    } else if (regExpTest(ends, sign) && !isPlainBracket(sign)) {
      endWord();
      open += sign === "(" ? 1 : sign === ")" && open > 0 ? -1 : 0;
      if (sign === "&" && text[i + 1] === "&" && text[i + 2] !== "&") {
        goesOn.add(commands.length - 1);
        i += 1;
      }
      handsOn ||= sign === "|";
      commands.push([]);
    } else if (sign === "<" || sign === ">") {
      endWord();
      redirect = sign;
      const other = /^>?&\d/.exec(text.slice(i + 1))?.[0]; // `2>&1` names no file
      if (other !== undefined) redirect = "";
      i += other?.length ?? 0;
    } else if (regExpTest(parts, sign) && !(sign === "=" && word?.startsWith("--") === true)) {
      endWord();
    } else word = (word ?? "") + sign;
  }
  endWord();
  return { commands, targets, handsOn, goesOn };
}

/** Whether a program is named without a folder, or in one where Windows or Git for Windows has it: a project may hold another one of that name. */
const isInstalled = (word: string): boolean =>
  !regExpTest(/[\\/]/, word) ||
  regExpTest(
    /^[a-z]:[\\/](?:windows[\\/](?:system32|sysnative)[\\/]openssh|(?:program files(?: \(x86\))?[\\/])?git[\\/]usr[\\/]bin)[\\/][^\\/]+$/i,
    word,
  );

const isOption = (word: string): boolean => regExpTest(/^(?:-|\/{1,2}[a-z?]+(?::|$))/i, word);

/** What a word gives an option: `/f:list`, `-flist`, `--file=list`, `-Path:list`; and the path in a `file:` address. */
function partsOf(word: string): string[] {
  const equals = word.indexOf("=");
  const option = /^(?:\/{1,2}[a-z]+:|-[a-z]+:|-[a-z](?!-))(.+)$/is.exec(word)?.[1];
  return [
    ...(equals > 0 ? [word.slice(equals + 1)] : []),
    ...(option === undefined ? [] : [option]),
    ...pathsOfAddress(word),
  ];
}

/**
 * The words of one command that surely name no file it opens: a text to search for where no option in front of it could be one, what
 * `zip -x` and `--exclude=` leave out, and what cmd only lists. Everything else counts as opened.
 */
function opensNothing(
  program: string,
  words: readonly string[],
  isCmd: boolean,
  handsOn: boolean,
): Set<number> {
  const out = new Set<number>();
  if (TAKES_NO_FILE.has(program)) return new Set(words.keys());
  for (const [at, word] of words.entries()) {
    if (regExpTest(WEB_ADDRESS, word)) out.add(at);
    // A key that ssh signs in with is used, and its text is shown to nobody.
    if (regExpTest(/^(?:ssh|scp|sftp|ssh-add|ssh-copy-id)$/, program) && isInstalled(words[0]!)) {
      if (
        program === "ssh-add" ||
        regExpTest(/^-(?:[46AaCfGgKkMNnqsTtVvXxYy]*i.|oIdentityFile=)|^IdentityFile=/, word)
      )
        out.add(at);
      else if (regExpTest(/^-[46AaCfGgKkMNnqsTtVvXxYy]*i$/, word)) out.add(at + 1);
    }
    // A program that finds no files itself gets what it is to leave out as a text.
    if (OPENS_PATTERNS.has(program) || !LEAVES_OUT.has(word.split("=", 1)[0]!)) continue;
    out.add(word.includes("=") ? at : at + 1);
  }
  const has = (option: RegExp) => words.some((word) => regExpTest(option, word));
  if (isCmd && !handsOn && LISTS.has(program)) for (const at of words.keys()) out.add(at);
  if (program === "findstr" || (isCmd && program === "find")) {
    const isPlain = (word: string) => regExpTest(/^[-/]{1,2}(?:[belrsixvnmopc]+|offline)$/i, word);
    const at = words.findIndex((word, index) => index > 0 && !isPlain(word));
    if (at > 0 && !regExpTest(/^[-/]/, words[at]!) && !has(/^[-/]{1,2}[a-z]*[cgf]:/i)) out.add(at);
  }
  // `find` shows the names it tests, and no text, unless it runs a program.
  if (program === "find" && !isCmd && !has(/^-(?:exec|ok)/))
    for (const [at, word] of words.entries())
      if (regExpTest(/^-(?:i?(?:name|path|wholename|regex)|l?name)$/, word)) out.add(at + 1);
  if (program === "rg" && !has(/^(?:-[a-z]*[ef]|--(?:reg|file))/i)) out.add(1);
  if (program === "zip") {
    const from = words.indexOf("-x");
    if (from > 0)
      for (let at = from + 1; at < words.length && !regExpTest(/^[-@]/, words[at]!); at += 1)
        out.add(at);
  }
  if (regExpTest(/^(?:tar|bsdtar|grep|rsync|du)$/, program))
    for (const [at, word] of words.entries())
      if (regExpTest(/^--exclude(?:-dir)?=/, word)) out.add(at);
  if (program === "select-string" || program === "sls")
    for (const [at, word] of words.entries()) if (regExpTest(/^-pattern$/i, word)) out.add(at + 1);
  return out;
}

function open(
  text: string,
  isSure: boolean,
  isDeep: boolean,
  reading: Reading,
  isPart = false,
): void {
  if (text === "") return;
  if (reading.words.length < MAX_WORDS)
    reading.words.push({ text, isSure, isDeep, isPart, folders: reading.now });
  else reading.questions.add(TOO_MANY);
}

/** cmd ends the name of a command of its own at these signs: `cd..`, `type\x`, `echo.`. */
const OWN_COMMAND =
  /^(@*(?:call|cd|chdir|copy|del|dir|echo|erase|for|if|md|mkdir|mklink|move|popd|pushd|rd|rem|ren|rename|rmdir|set|start|title|type))(?=[.\\/:"+[\],;=])(.+)$/is;

/** The command behind the condition of an `if`, and the name its `exist` asks for. */
function behindIf(words: readonly string[]): {
  readonly rest: readonly string[];
  readonly asked?: string;
} {
  let at = 1;
  while (regExpTest(/^(?:\/i|not)$/i, words[at] ?? "")) at += 1;
  const test = words[at] ?? "";
  if (regExpTest(/^exist$/i, test))
    return { rest: words.slice(at + 2), asked: words[at + 1] ?? "" };
  if (regExpTest(/^(?:defined|errorlevel|cmdextversion)$/i, test))
    return { rest: words.slice(at + 2) };
  // `a==b` is two words here, for a `=` parts them.
  const hasName = regExpTest(/^(?:equ|neq|lss|leq|gtr|geq)$/i, words[at + 1] ?? "");
  return { rest: words.slice(at + (hasName ? 3 : 2)) };
}

/** What `start` runs: the first word behind its options, or the one after that when the first is the title of the window. */
function behindStart(words: readonly string[], reading: Reading): (readonly string[])[] {
  const from = (start: number): number => {
    let at = start;
    for (let word = words[at]; word !== undefined; word = words[at]) {
      if (regExpTest(/^\/d$/i, word)) goTo(words[(at += 1)] ?? ".", reading);
      else if (regExpTest(/^\/d(?=[^a-z])|^\/d[a-z]:/i, word)) goTo(word.slice(2), reading);
      else if (regExpTest(/^\/(?:affinity|node|machine)$/i, word)) at += 1;
      else if (word !== "" && !isOption(word)) break;
      at += 1;
    }
    return at;
  };
  const first = from(1);
  return [words.slice(first), words.slice(from(first + 1))].filter((rest) => rest.length > 0);
}

/** Where `cd`, `pushd` or `Set-Location` goes: a name with a blank needs no quotes in cmd. */
function foldersNamed(words: readonly string[]): string[] {
  const named = words
    .slice(1)
    .map((word) => word.replace(/^\/d(?=.)/i, ""))
    .filter((word) => !isOption(word));
  return [...new Set(named.length > 1 ? [named[0]!, named.join(" ")] : named)];
}

/** Notes what one command of a text, or a program with its own words, may open. */
function readCommand(
  given: readonly string[],
  use: "cmd" | "powershell" | "program",
  handsOn: boolean,
  reading: Reading,
  env: WindowsValues,
  depth: number,
): void {
  if (given.length === 0) return;
  const own = use === "cmd" ? OWN_COMMAND.exec(given[0]!) : null;
  const words = own === null ? given : [own[1]!, own[2]!, ...given.slice(1)];
  const program = windowsProgramName(words[0]!);
  const next = (rest: readonly string[]) => readCommand(rest, use, handsOn, reading, env, depth);
  if (use === "cmd") {
    if (regExpTest(/^(?:do|else|call)$/, program)) return next(words.slice(1));
    if (program === "start") {
      for (const rest of behindStart(words, reading)) next(rest);
      return;
    }
    if (program === "if") {
      const { rest, asked } = behindIf(words);
      if (asked !== undefined && handsOn) open(asked, false, false, reading);
      return next(rest);
    }
    if (TAKES_TEXT.has(program)) return;
    if (regExpTest(/^[a-z]:$/, program)) goTo(`${program}\\`, reading);
    if (regExpTest(/[\\/]/, words[0]!)) open(words[0]!, false, false, reading);
  }
  if (depth < MAX_DEPTH) {
    const { now } = reading;
    const isShell = readShell(program, words, reading, env, depth + 1, handsOn);
    reading.now = now; // where another shell goes leaves this one where it is
    if (isShell) return;
  }
  if (use !== "program" && CHANGES_FOLDER.has(program))
    for (const target of foldersNamed(words)) goTo(target, reading);
  if (program === "forfiles" || program === "findstr")
    readFolderOptions(program, words, reading, env, depth);
  // Started directly, `echo` shows the names a pattern finds; a program of Git for Windows still reads its `@FILE`.
  const onlyShows = use === "program" && regExpTest(/^(?:echo|printf)$/, program);
  if (use !== "program" || depth > 0)
    reading.started.push({ words: [program, ...words.slice(1)], folders: [...reading.now] });
  const nothing = opensNothing(program, words, use === "cmd", handsOn);
  const deep = program === "findstr" ? /^[-/]{1,2}[a-z]*s[a-z]*$/i : /^\/{1,2}(?:s|e|mir)$/i;
  const isDeep = words.some((word) => regExpTest(deep, word));
  for (const [index, word] of words.entries()) {
    if (index === 0 || nothing.has(index)) continue;
    // A program of Git for Windows leaves out only the first file that `--exclude NAME*` finds, and takes the others.
    const isSure =
      OPENS_PATTERNS.has(program) &&
      !(program === "find" && use !== "cmd") &&
      !regExpTest(/^--exclude(?:-dir)?$/, words[index - 1]!);
    const plain = word.replaceAll("'", ""); // such a program takes these quotes off, too
    if (use !== "powershell" && plain.startsWith("@"))
      open(plain.slice(1), true, false, reading, true);
    if (onlyShows) continue;
    // The guard looks at the own words of a program itself, but not at those of a command inside them.
    const isInner = depth > 0 || regExpTest(/^[\\/]+proc[\\/]/i, word);
    if (!isOption(word)) open(word, isSure, isDeep, reading, isInner);
    if (use !== "powershell" && plain !== word && !isOption(plain))
      open(plain, isSure, isDeep, reading, true);
    // Of those the guard knows `-flist` and `--file=list`, and not `/f:list`.
    const isOwnForm = isInner || regExpTest(/^(?:\/{1,2}|-)[a-z]+:/i, word);
    for (const text of partsOf(word)) open(text, isSure, isDeep, reading, isOwnForm);
    if (program === "copy")
      for (const text of word.split("+")) open(text, isSure, isDeep, reading, true);
    if (use !== "program" && regExpTest(/["'`]/, word))
      for (const text of word.split(/["'`]+/)) // code: `node -e "read('C:/a')"`
        if (regExpTest(/[\\/]/, text) && !regExpTest(WILDCARD, text))
          open(text, false, false, reading, true);
  }
}

/** The options of `forfiles` and `findstr` that name a folder to work in or a command to run. */
function readFolderOptions(
  program: string,
  words: readonly string[],
  reading: Reading,
  env: WindowsValues,
  depth: number,
): void {
  for (const [index, word] of words.entries()) {
    const value = words[index + 1] ?? "";
    const folders = program === "findstr" ? /^[-/]{1,2}[a-z]*d:(.+)$/i.exec(word)?.[1] : undefined;
    // `/f:/` names the files of its input, and `/f:LIST` those in a file.
    if (program === "findstr" && regExpTest(/^[-/]{1,2}[a-z]*f:/i, word))
      reading.questions.add(VALUE_NOT_KNOWN);
    if (folders !== undefined) for (const folder of folders.split(";")) goTo(folder, reading);
    if (program !== "forfiles") continue;
    if (regExpTest(/^[-/]{1,2}p$/i, word)) goTo(value, reading);
    if (!regExpTest(/^[-/]{1,2}c$/i, word) || depth >= MAX_DEPTH) continue;
    const text = value.replace(/@(?:path|file|relpath|fname)\b/gi, NOT_KNOWN);
    for (const rest of commandsOf(text, "^", /\s/, /\n/, '"').commands)
      readCommand(rest, "program", true, reading, env, depth + 1);
  }
}

/** Reads the text that `cmd /c`, PowerShell or a bash gets. False for any other program. `isHandedOn`: the line around it hands on what it shows. */
function readShell(
  program: string,
  words: readonly (string | undefined)[],
  reading: Reading,
  env: WindowsValues,
  depth: number,
  isHandedOn: boolean,
): boolean {
  const isCmd = program === "cmd";
  if (!isCmd && !POWERSHELL.has(program) && !BASH_LIKE.has(program)) return false;
  const at = words.findIndex(
    (word, index) =>
      index > 0 &&
      word !== undefined &&
      regExpTest(
        isCmd ? /^\/{1,2}[ckr]/i : BASH_LIKE.has(program) ? /^-[a-z]*c$/ : /^[-/]c/i,
        word,
      ),
  );
  const isPlainPowerShell = !isCmd && POWERSHELL.has(program) && at < 0;
  if (at < 0 && !isPlainPowerShell) {
    if (isCmd) reading.questions.add(TEXT_NOT_SEEN);
    return true;
  }
  const glued = isCmd ? words[at]!.replace(/^\/{1,2}[ckr]/i, "") : ""; // `/cdir`
  const rest = words.slice(at < 0 ? 1 : at + 1);
  if (rest.includes(undefined)) reading.questions.add(TEXT_NOT_SEEN);
  const known = rest.map((word) => word ?? NOT_KNOWN);
  if (isCmd) {
    const own = [...(glued === "" ? [] : [glued]), ...known];
    // More than one word: an argument with a blank gets quotes again on its way to cmd.
    const text =
      own.length === 1
        ? own[0]!
        : own
            .map((word) => (/\s/.test(word) && !word.includes('"') ? `"${word}"` : word))
            .join(" ");
    readCmdText(text, reading, env, depth, isHandedOn);
  } else if (POWERSHELL.has(program)) readPowerShellText(known.join(" "), reading, env, depth);
  else {
    const { commands, targets } = commandsOf(known[0] ?? "", "\\", /\s/, /[;&|()\n]/, "\"'`");
    for (const command of commands) readCommand(command, "program", true, reading, env, depth);
    for (const text of targets) open(text, true, false, reading);
  }
  return true;
}

/** The names a `for` hands on, by the letter of its value; undefined when nobody can tell them from the text. */
type LoopValues = Map<string, readonly string[] | undefined>;

/** A loop value in a word: `%i`, in a file with commands `%%i`, and with a part of the name `%~dpi`. */
const LOOP_VALUE = /%%?(?:~([fdpnxsatz]*(?:\$\w+:)?))?([a-z])/i;
const MAX_ROUNDS = 64;

/** The part of a file's name that `%~dpi` and the like stand for. */
function partOfName(value: string, part: string): string {
  const which = part.toLowerCase();
  if (which === "" || which === "f") return value;
  const { dir, name, ext } = path.win32.parse(value);
  if (which === "dp") return path.win32.isAbsolute(value) ? `${dir}\\` : `${HERE}\\${dir}\\`;
  return which === "nx" ? `${name}${ext}` : which === "n" ? name : which === "x" ? ext : NOT_KNOWN;
}

/** The words of a command once for each round of the loops around it. */
function roundsOf(words: readonly string[], loops: LoopValues): string[][] {
  let rounds: string[][] = [[...words]];
  for (const [letter, values] of loops) {
    const isIn = (word: string) =>
      [...word.matchAll(new RegExp(LOOP_VALUE, "gi"))].some((found) => found[2] === letter);
    if (!words.some(isIn)) continue;
    const known =
      values === undefined || rounds.length * values.length > MAX_ROUNDS ? [undefined] : values;
    const put = (word: string, value: string | undefined) =>
      word.replace(new RegExp(LOOP_VALUE, "gi"), (whole, part: string | undefined, name: string) =>
        name !== letter ? whole : value === undefined ? NOT_KNOWN : partOfName(value, part ?? ""),
      );
    rounds = known.flatMap((value) => rounds.map((round) => round.map((word) => put(word, value))));
  }
  return rounds;
}

/** The letter of the value of a loop. */
const letterOf = (loop: readonly string[]): string | undefined =>
  loop.map((word) => /^%%?([a-z])$/i.exec(word)?.[1]).find((each) => each !== undefined);

/** Whether a command of cmd shows its words and does nothing else with them, alone or behind `do`, `else` or an `if`. */
function justShows(words: readonly string[]): boolean {
  const first = words[0]?.replace(/^@+/, "").toLowerCase();
  if (first === undefined) return true;
  if (first === "if") return justShows(behindIf(words).rest);
  if (regExpTest(/^(?:|do|else)$/, first)) return justShows(words.slice(1));
  return regExpTest(/^(?:rem|title|echo(?:$|[.,;:=+\/([\]]))/, first);
}

/** Whether a command of cmd is a `for`, alone or behind `do`, `else`, `call` or the condition of an `if`. */
function isFor(words: readonly string[]): boolean {
  const [first, ...rest] = words;
  if (first === undefined) return false;
  const name = first.replace(/^@+/, "").toLowerCase();
  if (regExpTest(/^for(?:$|[\\/.:"+[\],;=])/, name)) return true;
  if (name === "if") return isFor(behindIf(words).rest);
  return regExpTest(/^(?:|do|else|call)$/, name) && isFor(rest);
}

function readCmdText(
  text: string,
  reading: Reading,
  env: WindowsValues,
  depth: number,
  isHandedOn: boolean,
): void {
  const read = commandsOf(filledForCmd(text, env), "^", /[\s,;=]/, /[&|()\n]/, '"');
  const hasLoops = read.commands.some(isFor);
  const handsOn = read.handsOn || hasLoops;
  const loops: LoopValues = new Map();
  /** Whether a command behind the brackets of a loop does more with its value than show it. */
  const isOpened = (loop: readonly string[], at: number): boolean => {
    const letter = letterOf(loop);
    const names = (word: string) =>
      [...word.matchAll(new RegExp(LOOP_VALUE, "gi"))].some((found) => found[2] === letter);
    return (
      letter === undefined ||
      read.targets.some(names) ||
      read.commands.slice(at + 1).some((words) => words.some(names) && !justShows(words))
    );
  };
  for (const [index, words] of read.commands.entries()) {
    const loop = read.commands[index - 1];
    const isSet = loop !== undefined && isFor(loop) && regExpTest(/^in$/i, loop.at(-1) ?? "");
    const isLoop = (option: RegExp) => isSet && loop.some((word) => regExpTest(option, word));
    const plain = hasLoops ? words.map((word) => word.replace(/^['`]|['`]$/g, "")) : words;
    if (isFor(words) && regExpTest(/^in$/i, words.at(-1) ?? "")) {
      // `for /f "tokens=2" %i in`: options and the name of the value. What stands in the brackets comes next.
      reading.now = reading.folders;
      continue;
    }
    for (const known of isFor(words) ? [plain] : roundsOf(plain, loops)) {
      if (!isSet || (isLoop(/^\/f$/i) && regExpTest(/^['`]/, words[0] ?? "")))
        readCommand(known, "cmd", handsOn, reading, env, depth);
      // The names a loop goes through; `/f` reads them itself, `/r` looks in every folder below, `/l` counts. The other
      // ones are only names: they count where the value of the loop stands, unless what it shows is handed on.
      else if (
        isLoop(/^\/f$/i) ||
        read.handsOn ||
        isHandedOn ||
        (!isLoop(/^\/l$/i) && isOpened(loop, index))
      )
        for (const each of known) open(each, true, isLoop(/^\/r$/i), reading);
    }
    if (isSet) {
      const letter = letterOf(loop);
      const isKnown = !isLoop(/^\/[fr]$/i);
      if (letter !== undefined)
        loops.set(
          letter,
          isLoop(/^\/l$/i) ? ["0"] : isKnown ? roundsOf(plain, loops).flat() : undefined,
        );
    }
    // A loop runs its commands again where the last round left it.
    const isRow = !hasLoops && read.goesOn.has(index);
    reading.now = isRow ? afterwards(plain, reading.now, reading) : reading.folders;
  }
  reading.now = reading.folders;
  for (const target of read.targets)
    for (const [each] of roundsOf([target], loops)) open(each ?? "", true, false, reading);
}

function readPowerShellText(
  text: string,
  reading: Reading,
  env: WindowsValues,
  depth: number,
): void {
  const plain = text.replace(/\$\{([\w:]+)\}/g, "$$$1"); // a `{` parts commands
  const read = commandsOf(plain, "`", /[\s,]/, /[;|&(){}\n]/, "\"'");
  const fill = (word: string) => filledForPowerShell(word, env);
  // What a value holds is asked about where it surely names a file; other values are for everything.
  const isFile = (word: string, program: string) =>
    !word.includes(NOT_KNOWN) || OPENS_PATTERNS.has(program) || regExpTest(/[\\/]/, word);
  for (const text of read.targets) open(fill(text), true, false, reading);
  for (const words of read.commands) {
    const known = words.map(fill);
    // An assignment (`$a = gc x`) or an option of PowerShell stands in front of its command.
    const from =
      known[1] === "="
        ? 2
        : Math.max(
            0,
            known.findIndex((word) => !word.startsWith("-")),
          );
    const program = windowsProgramName(known[from] ?? "");
    const named = known.slice(from).filter((word, index) => index === 0 || isFile(word, program));
    readCommand(named, "powershell", true, reading, env, depth);
  }
}

/** Notes the folders a `cd` leads to, and gives them. */
function goTo(target: string, reading: Reading): string[] {
  if (target.includes(NOT_KNOWN)) {
    reading.questions.add(VALUE_NOT_KNOWN);
    return [];
  }
  const found: string[] = [];
  for (const folder of [...reading.now]) {
    if (reading.folders.size >= MAX_FOLDERS) {
      reading.questions.add(TOO_MANY);
      break;
    }
    const to = path.win32.resolve(folder, target.replaceAll(HERE, folder));
    reading.folders.add(to);
    found.push(to);
  }
  return found;
}

/** Where cmd is once `words` are done and `&&` stands behind them: after a `cd` only where that leads to. */
function afterwards(
  words: readonly string[],
  before: ReadonlySet<string>,
  reading: Reading,
): ReadonlySet<string> {
  const own = OWN_COMMAND.exec(words[0] ?? "");
  const all = own === null ? words : [own[1]!, own[2]!, ...words.slice(1)];
  const program = windowsProgramName(all[0] ?? "");
  if (regExpTest(/^(?:popd|call|if|endlocal|[a-z]:)$/, program)) return reading.folders;
  const to = CHANGES_FOLDER.has(program) ? foldersNamed(all) : [];
  if (to.length === 0 || to.some((target) => target.includes(NOT_KNOWN)))
    return CHANGES_FOLDER.has(program) ? reading.folders : before;
  const lead = (target: string) =>
    [...before].map((folder) => path.win32.resolve(folder, target.replaceAll(HERE, folder)));
  return new Set(to.flatMap(lead));
}

/** A part of a pattern as Windows reads it: a `?` and the last `.*` may stand for nothing, and a pattern also finds the short name of a file (`REPORT~1`). */
function partOfPattern(part: string): GlobSegment {
  const text = regExpTest(/~.*[*?]|[*?].*~/, part)
    ? `*${part.replace(/[~*?].*$/su, "").slice(0, 2)}*`
    : part.replace(/\.\*$/, "*").replaceAll("?", "*");
  const glob = fieldGlobSegments([{ kind: "lit", text, glob: true }])?.segments[0];
  return glob ?? literalSegments(text)[0] ?? [];
}

/** `a{b,c}` as `ab` and `ac`, as the programs of Git for Windows read it. Past 32 of them whatever follows the `{` may match. */
function braceChoices(pattern: string): string[] {
  let texts = [pattern];
  for (;;) {
    const next = texts.flatMap((text) => {
      const group = /^(.*)\{([^{}]*,[^{}]*)\}(.*)$/su.exec(text);
      return group === null
        ? [text]
        : group[2]!.split(",").map((choice) => `${group[1]}${choice}${group[3]}`);
    });
    if (next.length > 32) return [pattern.replace(/\{.*$/su, "*")];
    if (next.length === texts.length) return next;
    texts = next;
  }
}

const kindOf = (absolute: string): Promise<"file" | "other" | undefined> =>
  askDisk(absolute, (each) => stat(each)).then(
    (info) => (info.isFile() ? "file" : "other"),
    () => undefined,
  );
const isFile = async (absolute: string): Promise<boolean> => (await kindOf(absolute)) === "file";
/** The names in a folder; none for a file, undefined for a folder that cannot be listed or holds very many. */
const namesIn = (folder: string): Promise<readonly string[] | undefined> =>
  askDisk(folder, (each) => readdir(each)).then(
    (names) => (names.length > MAX_LISTED ? undefined : names),
    (error: NodeJS.ErrnoException) => (error.code === "ENOTDIR" ? [] : undefined),
  );

/** The protected path that a full pattern finds. */
async function foundByPattern(
  pattern: string,
  isDeep: boolean,
  checks: WindowsChecks,
): Promise<string | undefined> {
  const parts = pattern.split(/[\\/]/).filter(Boolean);
  const segments = parts.map(partOfPattern);
  const matches = (at: number, name: string) => matchGlobSegment(segments[at]!, name, false, true);
  const isEvery = (at: number) => regExpTest(EVERY_NAME, parts[at]!);
  const last = parts.length - 1;
  /** Whether the parts from `at` on find a name in `folder`; what cannot be listed counts as found. */
  const findsIn = async (folder: string, at: number): Promise<boolean> => {
    const names = await namesIn(folder);
    if (names === undefined) return true;
    const found = names.filter((name) => matches(at, name));
    if (at === last || found.length > MAX_FOLDERS) return found.length > 0;
    for (const name of found) if (await findsIn(`${folder}\\${name}`, at + 1)) return true;
    return false;
  };
  /** `*` stands for files: a program that takes whole folders is not judged by them. */
  const finds = async (place: string, at: number): Promise<boolean> =>
    at < last ? findsIn(place, at + 1) : !isEvery(at) || isFile(place);
  for (const target of checks.targets) {
    const wanted = target.path.split(/[\\/]/).filter(Boolean);
    const end = wanted.length - 1;
    if (wanted.length <= parts.length && wanted.every((name, at) => matches(at, name)))
      if (!regExpTest(WILDCARD, parts[end]!) || (await finds(target.path, end)))
        return target.matched;
    const isBelow = parts
      .slice(0, -1)
      .every((_, at) => at < wanted.length && matches(at, wanted[at]!));
    if (!isDeep || !isBelow) continue;
    if (matches(last, wanted[end]!) && (await isFile(target.path))) return target.matched;
    if ((await kindOf(target.path)) === "other" && (await findsIn(target.path, last)))
      return target.matched;
  }
  const first = parts.findIndex((part) => regExpTest(WILDCARD, part));
  if (first < 0) return undefined;
  for (const name of checks.names) {
    if (!matches(first, name)) continue;
    const place = [...parts.slice(0, first), name].join("\\");
    if ((await kindOf(place)) === undefined || !(await finds(place, first))) continue;
    const found = await checks.protectedPathOf(place);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The protected path that a full pattern finds. The folder in front of it counts as it is written and as it really is: it may be a link or a short name. */
async function protectedByPattern(
  pattern: string,
  isDeep: boolean,
  checks: WindowsChecks,
): Promise<string | undefined> {
  const first = pattern.search(regExpTest(WILDCARD, pattern) ? WILDCARD : /$/);
  const end = pattern.lastIndexOf("\\", first - 1);
  const folder = end <= 2 ? pattern.slice(0, end + 1) : pattern.slice(0, end);
  const inFolder = await checks.protectedPathOf(folder);
  if (inFolder !== undefined) return inFolder;
  const found = await foundByPattern(pattern, isDeep, checks);
  const real = found === undefined ? await checks.realPath(folder) : undefined;
  return real === undefined || real === folder
    ? found
    : foundByPattern(`${real}\\${pattern.slice(end + 1)}`, isDeep, checks);
}

/** The full paths a word names, from each folder the command may be in. */
function placesOf(
  text: string,
  folders: ReadonlySet<string>,
  temp: readonly string[],
): { readonly places: string[]; readonly isOwnShare: boolean } {
  const places = new Set<string>();
  let isOwnShare = false;
  for (const folder of folders) {
    // Git Bash's own programs find the folder they run in under `/proc/self/cwd`.
    const own = text.replace(/^[\\/]+proc[\\/][^\\/]+[\\/]cwd(?=[\\/]|$)/i, HERE);
    const filled = openedSpelling(own.replaceAll(HERE, folder));
    const absolute = path.win32.resolve(folder, filled);
    places.add(absolute);
    // `C:x` seen from another drive: `x` at the top of that one, unless a command went on there.
    const [, drive, name] = regExpExec(/^([a-z]:)([^\\/].*)$/is, filled) ?? [];
    if (drive !== undefined && name !== undefined) places.add(path.win32.resolve(`${drive}\\`, name));
    const found = windowsSpellings(
      path.win32.isAbsolute(filled) ? filled : `${folder}\\${filled}`,
      temp,
    );
    if (found === "overflow") continue;
    isOwnShare ||= found.ownShare;
    for (const place of found.places) places.add(path.win32.resolve(place));
  }
  return { places: [...places], isOwnShare };
}

/** What the programs of one command open on Windows. */
export interface WindowsFinding {
  /** A protected path that one of them is known to open. */
  readonly matched?: string;
  /** What a person has to be asked about. */
  readonly questions: readonly { readonly detail: string; readonly matched?: string }[];
  /** The programs in its texts for cmd and PowerShell. */
  readonly started: readonly StartedInText[];
}

/**
 * Reads the programs a command starts. `programs`: the words of each, undefined for one whose value is not known; `isDirect`: started
 * by Omega itself and not by a bash, which would have found the files of a pattern. `folders`: where they may run.
 * `isHandedOn`: the line may hand on what one of them shows, to another program or to a file.
 */
export async function readWindowsPrograms(
  programs: readonly (readonly (string | undefined)[])[],
  isDirect: boolean,
  folders: Iterable<string>,
  checks: WindowsChecks,
  isHandedOn = false,
): Promise<WindowsFinding> {
  const start = [...folders].slice(0, MAX_FOLDERS);
  const env = withWindowsValues(checks.env);
  const questions = new Map<string, { readonly detail: string; readonly matched?: string }>();
  const ask = (detail: string, matched?: string) =>
    questions.set(detail, { detail, ...(matched === undefined ? {} : { matched }) });
  const seen = new Set<string>();
  const started: StartedInText[] = [];
  for (const words of programs) {
    if (words[0] === undefined) continue;
    const key = JSON.stringify(words);
    if (seen.has(key)) continue;
    seen.add(key);
    const program = windowsProgramName(words[0]);
    if (BASH_LIKE.has(program)) continue; // the guard reads its line
    const inFolders = new Set(start);
    const reading: Reading = {
      folders: inFolders,
      now: inFolders,
      words: [],
      questions: new Set(),
      started,
    };
    const isOwnWord = !readShell(program, words, reading, env, 0, isHandedOn);
    if (isOwnWord) {
      // A bash has filled in values and patterns itself; what is left is for a program that looks for files on its own.
      if (!isDirect && !NATIVE.has(program)) continue;
      const own = words.map((word) => word ?? ""); // the guard asks about a value that is not known
      const filled = isDirect ? own.map((word) => withHome(word, env)) : own;
      readCommand(filled, "program", false, reading, env, 0);
    }
    for (const detail of reading.questions) ask(detail);
    for (const { text, isSure, isDeep, isPart, folders: now } of reading.words) {
      if (text.includes(NOT_KNOWN)) {
        ask(VALUE_NOT_KNOWN);
        continue;
      }
      if (text.length > 4_096) continue; // no file has a longer name
      if (isOwnWord && !isPart && !isDeep && !regExpTest(WILDCARD, text)) continue; // the guard reads each word of a program that is started directly
      for (const choice of braceChoices(text)) {
        // cmd fills in `%CD%` before it runs anything.
        const from = choice.includes(HERE) ? new Set([...start, ...now]) : now;
        const { places, isOwnShare } = placesOf(choice, from, checks.temp);
        if (isOwnShare) ask(OWN_SHARE_WORD);
        for (const place of places) {
          if (!regExpTest(WILDCARD, place) && !isDeep) {
            const matched = await checks.protectedPathOf(place);
            if (matched !== undefined) return { matched, questions: [], started };
            continue;
          }
          // `[` and `{` may also stand in a name; `*` and `?` never do.
          const named = regExpTest(/[*?]/, place) ? undefined : await checks.protectedPathOf(place);
          const matched = named ?? (await protectedByPattern(place, isDeep, checks));
          if (matched === undefined) continue;
          if (isSure) return { matched, questions: [], started };
          ask(PATTERN_FINDS, matched);
        }
      }
    }
  }
  return { questions: [...questions.values()], started };
}

/** Programs whose words are no files at all: numbers, names of processes and computers. */
const TAKES_NO_FILE = setOf("taskkill tasklist netstat ping sleep kill whoami hostname ipconfig");
/** An address on the web, where a `?` and a `*` are signs like any other. */
const WEB_ADDRESS = /^["']?(?!file:)[a-z][a-z0-9+.-]+:\/\/[^/]/i;

/** Programs of Windows itself that look for the files of a pattern, also when a bash started them. `find` is another program there. */
const NATIVE = setOf(
  "findstr xcopy robocopy forfiles more fc comp certutil where expand compact cipher print attrib icacls",
);

/** The programs of Git for Windows read a leading `~` themselves when no bash started them. */
function withHome(word: string, env: WindowsValues): string {
  const home = valueOf(env, "home") ?? valueOf(env, "userprofile");
  return home === undefined ? word : word.replace(/^~(?=[\\/]|$)/, () => home);
}
