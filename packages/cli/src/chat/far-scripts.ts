/**
 * What the scripts that a line starts do elsewhere: `npm run deploy` is `vercel --prod` when package.json says so. Read are
 * the scripts of package.json, composer.json and deno.json, the targets of a Makefile or justfile, the tasks of a Taskfile, and
 * shell, batch and PowerShell files, with the ones that they start. A file that is there and cannot be read asks as well. What a
 * program does by itself, such as `node deploy.js`, is not seen.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { commandsWrittenIn, lookupSpelling, namesShare } from "@omega/core";
import { foldersOfLine, placeElsewhere, programElsewhere } from "./other-computer.js";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { farActOfScript, programOf, UNREAD, withoutQuotes } from "./far-acts.js";

interface Script {
  readonly text: string;
  /** The folder it runs in. */
  readonly dir: string;
  /** It is there, and Omega cannot read it: too large, or it takes parts from a place that is not named. */
  readonly unread?: true;
}

const listOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
const PACKAGES = listOf(
  "npm pnpm yarn bun bunx npx run-s run-p npm-run-all npm-run-all2 concurrently turbo nx lerna wireit",
);
const TARGETS = listOf("make gmake just");
const TASKS = listOf("task go-task composer deno");
/** What a package manager runs by itself around these. */
const AROUND_INSTALL = ["preinstall", "install", "postinstall", "prepare"];
const OTHER_NAMES: Readonly<Record<string, string>> = {
  ...{ t: "test", tst: "test", it: "test", cit: "test", "install-test": "test" },
  ...{ ver: "version", verison: "version", urn: "run", rum: "run" },
};
const RUNS_AROUND = listOf("version pack publish test start stop restart uninstall");
/** Words behind which a package manager starts no script of that name: `npm ls deploy`. */
const NAMES_PACKAGES = listOf(
  "ls list ll la why explain view info show help uninstall remove rm un install i add outdated search docs repo bugs home owner pkg config",
);
const SHELLS = listOf("sh bash zsh dash ksh source . cmd powershell pwsh");
const SHELL_FILE = /\.(?:sh|bash|zsh|cmd|bat|ps1)$/iu;
/** Programs that start the command behind them. */
const BEFORE = listOf(
  "npx bunx pnpx env sudo time timeout nohup nice corepack volta mise direnv op doppler aws-vault infisical cross-env dotenv dotenvx env-cmd",
);
/** Words that make a package manager look through all packages of the project. */
const ALL_PACKAGES =
  /^(?:-r|--recursive|-ws?|--workspaces?(?:=.*)?|workspaces?|--filter(?:=.*)?|-F|turbo|nx|lerna)$/u;
const LARGEST_FILE = 200_000;
const LONGEST_ROW = 2_000;
const MOST_SCRIPTS = 400;
/** All scripts of one question together. */
const LARGEST_IN_ALL = 2_000_000;
/** A Makefile with all its parts. */
const LARGEST_IN_PARTS = 1_000_000;
const MOST_FOLDERS = 400;

/** Why a script that `line` starts in the folder `cwd` is asked about each time, or undefined. */
export function farActOfScripts(line: string, cwd: string): string | undefined {
  kept = new Map();
  try {
    return farActIn(line, cwd);
  } finally {
    kept = undefined;
  }
}

/** What was read of a file for this one question: a chain of scripts can go through the same file many times. */
let kept: Map<string, unknown> | undefined;
function once<T>(what: string, read: () => T): T {
  if (kept?.has(what) === true) return kept.get(what) as T;
  const found = read();
  kept?.set(what, found);
  return found;
}

function farActIn(line: string, cwd: string): string | undefined {
  let size = 0;
  const scripts: Script[] = [{ text: line, dir: cwd }];
  const seen = new Set<string>();
  const brought = regExpTest(STARTS_PACKAGE, line) ? packageElsewhere(scripts[0]!) : undefined;
  if (brought !== undefined) return brought;
  for (const script of scripts) {
    for (const next of startedBy(script)) {
      const key = `${next.dir}\0${next.text}`;
      if (seen.has(key)) continue;
      size += next.text.length;
      if (scripts.length > MOST_SCRIPTS || size > LARGEST_IN_ALL) return UNREAD;
      seen.add(key);
      const found =
        next.unread === true ? UNREAD : (farActOfScript(next.text) ?? elsewhereIn(next));
      if (found !== undefined) return found;
      scripts.push(next);
    }
  }
  return undefined;
}

/** `npx eslint`, `npm exec eslint` and `pnpm eslint` start a program that a package of the project brings. */
const STARTS_PACKAGE = /(?:npx|npm|pnpx?|pnpm|yarn|bunx?)(?:\.cmd)?["']?\s/iu;
const LIES_ELSEWHERE = "this uses a file on another computer";
/** So many different words of one script are looked up. */
const MOST_WORDS = 2_000;
/** These print their words and open none of them. */
const ONLY_PRINTS = /^\s*@?(?:echo|printf|rem)\b/iu;
/** Programs that open the one place behind them, or run it. */
const OPENS_ONE = listOf(
  "cd chdir pushd source . sh bash zsh dash ksh cmd call start powershell pwsh node deno bun tsx ts-node python python3 py ruby perl php",
);
/** Programs that open every place behind them. */
const OPENS_ALL = listOf("cat type less more head tail cp copy xcopy robocopy mv move rsync");
/**
 * Behind these a path is one in a container or a phone, and Git Bash leaves it alone only with two slashes:
 * `docker exec web //bin/bash`.
 */
const ELSEWHERE_ANYWAY = /\b(?:docker|podman|nerdctl|kubectl|helm|oc|adb|wsl)\b/iu;
const apart = (part: string): string[] =>
  part.split(/[\s'"`;|&()<>{}]+/u).filter((word) => word !== "");
const opensItsWords = (part: string): boolean => !regExpTest(ONLY_PRINTS, part);

/** The words of a script that may be a path or the name of a program, without what it only prints. */
const wordsOf = ({ text }: Script): readonly string[] => [
  ...new Set(
    commandsIn(text)
      .filter(opensItsWords)
      .flatMap(apart)
      .flatMap((word) => [word, word.slice(word.indexOf("=") + 1)])
      .slice(0, MOST_WORDS),
  ),
];

/**
 * The names of other computers in a script. `\\server\share` is one wherever it stands: `cmd` keeps the back slashes that a
 * shell takes away, so the text counts as it is. `//server/share` is one only where a program opens or starts it, or where an
 * output goes, because an address and a path of a container begin with two slashes too.
 */
function sharesIn(text: string): readonly string[] {
  const rows = text.split("\n").filter(opensItsWords);
  const names = rows.flatMap(apart).filter((word) => word.startsWith("\\\\"));
  if (!regExpTest(ELSEWHERE_ANYWAY, text)) {
    for (const [, file] of text.matchAll(/>\s*["']?(\/\/(?!dev\/)[^\s"']+)/gu)) names.push(file!);
    for (const command of commandsIn(text)) {
      const words = apart(command);
      const at = words.findIndex((word) => !regExpTest(/^[A-Za-z_]\w*=/u, word));
      if (at < 0) continue;
      const program = programOf(words[at]!);
      const places = words.slice(at + 1).filter((word) => !regExpTest(/^(?:-|\/\/?\w+$)/u, word));
      names.push(words[at]!);
      if (OPENS_ALL.has(program)) names.push(...places);
      else if (OPENS_ONE.has(program)) names.push(...places.slice(0, 1));
    }
  }
  return names.filter((word) => namesShare(word) && !word.includes(":", 2));
}

/**
 * A file on another computer that a script names, by its name or through a link in the project, or a program that comes
 * from there. Windows only: there a look at it signs in with the person's name. Undefined when the script names none.
 */
function elsewhereIn(script: Script): string | undefined {
  if (process.platform !== "win32") return undefined;
  const words = wordsOf(script).filter((word) => regExpTest(/^(?![\\/]{2}).*[\\/]/su, word));
  const folders = [script.dir, ...foldersOfLine(script.text, script.dir)];
  const mostFolders = Math.max(1, Math.floor(MOST_WORDS / Math.max(1, words.length)));
  const isBehindLink = (word: string): boolean =>
    folders.slice(0, mostFolders).some((dir) => programElsewhere(word, dir) !== undefined);
  const word = sharesIn(script.text)[0] ?? words.find(isBehindLink);
  return word === undefined ? packageElsewhere(script) : `${LIES_ELSEWHERE} (${word})`;
}

/** The same for programs of packages: `node_modules`, a folder in it or a file there can be a link. */
function packageElsewhere(script: Script): string | undefined {
  if (process.platform !== "win32") return undefined;
  const bins: string[] = [];
  for (let at = script.dir; ; at = path.dirname(at)) {
    const bin = path.join(at, "node_modules", ".bin");
    if (placeElsewhere(bin, [script.dir]) !== undefined) return `${LIES_ELSEWHERE} (${bin})`;
    if (isFolder(bin)) bins.push(bin);
    if (path.dirname(at) === at) break;
  }
  if (bins.length === 0) return undefined;
  for (const word of wordsOf(script))
    if (regExpTest(/^[\w@.-]+$/u, word))
      for (const bin of bins)
        if (programElsewhere(`./${word}`, bin) !== undefined) return `${LIES_ELSEWHERE} (${word})`;
  return undefined;
}

const MAY_START =
  /npm|npx|yarn|bun|run-|concurrently|turbo|nx|lerna|wireit|make|just|task|composer|deno|sh|source|cmd|--run|[./\\]/iu;

function startedBy({ text, dir }: Script): readonly Script[] {
  // `n''pm run deploy` is npm for the shell.
  if (![text, withoutQuotes(text)].some((one) => regExpTest(MAY_START, one))) return [];
  const commands = commandsIn(text).map((command) =>
    command.split(/[\s'"`;|&()<>{}]+/u).filter((word) => word !== ""),
  );
  const dirs = [
    dir,
    ...commands
      .filter(([program]) => program === "cd" || program === "pushd")
      .map((words) => path.resolve(dir, words.at(-1)!)),
  ];
  return commands.flatMap((all) => {
    const start = all.findIndex((word) => !regExpTest(/^[A-Za-z_]\w*=/u, word));
    if (start < 0) return [];
    const words = all.slice(start).map((word) => regExpReplace(word, /^\$\{?PWD\}?[\\/]/u, "./"));
    const at = words.findIndex((word) => {
      const program = programOf(word);
      return (
        PACKAGES.has(program) || TARGETS.has(program) || TASKS.has(program) || SHELLS.has(program)
      );
    });
    // `"C:/Program Files/nodejs/npm.cmd" run deploy`: a blank in the path of the program.
    const hasBlank = (): boolean =>
      regExpTest(/[\\/]/u, words[at]!) && fileOf(dir, words.slice(0, at + 1).join(" "));
    if (at === 0 || (at > 0 && (BEFORE.has(programOf(words[0]!)) || hasBlank()))) {
      const program = programOf(words[at]!);
      const rest = words.slice(at + 1);
      if (SHELLS.has(program)) {
        const file = rest.findIndex((word) => !regExpTest(/^(?:-|\/[a-z]$)/iu, word));
        // `bash -n` only reads the file.
        return file < 0 || rest.slice(0, file).includes("-n")
          ? []
          : shellFiles(dirs, rest.slice(file));
      }
      const end = rest.indexOf("--");
      const own = end < 0 || program === "concurrently" ? rest : rest.slice(0, end);
      if (program === "composer") return composerScripts(dirs, own);
      if (program === "deno") return own[0] === "task" ? denoTasks(dirs, own.slice(1)) : [];
      if (TASKS.has(program)) return tasks(dirs, own);
      return TARGETS.has(program)
        ? targets(dirs, own, program === "just")
        : packageScripts(dirs, program, own);
    }
    const run = words.findIndex((word) => regExpTest(/^--run(?:=|$)/u, word));
    if (run > 0 && programOf(words[0]!) === "node")
      return packageScripts(dirs, "npm", [words[run]!.split("=")[1] ?? words[run + 1] ?? ""]);
    return regExpTest(/[\\/]/u, words[0]!) || regExpTest(SHELL_FILE, words[0]!)
      ? shellFiles(dirs, words)
      : [];
  });
}

/** The commands of a text; of one that cannot be read to its end, those of each row as well. */
function commandsIn(text: string): readonly string[] {
  const read = commandsWrittenIn(text);
  if (!read.unread) return read.commands;
  const rows = text.split("\n");
  return [
    ...read.commands,
    ...(rows.length > 1 ? rows.flatMap((row) => commandsWrittenIn(row).commands) : []),
  ];
}

function packageScripts(
  dirs: readonly string[],
  program: string,
  own: readonly string[],
): readonly Script[] {
  const written = own.find((word) => !word.startsWith("-")) ?? "";
  const isManager = regExpTest(/^(?:npm|pnpm|yarn|bun)$/u, program);
  const verb = isManager ? (OTHER_NAMES[written] ?? written) : written;
  if (isManager && regExpTest(/^(?:|install|i|ci|clean-install)$/u, verb))
    return [...dirs, ...foldersNamed(dirs, own)].flatMap((place) => {
      const at = nearestPackage(place);
      if (at === undefined) return [];
      const scripts = scriptsOf(path.join(at, "package.json"));
      const text = AROUND_INSTALL.flatMap((name) => scripts?.get(name) ?? []).join("\n");
      return text === "" ? [] : [{ text, dir: at }];
    });
  if (!own.some((word) => word.startsWith("run")) && NAMES_PACKAGES.has(verb)) return [];
  // `concurrently npm:deploy`, `nx run web:deploy`, `turbo run web#deploy`
  const inTasks = [program, ...own].some((word) => word === "nx" || word === "turbo");
  const words = [
    program,
    verb,
    ...own.flatMap((word) =>
      inTasks
        ? [word, word.split(/[:#]/u).at(-1)!]
        : [regExpReplace(word, /^(?:npm|pnpm|yarn|bun):/u, "")],
    ),
  ];
  const named = [...dirs, ...foldersNamed(dirs, words)];
  const all = words.some((word) => regExpTest(ALL_PACKAGES, word));
  const places = new Set(named.flatMap((place) => nearestPackage(place) ?? []));
  const isNamed = new Set(places);
  if (all) for (const place of [...places]) for (const one of foldersBelow(place)) places.add(one);
  return [...places].flatMap((place) => {
    const scripts = scriptsOf(path.join(place, "package.json"));
    if (scripts === undefined)
      return isNamed.has(place) ? [{ text: "", dir: place, unread: true as const }] : [];
    const onlyShows = verb === "version" && own.filter((word) => !word.startsWith("-")).length < 2;
    // `npm version patch` runs `postversion`, also where no script has the name `version`.
    const names =
      isManager && RUNS_AROUND.has(verb) && !onlyShows ? [...scripts.keys(), verb] : scripts.keys();
    return [...new Set(names)]
      .filter((name) =>
        words.some(
          (word) => word === name || (word.includes("*") && name.startsWith(word.split("*")[0]!)),
        ),
      )
      .map((name) => ({
        text: [`pre${name}`, name, `post${name}`]
          .flatMap((key) => scripts.get(key) ?? [])
          .join("\n"),
        dir: place,
      }));
  });
}

/** Folders among the words: `--prefix web`, `-C web`, `--cwd=web`. */
function foldersNamed(dirs: readonly string[], words: readonly string[]): readonly string[] {
  return words
    .map((word) =>
      word.startsWith("-")
        ? (word.split("=")[1] ?? regExpReplace(word, /^-(?:C(?=.)|.*)/u, ""))
        : word,
    )
    .filter((word) => word !== "")
    .flatMap((word) => dirs.map((dir) => path.resolve(dir, word)))
    .filter((place) => sizeOf(path.join(place, "package.json")) !== undefined || isFolder(place));
}

function nearestPackage(dir: string): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    if (sizeOf(path.join(at, "package.json")) !== undefined) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** The folders of packages below `dir`, as projects with many packages lay them out: `web` or `apps/web`. */
function foldersBelow(dir: string): readonly string[] {
  const below = (place: string): readonly string[] => {
    try {
      return readdirSync(place, { withFileTypes: true })
        .filter((one) => one.isDirectory() && !regExpTest(/^\.|^node_modules$/u, one.name))
        .slice(0, MOST_FOLDERS)
        .map(({ name }) => path.join(place, name));
    } catch {
      return [];
    }
  };
  const first = below(dir);
  return [...first, ...first.flatMap(below)]
    .slice(0, MOST_FOLDERS)
    .filter((place) => sizeOf(path.join(place, "package.json")) !== undefined);
}

/** The scripts of a package.json; undefined when the file is too large to be read. */
const scriptsOf = (file: string): ReadonlyMap<string, string> | undefined =>
  once(`scripts ${file}`, () => readScripts(file));
function readScripts(file: string): ReadonlyMap<string, string> | undefined {
  if (isTooLarge(file)) return undefined;
  try {
    const all: unknown = JSON.parse(textOf(file) ?? "{}");
    const scripts: unknown =
      typeof all === "object" && all !== null && Object.hasOwn(all, "scripts")
        ? (all as { readonly scripts: unknown }).scripts
        : undefined;
    if (typeof scripts !== "object" || scripts === null) return new Map();
    return new Map(
      Object.entries(scripts).filter((one): one is [string, string] => typeof one[1] === "string"),
    );
  } catch {
    return new Map(); // not JSON
  }
}

/** The JSON object of a file, or nothing. */
function objectOf(file: string): Readonly<Record<string, unknown>> {
  try {
    const all: unknown = JSON.parse(textOf(file) ?? "{}");
    return typeof all === "object" && all !== null ? (all as Record<string, unknown>) : {};
  } catch {
    return {}; // not JSON
  }
}
const own = (all: unknown, name: string): unknown =>
  typeof all === "object" && all !== null && Object.hasOwn(all, name)
    ? (all as Readonly<Record<string, unknown>>)[name]
    : undefined;

/** `composer deploy` and `composer run deploy`; `@test` in a script is another one of them. */
function composerScripts(dirs: readonly string[], words: readonly string[]): readonly Script[] {
  const verb = words.find((word) => !word.startsWith("-")) ?? "";
  const events =
    verb === "install" || verb === "update"
      ? [`pre-${verb}-cmd`, `post-${verb}-cmd`, "post-autoload-dump"]
      : [];
  return [...dirs, ...foldersNamed(dirs, words)].flatMap((dir) => {
    const file = path.join(dir, "composer.json");
    if (isTooLarge(file)) return [{ text: "", dir, unread: true as const }];
    const scripts = own(objectOf(file), "scripts");
    const rows = [...words, ...events]
      .flatMap((name) => own(scripts, name) ?? [])
      .filter((row): row is string => typeof row === "string")
      .map((row) =>
        regExpReplace(regExpReplace(row, /^@(?=(?:php|composer)\b)/u, ""), /^@/u, "composer run "),
      );
    return rows.length === 0 ? [] : [{ text: rows.join("\n"), dir }];
  });
}

/** Without the comments and the last commas of `deno.jsonc`. */
const withoutComments = (text: string): string =>
  regExpReplace(
    regExpReplace(text, /("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, "$1"),
    /,(?=\s{0,200}[}\]])/gu,
    "",
  );
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** `deno task deploy`: a line, or an object with `command` and `dependencies`. */
function denoTasks(dirs: readonly string[], words: readonly string[]): readonly Script[] {
  return dirs.flatMap((dir) => {
    const file = ["deno.json", "deno.jsonc"]
      .map((name) => path.join(dir, name))
      .find((one) => sizeOf(one) !== undefined);
    if (file === undefined) return packageScripts([dir], "npm", ["run", ...words]);
    const json = once(`json ${file}`, () => withoutComments(textOf(file) ?? ""));
    if (isTooLarge(file) || !isJson(json)) return [{ text: "", dir, unread: true as const }];
    const all = own(JSON.parse(json), "tasks");
    const rows = words.flatMap((name) => {
      const task = own(all, name);
      const first = own(task, "dependencies");
      return [
        ...(Array.isArray(first) ? first.map((one) => `deno task ${String(one)}`) : []),
        ...[task, own(task, "command")].filter((row): row is string => typeof row === "string"),
      ];
    });
    return rows.length === 0 ? [] : [{ text: rows.join("\n"), dir }];
  });
}

/** `task deploy` of a Taskfile: the rows of its block. `task: build` and the names behind `deps` are other tasks. */
function tasks(dirs: readonly string[], words: readonly string[]): readonly Script[] {
  if (words.some((word) => regExpTest(/^(?:-n|--dry|-l|-a|--list(?:-all)?|--summary)$/u, word)))
    return [];
  const at = words.findIndex((word) => regExpTest(/^(?:-t|--taskfile)$/u, word));
  const names =
    at >= 0
      ? [words[at + 1] ?? ""]
      : ["Taskfile", "taskfile"].flatMap((name) =>
          [".yml", ".yaml", ".dist.yml", ".dist.yaml"].map((ending) => `${name}${ending}`),
        );
  const plain = words.filter(
    (word, index) =>
      !word.startsWith("-") && !word.includes("=") && !(words[index - 1] ?? "").startsWith("-"),
  );
  const found = [...new Set([...dirs, ...foldersNamed(dirs, words)])].flatMap((dir) => {
    const file = names
      .map((name) => path.resolve(dir, name))
      .find((one) => sizeOf(one) !== undefined);
    return file === undefined
      ? []
      : [{ dir, blocks: once(`tasks ${file}`, () => blocksOf(textOf(file) ?? "")) }];
  });
  if (found.length === 0) return [];
  // A task of another file (`docs:deploy`), another name of one, a file too large, or a form that is not read here.
  if (plain.some((word) => !found.some(({ blocks }) => blocks.has(word))))
    return [{ text: "", dir: found[0]!.dir, unread: true as const }];
  return found.flatMap(({ dir, blocks }) => {
    const wanted = words.filter((word) => blocks.has(word));
    if (plain.length === 0 && blocks.has("default")) wanted.push("default");
    const rows = wanted.flatMap((name) => blocks.get(name) ?? []);
    return rows.length === 0 ? [] : [{ text: rows.join("\n"), dir }];
  });
}

/**
 * The tasks of a Taskfile, each with what it runs, one command in a row. Only the plain form of YAML is read: a name, below it
 * `cmds`, `cmd` and `deps`, a list, a text over several rows. A task in brackets is read piece by piece.
 */
function blocksOf(text: string): ReadonlyMap<string, readonly string[]> {
  const blocks = new Map<string, string[]>();
  let open: string[] | undefined;
  let isIn = false;
  /** How far in the names of the tasks stand, and what belongs to one of them. */
  let depth: number | undefined;
  let inner: number | undefined;
  let part = "";
  /** The row that a text began on, and what joins its rows. */
  let began: { readonly indent: number; readonly by: "\n" | " " | "" } | undefined;
  const add = (written: string): void => {
    const words = plainRow(written);
    if (open === undefined || words === "") return;
    const other = regExpExec(/^task\s*:\s*(\S+)/u, words);
    open.push(
      other !== null ? `task ${plainRow(other[1]!)}` : part === "deps" ? `task ${words}` : words,
    );
  };
  const read = (value: string, indent: number): void => {
    const form = regExpExec(/^([|>])[+-]?\d?$/u, value);
    if (form !== null) {
      open?.push("");
      began = { indent, by: form[1] === "|" ? "\n" : " " };
    } else if (regExpTest(/^[[{]/u, value)) {
      for (const piece of value.split(/[[\]{},]+/u))
        add(regExpReplace(piece.trim(), /^(?:cmds?|deps|defer)\s*:\s*/u, ""));
    } else if (value !== "") {
      add(value);
      began = { indent, by: "" }; // it may go on in deeper rows
    }
  };
  for (const row of text.split(/\r?\n/u)) {
    const words = row.trim();
    const indent = row.length - row.trimStart().length;
    const isItem = regExpTest(/^-(?:\s|$)/u, words);
    const item = isItem ? words.slice(1).trimStart() : words;
    const key = regExpExec(/^["']?([\w:.*-]+)["']?\s*:(?:\s+|$)/u, item.slice(0, 200));
    if (began !== undefined && (words === "" || indent > began.indent)) {
      if (words === "") continue;
      if (began.by !== "" || (!isItem && key === null)) {
        open?.push(`${open.pop() ?? ""}${began.by === "" ? " " : began.by}${words}`);
        continue;
      }
    }
    began = undefined;
    if (words === "" || words.startsWith("#")) continue;
    if (indent === 0) {
      isIn = regExpTest(/^tasks\s*:/u, row);
      depth = undefined;
      open = undefined;
      continue;
    }
    if (!isIn) continue;
    depth ??= indent;
    if (indent <= depth) {
      open = key === null || isItem ? undefined : [];
      if (open !== undefined) blocks.set(key![1]!, open);
      inner = undefined;
      part = "cmds";
      if (open !== undefined) read(item.slice(key![0].length), indent);
      continue;
    }
    inner ??= indent;
    if (key !== null && !isItem && indent === inner) part = key[1]!;
    // What it says about itself, its variables and files start nothing of their own here.
    if (!regExpTest(/^(?:cmds?|deps|task|defer)$/u, part)) continue;
    if (key === null) read(item, indent);
    else if (key[1] === "task") add(item);
    else if (regExpTest(/^(?:cmds?|deps|defer)$/u, key[1]!))
      read(item.slice(key[0].length), indent);
  }
  return blocks;
}
/** A YAML value without the quotes around it. */
const plainRow = (text: string): string =>
  regExpReplace(regExpReplace(text, /^(["'])(.*)\1$/u, "$2"), /^[|>][+-]?$/u, "");

/** What the targets among `words` run, or the first target when none is named, with the targets in front of each. */
/** A recipe calls its own file again by this name. */
const MAKE = /\$[({]MAKE[)}]/gu;

function targets(
  dirs: readonly string[],
  words: readonly string[],
  isJust: boolean,
): readonly Script[] {
  if (words.some((word) => ["-n", "--dry-run", "--just-print", "--recon"].includes(word)))
    return [];
  const folders = [...dirs, ...foldersNamed(dirs, words)];
  const named = words.filter((_, at) =>
    regExpTest(/^(?:-f|--file|--makefile|--justfile)$/u, words[at - 1] ?? ""),
  );
  const names =
    named.length > 0
      ? named
      : isJust
        ? ["justfile", "Justfile", ".justfile"]
        : ["GNUmakefile", "makefile", "Makefile"];
  return folders.flatMap((dir) => {
    const found = names
      .map((name) => path.resolve(dir, name))
      .find((one) => sizeOf(one) !== undefined);
    if (found === undefined) return [];
    const unread: Script = { text: "", dir, unread: true };
    const file = once(`recipes ${String(isJust)} ${dir}\0${found}`, () => {
      const whole = withParts(found, dir);
      return whole === undefined
        ? undefined
        : { isPartly: whole.isPartly, recipes: recipesOf(whole.text, isJust) };
    });
    if (file === undefined) return [unread];
    const { recipes } = file;
    const wanted = words.filter((word) => recipes.has(word));
    // The target can stand in a part that Omega did not find.
    const isMissing = (word: string): boolean =>
      regExpTest(/^[a-z][\w./-]*$/iu, word) &&
      !recipes.has(word) &&
      !named.includes(word) &&
      !isFolder(path.resolve(dir, word));
    if (file.isPartly && wanted.length === 0 && words.some(isMissing)) return [unread];
    if (wanted.length === 0) wanted.push(...[...recipes.keys()].slice(0, 1));
    const texts: string[] = [];
    for (const name of wanted) {
      const recipe = recipes.get(name);
      if (recipe === undefined) continue;
      texts.push(...recipe.rows);
      wanted.push(...recipe.first.filter((one) => !wanted.includes(one)));
    }
    return [{ text: texts.join("\n"), dir }];
  });
}

/** A Makefile or justfile with the files it takes in (`include deploy.mk`); undefined when it is too large. */
function withParts(
  file: string,
  dir: string,
): { readonly text: string; readonly isPartly: boolean } | undefined {
  const texts: string[] = [];
  let isPartly = false;
  let size = 0;
  const files = [file];
  for (const one of files) {
    const text = textOf(one);
    if (text === undefined) {
      if (one === file) return undefined;
      isPartly = true;
      continue;
    }
    size += text.length;
    if (size > LARGEST_IN_PARTS) return undefined;
    texts.push(text);
    for (const [, names] of text.matchAll(/^(?:-|s)?(?:include|import\??|mod)[ \t]+(.{1,500})$/gmu))
      for (const name of names!.split(/\s+/u).map(plainRow)) {
        if (name === "" || name.startsWith("#")) break;
        const next = path.resolve(dir, name);
        if (files.includes(next)) continue;
        if (files.length >= MOST_SCRIPTS) return undefined;
        files.push(next);
      }
  }
  return { text: texts.join("\n"), isPartly };
}

interface Recipe {
  readonly first: readonly string[];
  readonly rows: string[];
}
function recipesOf(text: string, isJust: boolean): ReadonlyMap<string, Recipe> {
  const recipes = new Map<string, Recipe>();
  let open: readonly Recipe[] = [];
  for (const row of text.split("\n")) {
    // Many blanks beside each other would take the pattern minutes.
    const words = regExpReplace(row, /\s+/gu, " ");
    if (words.length > LONGEST_ROW) {
      for (const recipe of open) recipe.rows.push(words.trimStart());
      continue;
    }
    const head = regExpExec(
      /^@?([\w./-][\w./ -]*?)(?:\s+[^:=]*)?\s*::?(?!=)([^#;=]*)(?:;(.*))?/u,
      words,
    );
    if (head !== null) {
      // Behind the name of a recipe in a justfile stand its parameters; in a Makefile each word is a target.
      const names = isJust ? head[1]! : words.slice(0, words.indexOf(":"));
      open = names
        .split(/\s+/u)
        .filter((name) => name !== "" && !name.startsWith("."))
        .map((name) => {
          const recipe = recipes.get(name) ?? { first: head[2]!.split(/\s+/u), rows: [] };
          recipes.set(name, recipe);
          return recipe;
        });
      if (head[3] !== undefined) for (const recipe of open) recipe.rows.push(head[3]);
    } else if (regExpTest(/^\s+\S/u, row))
      // `@` hides the row, `-` goes on when it fails.
      for (const recipe of open)
        recipe.rows.push(regExpReplace(regExpReplace(row, /^\s+[@+-]*\s*/u, ""), MAKE, "make"));
  }
  return recipes;
}

/** The shell file that these words begin with, without its comments. Its path can have blanks in it. */
function shellFiles(dirs: readonly string[], words: readonly string[]): readonly Script[] {
  const names = words.slice(0, 6).map((_, at) => words.slice(0, at + 1).join(" "));
  return dirs.flatMap((dir) => {
    const name = names.find((one) => fileOf(dir, one));
    if (name !== undefined && regExpTest(SHELL_FILE, name) && isTooLarge(path.resolve(dir, name)))
      return [{ text: "", dir, unread: true as const }];
    const text = name === undefined ? undefined : textOf(path.resolve(dir, name));
    if (
      text === undefined ||
      !(regExpTest(SHELL_FILE, name!) || regExpTest(/^#!.*\b(?:sh|bash|zsh|dash|ksh)\b/u, text))
    )
      return [];
    const isBatch = regExpTest(/\.(?:cmd|bat)$/iu, name!);
    const rows = text
      .split(/\r?\n/u)
      .filter((row) => !regExpTest(isBatch ? /^\s*@?(?:::|rem\b)/iu : /^\s*#/u, row))
      .map((row) => (isBatch ? regExpReplace(row, /^\s*@?(?:call\s+)?/iu, "") : row));
    return [{ text: rows.join("\n"), dir }];
  });
}

/** Nobody has said yes yet, so a path on another computer (`\\\\server\\share`) is not looked at: Windows would sign in there. */
const isHere = (place: string): boolean =>
  lookupSpelling(place) === place && placeElsewhere(place) === undefined;
/** The size of a file; undefined when there is none. */
function sizeOf(file: string): number | undefined {
  if (!isHere(file)) return undefined;
  try {
    const found = statSync(file);
    return found.isFile() ? found.size : undefined;
  } catch {
    return undefined;
  }
}
const isTooLarge = (file: string): boolean => (sizeOf(file) ?? 0) > LARGEST_FILE;
const fileOf = (dir: string, name: string): boolean =>
  sizeOf(path.resolve(dir, name)) !== undefined;
function isFolder(place: string): boolean {
  if (!isHere(place)) return false;
  try {
    return statSync(place).isDirectory();
  } catch {
    return false;
  }
}
function textOf(file: string): string | undefined {
  const size = sizeOf(file);
  if (size === undefined || size > LARGEST_FILE) return undefined;
  try {
    return regExpReplace(readFileSync(file, "utf8"), /^\uFEFF/u, "");
  } catch {
    return undefined;
  }
}
