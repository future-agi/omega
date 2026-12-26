/**
 * The files that a command starts, as far as the command names them: every script in it, wherever it stands (`npx tsx tools/check.ts`), a program of
 * the project by its path, and what `npm run` finds under a name. Not what those files start in their turn; no screen may say that they are covered.
 *
 * It divides a line as a shell does, and then reads it as a person would: too much is harmless, that is a file more that has to stay the same, so a
 * script that the command only reads counts as well. A document does not: a formatter that names one would be another command after every edit. Where
 * a line can start more than it names, {@link startsUnseen} says so, and the person reads it beside the command.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownField, regExpTest } from "../own-fields.js";
import { hasGit } from "./repository-on-disk.js";

const SCRIPT =
  /\.(?:sh|bash|zsh|ksh|fish|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|pyw|rb|pl|php|lua|ps1|psm1|cmd|bat|vbs|awk|r|jl|exs|groovy|gradle|kts|scpt|applescript|exe|mk)$/iu;
const SHELL = /^(?:ba|z|da|k|fi|c|tc)?sh$/iu;
/** What reads the words behind it as a line of its own, beside a shell. */
const READS_A_LINE = /^(?:eval|xargs|cmd)$/iu;
/** The word behind one of these is started, whatever its name is. */
const INTERPRETER =
  /^(?:node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|pypy[\d.]*|py|ruby|perl|php|lua|osascript|pwsh|powershell|cscript|wscript|source|\.)$/iu;
/** An option of theirs with a program behind it, and one with a file that runs before the other. */
const INLINE = /^(?:-e|-c|-p|-pe|-ne|-r|--eval|--print)$/u;
const RUNS_BEFORE = /^(?:-r|--require|--import|--loader|--experimental-loader)$/u;
/** Words in such a program that bring in another file. */
const BRINGS_IN = /\b(?:import|require|exec|spawn|system|popen|load|source|include|fork)/u;
const NODE_RUNNER = /^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx)$/iu;
/** Commands that find what they run in a file of the project. */
const RUNNERS: readonly (readonly [RegExp, readonly string[]])[] = [
  [NODE_RUNNER, ["package.json", ".npmrc", ".yarnrc.yml", ".yarnrc"]],
  [/^g?make$/iu, ["GNUmakefile", "makefile", "Makefile"]],
  [/^just$/iu, ["justfile", "Justfile", ".justfile"]],
  [/^(?:uv|poetry|pdm|hatch|rye)$/iu, ["pyproject.toml"]],
  [/^(?:rake|bundle)$/iu, ["Rakefile", "rakefile"]],
];
/** These start what is written somewhere else, and that is not followed. */
const STARTS_MORE =
  /^(?:g?make|just|rake|run-parts|tox|nox|husky|lefthook|pre-commit|lint-staged|turbo|nx|lerna)$/iu;
/** An option with the folder that its command works in. */
const WORKS_IN = /^(?:-C|--prefix|--cwd|--dir|--directory|--chdir|--project)$/u;
/** npm goes to other packages with these. */
const OTHER_PACKAGES = /^(?:-w|-r|-F|--workspaces?|--filter|--recursive)(?:=|$)/u;
/** Lines of the settings of npm and yarn that name a program. */
const NAMES_A_PROGRAM = /^\s*(?:script-shell|node-options|yarn-?path)\b.*$/gimu;
/** A folder or a name without its ending stands for one of these. */
const ENDINGS = [
  "",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".py",
  "/index.js",
  "/index.mjs",
  "/__main__.py",
];
/** Windows starts `tools\check` when it finds one of these. */
const PROGRAMS = process.platform === "win32" ? ["", ".com", ".exe", ".bat", ".cmd"] : [""];
/** So many folders a line can go to; with more, the files are looked for in the first ones. */
const MOST_PLACES = 32;
/** So many lines inside each other, and so many in all, are read. */
const MOST_DEEP = 8;
const MOST_LINES = 200;
/** A larger file counts by its size and time. */
const MOST_READ = 16 * 1024 * 1024;

interface Search {
  readonly root: string;
  /** Where the line can have gone with `cd`. */
  readonly places: string[];
  readonly found: Set<string>;
  /** The scripts of package.json that were looked at, so that two that call each other come to an end. */
  readonly read: Set<string>;
  lines: number;
  /** It can start something that is not in `found`. */
  unseen: boolean;
}

function look(root: string, command: string | readonly string[]): Search {
  const search: Search = {
    root,
    places: [root],
    found: new Set(),
    read: new Set(),
    lines: 0,
    unseen: false,
  };
  if (typeof command === "string") readLine(search, command, { runs: true, deep: 0 });
  else readWords(search, command.map(putFolderIn), { runs: false, deep: 0 });
  return search;
}

/**
 * Each file that `command` starts in the project at `root`: its name from there, where a link leads, and what is in it now. In a copy of the project
 * with the same files the answer is the same.
 */
export function filesThatRun(
  root: string,
  command: string | readonly string[],
): readonly (readonly string[])[] {
  return [...look(root, command).found].sort().flatMap((file) => {
    const held = contentOf(file);
    return held === undefined
      ? []
      : [
          [
            path.relative(root, file),
            isBelow(root, held.real) ? path.relative(root, held.real) : held.real,
            held.digest,
          ],
        ];
  });
}

/** What starts something under a name of its own, or fetches it. */
const HIDES =
  /(?:^|[\s;&|("'])(?:npx|pnpx|bunx|uvx|uv|poetry|pipenv|pdm|hatch|rye|bundle|conda|nix|mise|docker|podman|ssh|eval|curl|wget|(?:pnpm|npm|yarn)\s+(?:exec|dlx|x)|\S+\s+-m)\s/u;

/** Whether `command` can start something that it does not name with a file, so that nobody can tell here when that changes. */
export function startsUnseen(root: string, command: string | readonly string[]): boolean {
  const { unseen, found } = look(root, command);
  if (unseen) return true;
  return (
    regExpTest(HIDES, typeof command === "string" ? command : command.join(" ")) &&
    ![...found].some((file) => regExpTest(SCRIPT, file))
  );
}

/** The ways to say "the folder of this project", and "the folder of its repository". The signs that stand for them come from no keyboard. */
const HERE =
  /\$\{(?:OMEGA_WORKSPACE_ROOT|CLAUDE_PROJECT_DIR|PWD|INIT_CWD)(?::?[-=][^{}]*)?\}|\$(?:OMEGA_WORKSPACE_ROOT|CLAUDE_PROJECT_DIR|PWD|INIT_CWD)(?!\w)|%(?:OMEGA_WORKSPACE_ROOT|CLAUDE_PROJECT_DIR|CD)%|\$\(\s*pwd\s*\)|`\s*pwd\s*`/gu;
const REPOSITORY =
  /\$\(\s*git\s+rev-parse\s+--show-toplevel(?:\s+2>\s*\/dev\/null)?(?:\s*\|\|\s*(?:pwd|echo\s+[\w."'$]+))?\s*\)|`\s*git\s+rev-parse\s+--show-toplevel\s*`/gu;
const HERE_SIGN = "\u0001";
const REPOSITORY_SIGN = "\u0002";
/** Twice, for one inside another: `${CLAUDE_PROJECT_DIR:-$(pwd)}`. */
const putFolderIn = (text: string): string =>
  [REPOSITORY, HERE, HERE].reduce(
    (said, way) => said.replace(way, way === HERE ? HERE_SIGN : REPOSITORY_SIGN),
    text,
  );

/** `runs`: a shell reads this line. It is no line of code in another language, or a text that a command only gets. */
interface How {
  readonly runs: boolean;
  readonly deep: number;
  /** A program for node or python: what it brings in needs no ending. */
  readonly isCode?: boolean;
}

function readLine(search: Search, line: string, how: How): void {
  search.lines += 1;
  if (how.deep > MOST_DEEP || search.lines > MOST_LINES) {
    search.unseen = true;
    return;
  }
  const { commands, isOpen } = commandsOf(putFolderIn(line));
  if (isOpen && how.runs) search.unseen = true;
  for (const words of commands) readWords(search, words, how);
}

/**
 * The words of `line`, for each command in it, as a shell divides them: quotes inside a word go, and what they hold together stays one word. `isOpen`: it
 * holds something that only the shell knows when it runs, such as `$name` or `tools/*.sh`.
 */
function commandsOf(line: string): {
  readonly commands: readonly (readonly string[])[];
  readonly isOpen: boolean;
} {
  const commands: string[][] = [[]];
  let word: string | undefined;
  let quote = "";
  let isWritten = false; // the next word is a file that it writes
  let isOpen = false;
  const end = (): void => {
    if (word === undefined) return;
    if (!isWritten) commands.at(-1)!.push(word);
    isWritten = false;
    word = undefined;
  };
  for (let at = 0; at < line.length; at += 1) {
    const sign = line[at]!;
    const next = line[at + 1] ?? " ";
    if (quote !== "'" && sign === "$" && "?#$!".includes(next)) {
      word = `${word ?? ""}${sign}${next}`; // how the last command ended, and the like: no name of a file
      at += 1;
      continue;
    }
    if (quote !== "'" && (sign === "`" || (sign === "$" && !" \"'".includes(next)))) isOpen = true;
    if (sign === "\\" && quote !== "'" && isEscaped(next, quote)) {
      word = `${word ?? ""}${next === "\n" ? "" : next}`;
      at += 1;
    } else if (quote !== "") {
      if (sign === quote) quote = "";
      else word += sign;
    } else if (sign === '"' || sign === "'") {
      quote = sign;
      word ??= "";
    } else if (sign === ">") {
      if (word !== undefined && /^\d+$/u.test(word)) word = undefined;
      end();
      while (">&|".includes(line[at + 1] ?? " ")) at += 1;
      isWritten = true;
    } else if (sign === "&" && next === ">") {
      end();
    } else if (";&|\n()<{}`".includes(sign)) {
      if (sign === "{" && !/[\s}]/u.test(next)) isOpen = true; // tools/{a,b}.sh
      end();
      isWritten = false;
      commands.push([]);
    } else if (/\s/u.test(sign)) {
      end();
    } else {
      if (sign === "*" || sign === "?" || (sign === "[" && !/[\s[]/u.test(next))) isOpen = true;
      word = `${word ?? ""}${sign}`;
    }
  }
  end();
  return { commands, isOpen };
}

/** Whether a backslash takes its meaning from `next`. On Windows it divides the folders of a path. */
function isEscaped(next: string, quote: string): boolean {
  if (process.platform === "win32") return quote === "" && /[\s"']/u.test(next);
  return quote === "" || '"\\$`\n'.includes(next);
}

function readWords(search: Search, words: readonly string[], how: How): void {
  // `npm run check --prefix tools`: it goes there first, wherever the option stands.
  words.forEach((word, at) => {
    const cut = word.indexOf("=");
    const option = cut > 0 ? word.slice(0, cut) : word;
    if (regExpTest(WORKS_IN, option)) goTo(search, cut > 0 ? word.slice(cut + 1) : words[at + 1]);
    else if (/^-C./u.test(word)) goTo(search, word.slice(2));
  });
  let reads = how.runs && how.deep > 0; // a shell or its like stands before this word
  let isCode = how.isCode === true;
  words.forEach((word, at) => {
    if (word === "cd" && words[at + 1] !== undefined) {
      goTo(search, words[at + 1]);
      return;
    }
    // A text that was held together can be a line of its own: `sh -c 'cd tools && ./check.sh'`.
    if (/[\s;&|<>()]/u.test(word))
      readLine(search, word, { runs: reads && !isCode, deep: how.deep + 1, isCode });
    for (const part of new Set([word, ...word.split(/[=,]/u)])) {
      if (regExpTest(SCRIPT, part)) add(search, part, [""], true);
      else if (how.isCode === true && /^\.{0,2}[\\/]/u.test(part))
        add(search, part, ENDINGS, false);
      else if (part === word && (at === 0 || /[\\/]/u.test(part)) && !part.endsWith("/"))
        add(
          search,
          part,
          at === 0 && !/[\\/]/u.test(part) ? PROGRAMS.slice(1) : PROGRAMS,
          false,
          true,
        );
    }
    const name = path.basename(word.replaceAll("\\", "/")).replace(/\.(?:exe|cmd|bat)$/iu, "");
    for (const [runner, files] of RUNNERS)
      if (regExpTest(runner, name)) for (const file of files) add(search, file, [""], false);
    if (regExpTest(STARTS_MORE, name)) search.unseen = true;
    if (regExpTest(NODE_RUNNER, name)) {
      readScripts(search, words.slice(at + 1), how);
      if (words.slice(at + 1).some((one) => regExpTest(OTHER_PACKAGES, one))) search.unseen = true;
    }
    const isShell = regExpTest(SHELL, name);
    if (isShell || regExpTest(READS_A_LINE, name)) reads = true;
    // `.` is a command only where a command stands; elsewhere it is the folder.
    else if (regExpTest(INTERPRETER, name) && (name !== "." || at === 0)) isCode = true;
    else return;
    startsBehind(search, words.slice(at + 1), isShell);
  });
}

/** What a shell or an interpreter starts of the words behind it: the first one that is no option and names a file. */
function startsBehind(search: Search, words: readonly string[], isShell: boolean): void {
  const module = words.indexOf("-m");
  if (words[module + 1] !== undefined && module >= 0)
    add(search, words[module + 1]!.replaceAll(".", "/"), [".py", "/__main__.py"], false);
  for (const [at, word] of words.entries()) {
    const before = words[at - 1] ?? "";
    if (word.startsWith("-")) continue;
    if (!isShell && regExpTest(INLINE, before) && regExpTest(BRINGS_IN, word)) {
      const had = search.found.size;
      readLine(search, word, { runs: false, deep: 1, isCode: true });
      if (search.found.size === had) search.unseen = true;
    }
    const isThere = add(search, word, isShell ? [""] : ENDINGS, false);
    const isPackage = !isShell && addMain(search, word);
    if ((isThere || isPackage) && !regExpTest(RUNS_BEFORE, before)) return;
  }
}

function goTo(search: Search, folder: string | undefined): void {
  if (folder === undefined) return;
  for (const place of search.places.flatMap((from) => waysTo(search, from, folder)))
    if (search.places.length < MOST_PLACES && !search.places.includes(place))
      search.places.push(place);
}

/** `npm run check` starts the line that package.json has under that name, so the files of that line count too. */
function readScripts(search: Search, words: readonly string[], { deep }: How): void {
  for (const place of search.places) {
    const scripts = fieldOf(path.join(place, "package.json"), "scripts");
    if (scripts === null || typeof scripts !== "object") continue;
    for (const word of words)
      for (const name of [`pre${word}`, word, `post${word}`]) {
        const line = ownField(scripts as Record<string, unknown>, name);
        const key = `${place}\u0000${name}`;
        if (typeof line !== "string" || search.read.has(key)) continue;
        search.read.add(key);
        readLine(search, line, { runs: true, deep: deep + 1 });
      }
  }
  for (const file of [...search.found].filter((one) =>
    /[\\/]\.(?:npmrc|yarnrc(?:\.yml)?)$/u.test(one),
  ))
    for (const line of settingsOf(textOf(file)))
      readWords(search, line.split(/[\s=:"']+/u), { runs: false, deep });
}

/** `node .` starts what the package.json of that folder has as "main". */
function addMain(search: Search, folder: string): boolean {
  let isThere = false;
  for (const place of search.places.flatMap((from) => waysTo(search, from, folder))) {
    const main = fieldOf(path.join(place, "package.json"), "main");
    if (typeof main === "string" && add(search, path.join(place, main), ENDINGS, false))
      isThere = true;
  }
  return isThere;
}

/**
 * Notes `word` when it names a file from one of the places. One outside the project counts only with `anywhere`: a script of the repository above it,
 * and not the programs of the person's own computer. `starts`: only a file that may be started, and no document.
 */
function add(
  search: Search,
  word: string,
  endings: readonly string[],
  anywhere: boolean,
  starts = false,
): boolean {
  if (word === "" || word.length > 1_024 || word.includes("\u0000")) return false;
  let isThere = false;
  for (const place of search.places) {
    for (const way of waysTo(search, place, word)) {
      const isOwn = /^~[\\/]/u.test(word);
      const file = endings
        .map((ending) => `${way}${ending}`)
        .find((one) => ((anywhere && !isOwn) || isBelow(search.root, one)) && isFile(one, starts));
      if (file === undefined) continue;
      search.found.add(path.normalize(file)); // nobody can tell from which place it is taken, so each counts
      isThere = true;
    }
  }
  return isThere;
}

/** Where `word` leads from `place`. The repository of the project can begin above it, or be the project itself. */
function waysTo({ root }: Search, place: string, word: string): readonly string[] {
  const named = /^~[\\/]/u.test(word) ? path.join(homedir(), word.slice(2)) : word;
  if (!named.includes(REPOSITORY_SIGN))
    return [path.resolve(place, named.replaceAll(HERE_SIGN, root))];
  return [...new Set([root, repositoryOf(root)])].map((top) =>
    path.resolve(place, named.replaceAll(HERE_SIGN, root).replaceAll(REPOSITORY_SIGN, top)),
  );
}

function repositoryOf(root: string): string {
  for (let place = root; ; place = path.dirname(place)) {
    if (hasGit(place)) return place;
    if (path.dirname(place) === place) return root;
  }
}

function isBelow(root: string, file: string): boolean {
  const way = path.relative(root, file);
  return way !== "" && way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way);
}

function isFile(file: string, starts: boolean): boolean {
  try {
    const info = statSync(file);
    // Windows has no such mark: there its ending says it, and a script is found by that.
    return info.isFile() && (!starts || process.platform === "win32" || (info.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

function contentOf(file: string): { readonly real: string; readonly digest: string } | undefined {
  try {
    const { size, mtimeMs } = statSync(file);
    const real = realpathSync(file);
    if (size > MOST_READ) return { real, digest: `${size} ${mtimeMs}` };
    const held = whatCounts(path.basename(file), readFileSync(file));
    return held === undefined
      ? undefined
      : { real, digest: createHash("sha256").update(held).digest("hex") };
  } catch {
    return undefined; // gone, or one that nobody can read
  }
}

/** Of a package.json only the scripts, because a new version of a dependency is no other command; of the settings of npm and yarn only what names a program. */
function whatCounts(name: string, held: Buffer): Buffer | string | undefined {
  if (/^\.(?:npmrc|yarnrc(?:\.yml)?)$/u.test(name))
    return settingsOf(held.toString("utf8")).join("\n") || undefined;
  if (name !== "package.json") return held;
  const read = objectIn(held.toString("utf8"));
  return read === undefined
    ? held
    : (JSON.stringify([ownField(read, "scripts"), ownField(read, "main")]) ?? "");
}

const settingsOf = (text: string): readonly string[] => text.match(NAMES_A_PROGRAM) ?? [];

function objectIn(text: string): Record<string, unknown> | undefined {
  try {
    const read: unknown = JSON.parse(text);
    return read !== null && typeof read === "object"
      ? (read as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined; // one that npm cannot read either
  }
}

function fieldOf(file: string, name: string): unknown {
  const read = objectIn(textOf(file));
  return read === undefined ? undefined : ownField(read, name);
}

function textOf(file: string): string {
  try {
    return statSync(file).size > MOST_READ ? "" : readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
