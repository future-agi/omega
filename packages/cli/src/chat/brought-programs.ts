/**
 * Lines that bring a program from the internet and start it, or that add packages, and scripts of the project whose name says that
 * they publish or deploy. A chat asks a person before each of them, every time, also in a trusted folder where commands are held in
 * it: a fence keeps the files of this computer, not what is sent. What the project's lock file names already, and a tool that lies in
 * the project, are the project's own.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { programOf } from "./far-acts.js";
import { readGit } from "./git-reads.js";
import { lookOf, repositoryOf, type OpenFolder } from "./looking-commands.js";
import { type PlainCommand, readPlainCommandLine } from "./plain-command-line.js";
import { followCd } from "./yes-kinds.js";

const BRINGS = "this gets a program from the internet and runs it";
const ADDS = "this installs packages, and what they bring can run on this computer";
const acts = (name: string): string => `this can change things outside this computer (${name})`;

const listOf = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Most lines name none of these and are not read a second time. */
const MAY_BE =
  /deploy|release|publish|(?<![\w-])(?:deno|dx|npx|bunx|pnpx|uvx|pipx|uv|npm|pnpm|yarn|bun|corepack|cargo|gem|go|composer|poetry|pdm|pipenv|pip[\d.]*|python[\d.]*|conda|mamba|bundle|curl|wget)(?![\w-])/iu;

const REMOTE = /^(?:https?:\/\/|npm:|jsr:|git\+|github:)/iu;
const ASSIGNMENT = /^[A-Za-z_]\w*=/u;
/** They start the command behind them and are no part of it. The ones of the system are read by the sandbox's reader already. */
const BEFORE = listOf(
  "corepack cross-env dotenv dotenvx env-cmd direnv mise volta op doppler infisical aws-vault",
);
const RUNNERS = listOf("npx bunx pnpx uvx dx");
/** They take a program from the internet also when the project has one of that name. */
const ALWAYS_BRINGS = listOf("uvx dx");
const INSTALL = listOf("install i in ins inst insta instal isnt isnta isntal isntall add a");
const MANAGERS = listOf("npm pnpm yarn bun");
/** Options of the package managers and runners whose value is a word of its own. */
const WITH_VALUE =
  /^(?:-[wCcF]|--(?:workspace|filter|cwd|dir|prefix|registry|config|userconfig|cache|loglevel|reporter|network|modules-dir|store-dir|node-options|directory|project|python|index|index-url|extra-index-url|manifest-path|target|features|cert|location|log-level|import-map|seed|v8-flags|with|from|spec))$/u;

/** The plain words of a command, without its options and their values. */
function plainWords(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  return own.filter(
    (word, at) =>
      word !== "" && !word.startsWith("-") && !regExpTest(WITH_VALUE, own[at - 1] ?? ""),
  );
}

/** `./tool`, `../tool.tgz`, `file:tool`: it lies on this computer. */
const isHere = (word: string): boolean =>
  regExpTest(/^(?:\.{1,2}(?:[\\/]|$)|[\\/~]|[a-z]:[\\/]|file:|link:|workspace:)/iu, word);

/** Whether `npx NAME` starts a tool that lies in the project. */
function isInstalled(name: string, root: string, dir: string): boolean {
  if (!regExpTest(/^(?:@[\w.-]+\/)?[\w.-]+$/u, name)) return false;
  for (let from = dir; ; from = path.dirname(from)) {
    const modules = path.join(from, "node_modules");
    if (existsSync(path.join(modules, ".bin", name))) return true;
    if (name.startsWith("@") && existsSync(path.join(modules, name, "package.json"))) return true;
    if (from === root || path.dirname(from) === from) return false;
  }
}

/** `npx NAME`, `npm exec NAME`, `pnpm dlx NAME`, `uv tool run NAME`: the arguments of what starts it, and whether the project's own counts. */
function runnerOf(
  program: string,
  args: readonly string[],
): { readonly args: readonly string[]; readonly ownCounts: boolean } | undefined {
  if (RUNNERS.has(program)) return { args, ownCounts: !ALWAYS_BRINGS.has(program) };
  const [first = "", second = ""] = plainWords(args);
  const behind = (word: string, ownCounts: boolean) => ({
    args: args.slice(args.indexOf(word) + 1),
    ownCounts,
  });
  if (program === "npm" && ["exec", "x", "exe"].includes(first)) return behind(first, true);
  if (program === "npm" && ["init", "innit", "create"].includes(first)) return behind(first, false);
  if (program === "bun" && first === "x") return behind(first, true);
  if ((program === "bun" || program === "yarn" || program === "pnpm") && first === "create")
    return behind(first, false);
  if ((program === "pnpm" || program === "yarn") && first === "dlx") return behind(first, false);
  if (program === "pipx" && first === "run") return behind(first, false);
  if (program === "uv" && first === "tool" && second === "run") return behind(second, false);
  if (program === "deno" && first === "x") return behind(first, false);
  // `go run example.com/tool@latest`; a file or folder of the project has no version.
  if (program === "go" && first === "run" && second.includes("@")) return behind(first, false);
  return undefined;
}

/** A runner of packages brings a program that does not lie in the project. */
function runsPackage(program: string, all: readonly string[], root: string, dir: string): boolean {
  const runner = runnerOf(program, all);
  if (runner === undefined) return false;
  const { args } = runner;
  // `npx --no-install x` and `npm exec --no x` never bring anything.
  if (args.some((word) => regExpTest(/^--no(?:-install)?$/u, word))) return false;
  if (
    args.some((word) =>
      regExpTest(/^(?:-p|--package(?:=.*)?|--from(?:=.*)?|--spec(?:=.*)?)$/u, word),
    )
  )
    return true;
  const [name] = plainWords(args.filter((word) => word !== "--"));
  if (name === undefined || isHere(name)) return false;
  return !(runner.ownCounts && isInstalled(name, root, dir));
}

/** `deno run https://…`, `deno run npm:…`, also what it is told to load before. */
function denoLoads(args: readonly string[]): boolean {
  let at = 0;
  const [first = ""] = plainWords(args);
  if (
    [
      "info",
      "doc",
      "fmt",
      "lint",
      "check",
      "cache",
      "compile",
      "types",
      "add",
      "install",
      "i",
    ].includes(first)
  )
    return false;
  if (["run", "serve", "test", "bench", "watch"].includes(first)) at = args.indexOf(first) + 1;
  for (; at < args.length; at += 1) {
    const word = args[at]!;
    const loads = regExpExec(/^--(?:preload|import|require|import-map)(?:=(.*))?$/u, word);
    if (loads !== null) {
      if (regExpTest(REMOTE, loads[1] ?? args[at + 1] ?? "")) return true;
      if (loads[1] === undefined) at += 1;
    } else if (regExpTest(WITH_VALUE, word)) at += 1;
    else if (!word.startsWith("-")) return regExpTest(REMOTE, word);
  }
  return false;
}

/** `bun add x`, `uv pip install x`, `cargo add x`: a package that the project did not name yet, or newer ones than its lock file names. */
function addsPackages(program: string, args: readonly string[]): boolean {
  let words = plainWords(args);
  const isNew = (some: readonly string[]): boolean => some.some((word) => !isHere(word));
  if (MANAGERS.has(program)) {
    if (words[0] === "global") words = words.slice(1);
    if (words[0] === "workspace") words = words.slice(2);
    const [verb = "", ...names] = words;
    return INSTALL.has(verb)
      ? isNew(names)
      : ["update", "upgrade", "up", "upgrade-interactive"].includes(verb);
  }
  if (
    program === "uv" &&
    args.some((word) => regExpTest(/^--with(?:-requirements)?(?:=|$)/u, word))
  )
    return true;
  if (program === "uv" && words[0] === "pip") words = words.slice(1);
  if (program === "uv" && words[0] === "tool") words = words.slice(1);
  if (program === "composer" && words[0] === "global") words = words.slice(1);
  if (program === "go") {
    // `go get` with a name, and a program with its version.
    const [verb = "", ...names] = words;
    if (verb === "get") return isNew(names) || args.includes("-u");
    return verb === "install" && names.some((name) => name.includes("@"));
  }
  const [verb = "", ...names] = words;
  const adds: Readonly<Record<string, string>> = {
    ...{ uv: "add install", cargo: "add install", gem: "install", composer: "require" },
    ...{ poetry: "add", pdm: "add", pipenv: "install", pipx: "install inject", bundle: "add" },
    ...{ conda: "install", mamba: "install", deno: "add install i" },
  };
  const renews: Readonly<Record<string, string>> = {
    ...{ gem: "update", composer: "update upgrade", poetry: "update", pdm: "update" },
    ...{ pipenv: "update upgrade", pipx: "upgrade upgrade-all", bundle: "update" },
    ...{ conda: "update upgrade", mamba: "update upgrade" },
  };
  if (verb === "") return false;
  if ((renews[program] ?? "").split(" ").includes(verb)) return true;
  return (adds[program] ?? "").split(" ").includes(verb) && isNew(names);
}
/** `python3 -m pip install x`, `pip3.12 install x`. */
function addsWithPip(program: string, args: readonly string[]): boolean {
  const rest =
    regExpTest(/^python[\d.]*$/u, program) && args[0] === "-m" && args[1] === "pip"
      ? args.slice(2)
      : regExpTest(/^pip[\d.]*$/u, program)
        ? args
        : undefined;
  const [verb, ...names] = plainWords(rest ?? []);
  return verb === "install" && names.some((name) => !isHere(name));
}

const DEPLOYS = /^(?:(?:re|un)?deploy(?:ment)?|(?:pre)?release|(?:un)?publish)$/u;
/** `release-notes`, `test:release`, `build:release`: what else the name says. */
const PREPARES =
  /^(?:builds?|tests?|check|lint|types?|typecheck|dry|notes?|changelog|local|status|list|logs?|mock|stub|utils?|helpers?|config|verify|validate|plan|prepare)$/u;
/** Whether the name of a script says that it publishes or deploys: `deploy`, `deploy:prod`, `web:deploy`, `publishAll`. */
export function saysDeploy(name: string): boolean {
  const parts = regExpReplace(name, /([a-z\d])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/u);
  return (
    parts.some((part) => regExpTest(DEPLOYS, part)) &&
    !parts.some((part) => regExpTest(PREPARES, part))
  );
}
const TARGETS = listOf("make gmake just rake task go-task");
const PROJECT_RUNNERS = listOf("poetry pdm pipenv hatch uv");
const OWN_VERBS = listOf(
  "ls list ll la why explain view info show help uninstall remove rm un unlink outdated search docs repo bugs home owner pkg config publish pack audit fund login logout whoami cache store version test exec x dlx create init install ci",
);
const SHELLS_AND_ENGINES =
  /^(?:sh|bash|zsh|dash|ksh|source|\.|node|nodejs|tsx|ts-node|bun|deno|python[\d.]*|ruby|perl|php)$/u;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|[cm]?[jt]s|py|rb|pl|php|ps1)$/iu;

/** The script or target of the project that a command starts and whose name says that it deploys. */
function deployScript(
  written: string,
  program: string,
  args: readonly string[],
): string | undefined {
  const words = plainWords(args);
  const named = (names: readonly string[]): string | undefined =>
    names.find((name) => !regExpTest(ASSIGNMENT, name) && saysDeploy(name));
  if (MANAGERS.has(program)) {
    const rest = words[0] === "workspace" ? words.slice(2) : words;
    const [verb = "", name = ""] = rest;
    if (["run", "run-script", "rum", "urn"].includes(verb)) return named([name]);
    return program === "npm" || OWN_VERBS.has(verb) ? undefined : named([verb]);
  }
  if (TARGETS.has(program)) return named(words);
  if (["run-s", "run-p", "npm-run-all", "npm-run-all2"].includes(program)) return named(words);
  if (["turbo", "nx", "lerna", "wireit"].includes(program))
    return named(words.flatMap((word) => word.split(":")).slice(0, 4));
  if (program === "composer")
    return named(
      ["run", "run-script"].includes(words[0] ?? "") ? words.slice(1, 2) : words.slice(0, 1),
    );
  if (program === "deno" && words[0] === "task") return named(words.slice(1, 2));
  if (PROJECT_RUNNERS.has(program) && words[0] === "run") return named(words.slice(1, 2));
  // `node scripts/deploy.js`, `./deploy.sh`: the same script without its name in package.json.
  const file = regExpTest(SHELLS_AND_ENGINES, program)
    ? words.find((word) => word !== "run")
    : regExpTest(/[\\/]/u, written)
      ? written
      : undefined;
  const base = file === undefined ? "" : (file.split(/[\\/]/u).at(-1) ?? "");
  return base !== "" && (regExpTest(SCRIPT_FILE, base) || file === written)
    ? named([regExpReplace(base, SCRIPT_FILE, "")])
    : undefined;
}

const LOADERS = listOf("curl wget");
const ON_THIS_COMPUTER =
  /^(?:https?:\/\/)?(?:localhost|127\.[\d.]+|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/iu;
const baseOf = (word: string): string => word.split(/[?#]/u)[0]!.split("/").at(-1) ?? "";
/** The files that `curl` or `wget` writes, by their last name. */
function loadsInto(program: string, args: readonly string[]): readonly string[] {
  const addresses = args.filter(
    (word) =>
      regExpTest(/^(?:https?|ftp):\/\//iu, word) || regExpTest(/^[\w-]+(?:\.[\w-]+)+\//u, word),
  );
  const files: string[] = [];
  let ownNames = program === "wget";
  for (const [at, word] of args.entries()) {
    const long = regExpExec(/^--(?:output|output-document)(?:=(.*))?$/u, word);
    const short = regExpExec(
      program === "curl" ? /^-[A-Za-z]*?o(.*)$/u : /^-[A-Za-z]*?O(.*)$/u,
      word,
    );
    const value =
      long !== null
        ? (long[1] ?? args[at + 1])
        : short !== null && !word.startsWith("--")
          ? short[1] || args[at + 1]
          : undefined;
    if (value !== undefined) {
      files.push(baseOf(value));
      if (program === "wget") ownNames = false;
    }
    if (
      program === "curl" &&
      (regExpTest(/^-[A-Za-z]*O/u, word) || word.startsWith("--remote-name"))
    )
      ownNames = true;
  }
  return [...files, ...(ownNames ? addresses.map(baseOf) : [])];
}

/** `curl … > a.sh && sh a.sh`, `curl … | node`: what was loaded is started in the same line. */
function startsWhatItLoads(line: string): boolean {
  const commands = readPlainCommandLine(line);
  if (commands === undefined) return false;
  const loaded = new Set<string>();
  let isFlowing = false;
  for (const { words, afterPipe, output } of commands) {
    const [first, ...rest] = words.map(({ text }) => text);
    const program = programOf(first!);
    const args = rest;
    if (!afterPipe) isFlowing = false;
    const isEngine = regExpTest(SHELLS_AND_ENGINES, program);
    const file = isEngine ? args.find((word) => word === "-" || !word.startsWith("-")) : undefined;
    if (afterPipe && isFlowing && isEngine && (file === undefined || file === "-")) return true;
    if (loaded.has(baseOf(first!)) || (isEngine && loaded.has(baseOf(file ?? "")))) return true;
    if (LOADERS.has(program) && !args.some((word) => regExpTest(ON_THIS_COMPUTER, word))) {
      isFlowing = true;
      for (const name of loadsInto(program, args)) loaded.add(name);
    }
    if (isFlowing && output !== undefined) loaded.add(baseOf(output.text));
    if (isFlowing && program === "tee")
      for (const word of args) if (!word.startsWith("-")) loaded.add(baseOf(word));
    if ((program === "mv" || program === "cp") && args.some((word) => loaded.has(baseOf(word))))
      loaded.add(baseOf(args.at(-1) ?? ""));
    loaded.delete("");
  }
  return false;
}

/**
 * Why a person is asked about `line` each time, or undefined. `commands`: the commands that it starts, as the sandbox's reader gives
 * them. `root` is the open folder, `dir` the one that the line starts in.
 */
export function bringsPrograms(
  line: string,
  commands: () => readonly string[] | Promise<readonly string[]>,
  root: string,
  dir: string,
): Promise<string | undefined> | undefined {
  return regExpTest(MAY_BE, line) ? whyOf(line, commands, root, dir) : undefined;
}
async function whyOf(
  line: string,
  commands: () => readonly string[] | Promise<readonly string[]>,
  root: string,
  dir: string,
): Promise<string | undefined> {
  if (startsWhatItLoads(line)) return BRINGS;
  for (const command of await commands()) {
    let words: readonly string[] = command.split(/\s+/u).filter((word) => word !== "");
    for (;;) {
      const start = words.findIndex((word) => !regExpTest(ASSIGNMENT, word));
      if (start < 0) break;
      const written = words[start]!;
      const program = programOf(written);
      const args = words.slice(start + 1);
      if (runsPackage(program, args, root, dir) || (program === "deno" && denoLoads(args)))
        return BRINGS;
      if (addsPackages(program, args) || addsWithPip(program, args)) return ADDS;
      const script = deployScript(written, program, args);
      if (script !== undefined) return acts(script);
      if (!BEFORE.has(program)) break;
      const next = args.findIndex(
        (word) =>
          !word.startsWith("-") && !regExpTest(ASSIGNMENT, word) && !["exec", "run"].includes(word),
      );
      if (next < 0) break;
      words = args.slice(next);
    }
  }
  return undefined;
}

/** Options of `npm install` and `pnpm install` that change nothing about what is installed. */
const QUIET_INSTALL =
  /^(?:-s|-q|--(?:silent|quiet|no-audit|no-fund|no-progress|prefer-offline|offline|ignore-scripts|omit=(?:dev|optional)|loglevel=\w+))$/u;
const NAMED = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
function jsonOf(file: string): Readonly<Record<string, unknown>> | undefined {
  try {
    return recordOf(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}
const textOf = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const entries = (value: unknown): string =>
  JSON.stringify(Object.entries(recordOf(value) ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Where packages come from when nobody says otherwise, and the registry that the settings of npm name. */
function registries(dir: string): readonly string[] {
  const named = [
    textOf(path.join(dir, ".npmrc")),
    textOf(path.join(homedir(), ".npmrc")),
    ...Object.entries(process.env).flatMap(([name, value]) =>
      regExpTest(/^npm_config_registry$/iu, name) ? [`registry=${value}`] : [],
    ),
  ].flatMap(
    (text) => regExpExec(/^\s*registry\s*=\s*["']?(https:\/\/[^\s"']+)/mu, text)?.[1] ?? [],
  );
  return ["https://registry.npmjs.org/", "https://registry.yarnpkg.com/", ...named].map((one) =>
    one.endsWith("/") ? one : `${one}/`,
  );
}
/** Whether every package of a lock file comes from a registry: none by http, from a git server or from another place. */
function comesFromRegistry(packages: Readonly<Record<string, unknown>>, dir: string): boolean {
  const known = registries(dir);
  return Object.values(packages).every((one) => {
    const from = recordOf(one)?.resolved;
    if (from === undefined) return recordOf(one)?.link !== true;
    return typeof from === "string" && known.some((registry) => from.startsWith(registry));
  });
}
/** Whether the disk has the file as it is since before `since`. One that is not there is none that somebody has changed. */
function isOlderThan(file: string, since: number): boolean {
  try {
    const found = lstatSync(file, { throwIfNoEntry: false });
    return found === undefined || (found.isFile() && found.ctimeMs < since);
  } catch {
    return false;
  }
}
/**
 * Whether git has these files of `dir` as they are, from before `since`: nothing of this chat has changed them, also not with a
 * commit. Without git nobody can say that.
 */
function areFromBefore(
  root: string,
  dir: string,
  names: readonly string[],
  since: number | undefined,
  /** Other folders whose files of these names count as well. */
  others: readonly string[] = [],
): boolean {
  // The time of a commit is what its author says. This one is when the file came to lie here: an edit, `git switch`, a merge and a pull
  // all make it new, and no program can set it back.
  const places = [...new Set([dir, ...others])].flatMap((place) =>
    [...names, ".npmrc", "npm-shrinkwrap.json", "pnpm-workspace.yaml", ".pnpmfile.cjs"].map(
      (name) => path.join(place, name),
    ),
  );
  if (since === undefined || !places.every((file) => isOlderThan(file, since))) return false;
  const top = since === undefined ? undefined : repositoryOf(root, dir);
  if (top === undefined || since === undefined) return false;
  const files = names.map((name) => path.relative(top, path.join(dir, name)));
  const all = [...files, path.relative(top, path.join(dir, ".npmrc"))];
  const tracked = readGit(top, ["ls-files", "-z", "--", ...files]);
  const changed = readGit(top, ["status", "--porcelain", "-z", "--ignored", "--", ...all]);
  const last = readGit(top, ["log", "-1", "--format=%ct", "--", ...all]);
  if (tracked === undefined || changed !== "" || last === undefined) return false;
  const time = Number(last.trim()) * 1_000;
  return (
    tracked.split("\0").filter((name) => name !== "").length === files.length &&
    time > 0 &&
    // Git counts whole seconds.
    time + 1_000 <= since
  );
}

/** Whether `npm install` brings what `npm ci` brings: its lock file names all that package.json asks for, in the same words. */
export function lockFileHasAll(dir: string): boolean {
  const wanted = jsonOf(path.join(dir, "package.json"));
  const lock = jsonOf(path.join(dir, "package-lock.json"));
  const packages = recordOf(lock?.packages);
  const own = recordOf(packages?.[""]);
  if (wanted === undefined || packages === undefined || own === undefined) return false;
  if (typeof lock?.lockfileVersion !== "number" || lock.lockfileVersion < 2) return false;
  // Workspaces have lists of their own, and what replaces a version stands nowhere in the lock file.
  if (
    ["workspaces", "overrides"].some((key) => wanted[key] !== undefined || own[key] !== undefined)
  )
    return false;
  if (existsSync(path.join(dir, "npm-shrinkwrap.json"))) return false;
  // `package-lock=false` has npm leave the lock file alone.
  if (
    [path.join(dir, ".npmrc"), path.join(homedir(), ".npmrc")].some((file) =>
      regExpTest(
        /^\s*(?:package-lock|shrinkwrap|before|global|prefix|location)\b/imu,
        textOf(file),
      ),
    ) ||
    Object.keys(process.env).some((name) =>
      regExpTest(/^npm_config_(?:package_lock|shrinkwrap|before|global|prefix|location)$/iu, name),
    )
  )
    return false;
  if (!comesFromRegistry(packages, dir)) return false;
  // `https://…`, `git+ssh:…`, `a/b` and `file:…` are places, and npm goes there although the lock file does not name them.
  const wishes = NAMED.flatMap((key) => Object.values(recordOf(wanted[key]) ?? {}));
  if (wishes.some((wish) => typeof wish !== "string" || regExpTest(/[:/]/u, wish))) return false;
  return NAMED.every(
    (key) =>
      entries(wanted[key]) === entries(own[key]) &&
      (key === "peerDependencies" ||
        Object.keys(recordOf(wanted[key]) ?? {}).every(
          (name) => recordOf(packages[`node_modules/${name}`]) !== undefined,
        )),
  );
}

/**
 * The line with `npm ci` in the place of each `npm install` that brings the same packages, and of `pnpm install --frozen-lockfile`,
 * which stops where the lock file does not have all: it is rated like that. Undefined when it has none.
 */
export function asLocked(
  folder: OpenFolder | undefined,
  line: string,
  cwd = ".",
  /** When the chat began. Undefined where nobody knows what was done in it before. */
  since?: number,
): string | undefined {
  if (folder === undefined || !regExpTest(/\bp?npm\s+(?:i|install)\b/u, line)) return undefined;
  const commands = readPlainCommandLine(line);
  if (commands === undefined) return undefined;
  let dir: string | undefined = path.resolve(folder.root, cwd);
  let rated = line;
  const found: { readonly start: number; readonly end: number }[] = [];
  for (const command of commands) {
    const [first] = command.words;
    if (first.text === "cd" && !first.quoted) {
      dir = followCd(folder, command, dir);
      if (dir === undefined) break;
      continue;
    }
    if (isLocked(command, dir, folder.root, since)) {
      found.push({ start: first.start, end: command.words.at(-1)!.end });
      continue;
    }
    // Behind a command that does more than look nobody knows the two files: `npm pkg set`, `git pull`, `export`.
    if (!lookOf(folder, command, dir).looks) break;
  }
  for (const { start, end } of found.reverse())
    rated = `${rated.slice(0, start)}npm ci${rated.slice(end)}`;
  return found.length === 0 ? undefined : rated;
}
function isLocked(
  { words, variables }: PlainCommand,
  dir: string,
  root: string,
  since: number | undefined,
): boolean {
  const [program, verb, ...options] = words.map(({ text }) => text);
  if (variables.length > 0 || words.some(({ pattern }) => pattern)) return false;
  if (verb !== "install" && verb !== "i") return false;
  if (dir !== root && !dir.startsWith(`${root}${path.sep}`)) return false;
  if (program === "npm")
    return (
      options.every((one) => regExpTest(QUIET_INSTALL, one)) &&
      lockFileHasAll(dir) &&
      areFromBefore(root, dir, ["package.json", "package-lock.json"], since)
    );
  if (program !== "pnpm" || !options.includes("--frozen-lockfile")) return false;
  if (!options.every((one) => one === "--frozen-lockfile" || regExpTest(QUIET_INSTALL, one)))
    return false;
  for (let from = dir; ; from = path.dirname(from)) {
    if (existsSync(path.join(from, "pnpm-lock.yaml")))
      return (
        // It names an address only for what comes from another place than the registry.
        !regExpTest(
          /\b(?:tarball|repo|directory)["']?\s*:|\btype["']?\s*:\s*["']?(?:git|directory)\b/u,
          textOf(path.join(from, "pnpm-lock.yaml")),
        ) && areFromBefore(root, from, ["package.json", "pnpm-lock.yaml"], since, [dir])
      );
    if (from === root || path.dirname(from) === from) return false;
  }
}
