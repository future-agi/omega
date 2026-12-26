/**
 * How Omega starts programs. On Windows a bare name, such as `git`, is started by its full path from the person's PATH. Linux and macOS find it
 * there by themselves; only where the first one lies in the project does Omega name the next one outside. Every module of Omega takes
 * `spawn`, `spawnSync`, `execFile` and `execFileSync` from here, not from Node (own-programs.test.ts holds the list):
 *
 * - `spawn`, `spawnSync`, `execFile`, `execFileSync`: Omega's helper programs. One outside the project; on Linux and macOS one of the project's own
 *   environment when there is no other and the person trusts the project (pathForHelpers). In a chat whose folder is not trusted no git where it would
 *   go to another computer (own-git.ts in core). On Linux and macOS those that look for other programs themselves (LOOK_THEMSELVES) get that PATH;
 * - `spawnForPerson`, `spawnSyncForPerson`: a program the settings of the person name, or one the person goes on to use, such as an editor or a browser. It may
 *   lie in a folder of PATH inside the project, such as an active Python environment, once the person trusts the project. `open` and `xdg-open` are
 *   Omega's own choice (SHOWS) and found as its helpers are;
 * - `spawnForProject`: a command of the project or of the command line. PATH first; one that is only in the project starts as it is written;
 * - `spawnForModel`: a command in the sandbox. The same, but in a chat whose folder is not trusted never one inside the project. The shell and tools that Omega
 *   itself runs there (OWN_SHELLS, OWN_TOOLS) come from outside the project; a tool may be one of a trusted project when there is no other.
 *
 * The last three have the environment they would have without Omega. On Linux and macOS they find their program as they would without Omega, except in
 * the sandbox the shell, git and the search (HELPERS_THERE): those are found as helpers are, and a line in the shell keeps the person's PATH.
 *
 * `packages/cli/src/own-programs.ts` and `packages/core/src/own-programs.ts` are the same text: neither package has to offer it to the other.
 */
import {
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
} from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
  SpawnOptionsWithoutStdio,
  SpawnSyncReturns,
  StdioOptions,
} from "node:child_process";

/** What this computer is, not what `process.platform` says: tests set that. */
export const ON_WINDOWS = path.sep === "\\";
/** Omega runs these through the sandbox as well, for its shell, search and code tools: there too they are its helpers. */
const OWN_SHELLS = /^(?:bash|sh|zsh)(?:\.exe)?$/iu;
const OWN_TOOLS = /^(?:git|node|python3|rg|grep|find)(?:\.exe)?$/iu;
/** The same on Linux and macOS. `node` and `python3` run code of the model there: that is for the person's active environment. */
const HELPERS_THERE = /^(?:bash|sh|zsh|git|rg|grep|find)$/u;
/** Helpers that start others from PATH: npm starts node, docker its helper for sign-ins, and Python takes the environment it finds itself in. */
const LOOK_THEMSELVES =
  /^(?:npm|npx|pnpm|yarn|python3?|docker|podman|gh|gcloud|az|brew|git|open|xdg-open)$/u;
/** What shows the person a page or a file on macOS and Linux. Omega names it, no setting does. On Windows it is named by its full path. */
const SHOWS = /^(?:open|xdg-open)$/u;
/** Omega's own git without hooks. With hooks it runs what the person set up for this project, and hooks look for the project's tools. */
const WITHOUT_HOOKS = "core.hooksPath=/dev/null";
/** While this variable is there, whatever it holds, Windows and cmd look for a bare name on PATH only. */
const PATH_ONLY = "NoDefaultCurrentDirectoryInExePath";
/** What Omega writes there as its first act (programs-from-path.ts in the cli). Any other value is the person's own and stays in every environment. */
const BY_OMEGA = "omega";

/** A variable as a program started with `env` sees it. Of two spellings (`PATH` and `Path`) Node hands on the first in sorted order. */
const valueOf = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const [key] = Object.keys(env)
    .filter((one) => one.toUpperCase() === name.toUpperCase())
    .sort();
  return key === undefined ? undefined : env[key];
};

/** Whether a program started with `env` is looked for on PATH only. */
export const looksOnPathOnly = (env: NodeJS.ProcessEnv): boolean =>
  valueOf(env, PATH_ONLY) !== undefined;

/** `env` for a program of the person or the model: without what Omega set for itself. */
export function personsEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (valueOf(env, PATH_ONLY) !== BY_OMEGA) return env;
  const kept = { ...env };
  for (const name of Object.keys(kept))
    if (name.toUpperCase() === PATH_ONLY.toUpperCase()) delete kept[name];
  return kept;
}

const entriesOf = (value: string | undefined): string[] =>
  [...(value ?? "").matchAll(/(?:^|;)((?:"[^"]*"?|'[^']*'?)?[^;]*)/gu)]
    .map(([, entry]) => entry!.replace(/^["']/u, "").replace(/["']$/u, ""))
    .filter((entry) => entry !== "");

/** The folders of a Windows PATH that are written in full, read as Windows reads them: an entry may stand in quotes. */
export const pathFolders = (value: string | undefined): string[] =>
  entriesOf(value).filter((entry) => /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(entry));

/** What the search for a program needs to know, for tests on any system. */
export interface ProgramHost {
  readonly path: string | undefined;
  /** The folder of the process and the one the program starts in. */
  readonly folders: readonly string[];
  /** Whether a folder of PATH inside their project counts. */
  readonly projectCounts?: boolean;
  readonly home: string;
  /** Folders of Windows and of installed programs. They belong to no project, even when Omega is started in one. */
  readonly system?: readonly string[];
  readonly isProgram: (file: string) => boolean;
  readonly exists: (file: string) => boolean;
  /** The folder a path leads to, without links and short names. */
  readonly real: (folder: string) => string;
}

export interface FoundProgram {
  /** Its full path, when there is one that is started. */
  readonly file?: string;
  /** The PATH for helpers, where that is not the person's (Linux and macOS), and whether the first one on theirs is another one. */
  readonly path?: string;
  readonly instead?: boolean;
  /** Where one was found that is not started, and whether PATH names that folder; on Linux and macOS: whether it is started once the folder is trusted. */
  readonly inProject?: string;
  readonly onPath?: true;
  /** Linux and macOS: PATH names its folder without the full path, so it is another one in every project. */
  readonly relative?: true;
}

const win = path.win32;
const contains = (folder: string, other: string): boolean => {
  const way = win.relative(folder.toLowerCase(), other.toLowerCase());
  return way === "" || (way !== ".." && !way.startsWith("..\\") && !win.isAbsolute(way));
};

/** The project around `folder`: up to the folder that holds `.git`, else the folder itself. A drive, or a folder around the person's home, is none. */
function projectOf(
  folder: string,
  host: Pick<ProgramHost, "exists" | "real" | "home">,
): string | undefined {
  let project = folder;
  for (let at = folder; ; at = win.dirname(at)) {
    if (host.exists(win.join(at, ".git"))) {
      project = at;
      break;
    }
    if (win.dirname(at) === at) break;
  }
  const real = host.real(project);
  return win.dirname(real) === real || contains(real, host.real(host.home)) ? undefined : real;
}

/** Whether `folder` lies in the project around one of the host's folders. */
function insideProject(
  host: Pick<ProgramHost, "folders" | "exists" | "real" | "home" | "system">,
): (folder: string) => boolean {
  const projects = [...new Set(host.folders)].flatMap((folder) => projectOf(folder, host) ?? []);
  return (folder) => {
    const at = host.real(folder);
    return (
      projects.some((project) => contains(project, at)) &&
      !(host.system ?? []).some((one) => contains(host.real(one), at))
    );
  };
}

/** Looks for the bare name `command` as Windows does, but only in the folders PATH names in full, and in the project only where that counts. */
export function findProgram(command: string, host: ProgramHost): FoundProgram {
  const names = [
    ...(win.extname(command) === "" ? [] : [command]),
    `${command}.com`,
    `${command}.exe`,
  ];
  const inside = host.projectCounts === true ? () => false : insideProject(host);
  let inProject: FoundProgram | undefined;
  for (const folder of pathFolders(host.path)) {
    const file = names.map((name) => win.join(folder, name)).find(host.isProgram);
    if (file === undefined) continue;
    if (!inside(folder)) return { file };
    inProject ??= { inProject: file, onPath: true };
  }
  for (const folder of host.folders) {
    const file = [...names, `${command}.cmd`, `${command}.bat`]
      .map((name) => win.join(folder, name))
      .find(host.isProgram);
    if (file !== undefined) inProject ??= { inProject: file };
  }
  return inProject ?? {};
}

/** A program of the Microsoft Store is a link that only starting it follows. */
function isProgram(file: string): boolean {
  try {
    return lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === false;
  } catch {
    return false;
  }
}

/** Something has this name, a link too. Nobody looks where it leads: that can be another computer. */
function isThere(file: string): boolean {
  try {
    return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

const reals = new Map<string, string>();
function real(folder: string): string {
  let known = reals.get(folder);
  if (known === undefined) {
    try {
      known = realpathSync.native(folder);
    } catch {
      known = win.resolve(folder);
    }
    reals.set(folder, known);
  }
  return known;
}

const thisComputer = () => ({
  home: homedir(),
  system: ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"].flatMap(
    (name) => valueOf(process.env, name) || [],
  ),
  isProgram,
  exists: isThere,
  real,
});

interface Given {
  readonly cwd?: unknown;
  readonly env?: NodeJS.ProcessEnv;
  readonly shell?: unknown;
  readonly argv0?: string;
}
const isOptions = (one: unknown): one is Given =>
  one !== null && typeof one === "object" && !Array.isArray(one);

interface Trust {
  ask?: (folder: string) => boolean;
  /** Whether this is a chat: it asks the person about the folder before the model works in it. */
  chat?: boolean;
  /** Whether git, started in a folder with these words behind its options, stays on this computer. */
  gitIs?: AskGitIs;
}
/** What the cli knows of trust, for both copies of this file. */
const trust = ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.programs.trust")] ??=
  {}) as Trust;
/** Tells how to find out whether the person trusts a folder (chat/directory-trust.ts in the cli). Nothing is trusted before. */
export function askTrustOfFolder(ask: (folder: string) => boolean, chat = false): void {
  trust.ask = ask;
  trust.chat = chat;
}
export const knowsTrust = (): boolean => trust.ask !== undefined;
type AskGitIs = (folder: string, words?: readonly string[]) => "open" | "looking" | "closed";
/** Tells how to find out whether git would ask another computer (own-git.ts in core). */
export function askWhereGitLeads(ask: AskGitIs): void {
  trust.gitIs = ask;
}
/** What git of Omega may do in the folder of this chat. `closed`: nothing until the person trusts it. `looking`: that is not known yet. */
export const gitInFolder = (...asked: Parameters<AskGitIs>): ReturnType<AskGitIs> =>
  // Before core is loaded nobody knows where git would go.
  ON_WINDOWS && trust.chat === true && !trusted(asked[0])
    ? (trust.gitIs?.(...asked) ?? "looking")
    : "open";
/** Whether git could go to another computer, as far as anybody knows: before core is loaded nobody does. For questions that come before the chat. */
export const canLeadGitAway = (...asked: Parameters<AskGitIs>): boolean =>
  ON_WINDOWS && trust.gitIs?.(...asked) !== "open";

/** Whether `other` is `folder` or lies in it. Linux tells upper from lower case, and there a name may be another folder's in capitals. */
const isAround = (folder: string, other: string): boolean =>
  ON_WINDOWS ? contains(folder, other) : !/^\.\.(?:\/|$)/u.test(path.relative(folder, other));

/** Whether the person trusts the folder a program starts in: that folder, one above it in the same project, or the folder of this process around it. */
function trusted(start: string): boolean {
  const { ask } = trust;
  if (ask === undefined) return false;
  const here = process.cwd();
  if (ask(start) || (isAround(here, start) && ask(here))) return true;
  const above: string[] = [];
  for (let at = start; !isThere(path.join(at, ".git")); at = path.dirname(at)) {
    if (path.dirname(at) === at) return false;
    above.push(path.dirname(at));
  }
  return above.some((at) => ask(at));
}

/** Whether the person trusts the folder of this process now. */
export const isFolderTrusted = (): boolean => trusted(process.cwd());

/** `value` without relative folders and those that are `inside`; undefined when nothing has to go. */
function pathWithout(
  value: string | undefined,
  inside: (folder: string) => boolean,
): string | undefined {
  const kept = pathFolders(value).filter((folder) => !inside(folder));
  return kept.length === entriesOf(value).length
    ? undefined
    : kept.map((folder) => (folder.includes(";") ? `"${folder}"` : folder)).join(";");
}

/**
 * PATH for a program of the person that starts in this folder and looks for others itself: without relative folders and, until the person trusts this folder,
 * without those inside the project. `undefined`: it can stay as it is.
 */
export function personsPath(): string | undefined {
  const here = process.cwd();
  return pathWithout(
    valueOf(process.env, "PATH"),
    trusted(here) ? () => false : insideProject({ ...thisComputer(), folders: [here] }),
  );
}

/**
 * PATH for a script of Omega's own that starts in `cwd` and looks for its helpers itself: nothing of the project, on Linux and macOS as for every helper
 * (pathForHelpers). `undefined`: as it is.
 */
export function pathOutsideProject(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  if (ON_WINDOWS)
    return pathWithout(
      valueOf(env, "PATH") ?? valueOf(process.env, "PATH"),
      insideProject({ ...thisComputer(), folders: [process.cwd(), cwd] }),
    );
  const folders = startsIn(cwd);
  if (env.PATH === undefined || folders === undefined) return undefined;
  const kept = pathForHelpers(folders, env.PATH);
  return kept === env.PATH ? undefined : kept;
}

type Whose = "omega" | "person" | "model" | "project";
/** Where the one helper is that Omega does not start: whether it is after a yes to the folder, or PATH names that folder without its full path. */
interface OnlyInProject {
  readonly place: string;
  readonly because?: "not trusted" | "relative";
}
/** Helpers of Omega that are only in the project. Both copies of this file write into one list, for the one line about them (chat). */
export const onlyInProject = ((globalThis as Record<symbol, unknown>)[
  Symbol.for("omega.programs.only-in-project")
] ??= new Map<string, OnlyInProject>()) as Map<string, OnlyInProject>;

/** On a Mac without Apple's tools these files are there and only open a window that offers the tools. */
const OF_APPLE = /^\/usr\/bin\/(?:git|python3)$/u;
const APPLES_TOOLS = [
  "/Library/Developer/CommandLineTools",
  "/var/db/xcode_select_link",
  "/Applications/Xcode.app",
];
const isStandIn = (file: string): boolean =>
  process.platform === "darwin" && OF_APPLE.test(file) && !APPLES_TOOLS.some(existsSync);

/** The first file named `command` in these folders of a PATH of Linux or macOS that can be started, but none of Apple's stand-ins. */
function firstIn(folders: readonly string[], command: string): string | undefined {
  for (const folder of folders) {
    const file = path.join(folder, command);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile() && !isStandIn(file)) return file;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/** The folder of this process and the one a program starts in; `undefined` when the first is gone. */
function startsIn(cwd: unknown): readonly [string, string] | undefined {
  try {
    const here = process.cwd();
    return [here, path.resolve(here, typeof cwd === "string" ? cwd : ".")];
  } catch {
    return undefined;
  }
}

/** Stands in PATH where no folder is left: an empty PATH names the folder a program starts in. */
const NO_FOLDER = "/no-such-program";
/** The programs of a project's packages. `npx` and `npm run` put this folder on PATH, not the person. */
const OF_PACKAGES = /\/node_modules\/\.bin\/*$/u;
const outside = new Map<string, string>();
/**
 * The PATH by which Omega finds its helpers on Linux and macOS: first the folders outside the project, and behind them those of a project the person trusts,
 * such as its own environment with the only git. So a git that came with the project never stands before the person's, and never runs before their yes.
 * A command outside a chat asks nobody about the folder: there every folder counts that the person's PATH names, but not OF_PACKAGES. A relative folder
 * never counts: it is another one in every project. It is `value` itself where PATH names neither a folder of the project nor a relative one.
 */
function pathForHelpers(folders: readonly [string, string], value: string): string {
  const key = JSON.stringify([value, folders]);
  let without = outside.get(key);
  if (without === undefined) outside.set(key, (without = pathOutside(folders, value)));
  if (without === value && value !== "") return value;
  const closed = folders.filter((folder) => !trusted(realOf(folder)));
  const more =
    closed.length === 0 || trust.chat === true
      ? pathOutside(closed, value).split(":")
      : value.split(":").filter((one) => path.isAbsolute(one) && !OF_PACKAGES.test(one));
  const all = [...new Set([...without.split(":"), ...more])].filter((one) => one !== "");
  return all.join(":") || NO_FOLDER;
}

/** A helper of Omega on Linux and macOS. `undefined`: it starts by its name, as the system finds it. That is so wherever PATH names no folder of the project. */
function lookOutside(command: string, given: Given | undefined): FoundProgram | undefined {
  const value = given?.env == null ? process.env.PATH : given.env.PATH;
  const folders = startsIn(given?.cwd);
  // Without PATH the system has folders of its own.
  if (value === undefined || folders === undefined) return undefined;
  const kept = pathForHelpers(folders, value);
  if (kept === value) return undefined;
  const all = value.split(":");
  const first = firstIn(
    all.map((folder) => path.resolve(folders[1], folder)),
    command,
  );
  if (first === undefined) return undefined;
  const file = firstIn(kept.split(":"), command);
  if (file !== undefined) return { file, path: kept, instead: file !== first };
  const named = firstIn(all.filter(path.isAbsolute), command);
  const because =
    named === undefined ? "relative" : trust.chat === true ? ("not trusted" as const) : undefined;
  onlyInProject.set(command, { place: named ?? first, ...(because && { because }) });
  return {
    inProject: named ?? first,
    ...(because === "not trusted" && { onPath: true }),
    ...(because === "relative" && { relative: true }),
  };
}

const found = new Map<string, string>();
/** The bare name `command` on this computer; `undefined` where it is none, or not Omega that looks it up. */
function look(command: unknown, given: Given | undefined, whose: Whose): FoundProgram | undefined {
  if (typeof command !== "string") return undefined;
  if (command === "" || (ON_WINDOWS ? /[\\/:]/u : /\//u).test(command)) return undefined;
  if (given?.shell !== undefined && given.shell !== false) return undefined;
  if (!ON_WINDOWS) return whose === "omega" ? lookOutside(command, given) : undefined;
  const here = process.cwd();
  const folders = [here, ...(typeof given?.cwd === "string" ? [win.resolve(here, given.cwd)] : [])];
  // A given environment without PATH is searched with this process's one, as Node does it.
  const onPath =
    (given?.env == null ? undefined : valueOf(given.env, "PATH")) ?? valueOf(process.env, "PATH");
  const projectCounts = whose === "project" || (whose !== "omega" && trusted(folders.at(-1)!));
  const key = JSON.stringify([command, onPath, folders, projectCounts]);
  const known = found.get(key);
  if (known !== undefined && isProgram(known)) return { file: known };
  const host = { ...thisComputer(), path: onPath, folders, projectCounts };
  const program = findProgram(command, host);
  if (program.file !== undefined) found.set(key, program.file);
  else if (whose !== "omega" && program.inProject === undefined) {
    // The environment of a server may leave the project's folders out (personsPath): the person still hears where the program is.
    const { inProject, onPath: named } = findProgram(command, {
      ...host,
      path: valueOf(process.env, "PATH"),
    });
    if (inProject !== undefined) return { inProject, ...(named && { onPath: named }) };
  }
  return program;
}

/**
 * The full path of a helper program for a start in `cwd` with `env`; undefined when PATH has none outside the project, and on Linux and macOS also
 * where PATH names no folder of the project, so that the name alone finds the right one.
 */
export const programFile = (
  command: string,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): string | undefined =>
  look(command, { ...(env && { env }), ...(cwd !== undefined && { cwd }) }, "omega")?.file;

/**
 * How a program in the sandbox is named to a wrapper, which looks for a bare name on the person's PATH: the shell, git and the search of Omega by the
 * full path of the one outside, where the first one on PATH is the project's. Every other name stays as it is.
 */
export function nameInSandbox(command: string, env: NodeJS.ProcessEnv, cwd: string): string {
  if (ON_WINDOWS || !HELPERS_THERE.test(command)) return command;
  const { file, instead, inProject } = look(command, { env, cwd }, "omega") ?? {};
  if (instead === true) return file!;
  // git and the search are the project's then, held as every command; without the shell there is no line to hold.
  return inProject !== undefined && OWN_SHELLS.test(command) ? nowhere(command) : command;
}

/** Whether the helper program `command` is in the open project and nowhere else on PATH: then it counts as not installed. For who looks at PATH himself. */
export const isOnlyInProject = (command: string): boolean => {
  const program = look(command, undefined, "omega");
  return program?.file === undefined && program?.inProject !== undefined;
};

/**
 * Whether Omega leaves git alone here: nobody has trusted the folder of the chat yet, and git would sign the person in on another
 * computer. Who calls it goes on as in a folder without git.
 */
function isGitClosed(command: unknown, rest: readonly unknown[]): boolean {
  if (!ON_WINDOWS || trust.chat !== true) return false;
  if (typeof command !== "string" || !/^git(?:\.exe)?$/iu.test(command)) return false;
  return gitWith(rest.find(Array.isArray) ?? [], rest.find(isOptions)?.cwd) !== "open";
}
/** What git may do that Omega starts in `cwd` with `args`: see {@link gitInFolder}. */
export function gitWith(args: readonly unknown[], cwd?: unknown): ReturnType<AskGitIs> {
  if (!ON_WINDOWS || trust.chat !== true) return "open";
  let at = typeof cwd === "string" ? win.resolve(cwd) : process.cwd();
  let n = 0;
  for (; n < args.length && String(args[n]).startsWith("-"); n += 1) {
    if (args[n] === "-C") at = win.resolve(at, String(args[n + 1]));
    if (args[n] === "-C" || args[n] === "-c") n += 1;
  }
  return gitInFolder(at, args.slice(n).map(String));
}

/** No such file: starting it fails as a name that is nowhere on PATH does. */
const nowhere = (command: string): string =>
  ON_WINDOWS
    ? win.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "no-such-program",
        `${command}.exe`,
      )
    : path.join(NO_FOLDER, command);

interface OwnProgram {
  readonly file: string;
  /** The PATH it gets, when not the one it would have. */
  readonly path?: string;
  readonly tell: (error: unknown) => void;
}
/** What to start for `command`, and how its errors read: with the name it was started by. */
function ownProgram(
  command: string,
  rest: readonly unknown[],
  whose: Whose = "omega",
  isClosed = false,
): OwnProgram | undefined {
  const program: FoundProgram | undefined = isClosed
    ? {}
    : look(command, rest.find(isOptions), whose);
  if (program === undefined) return undefined;
  const looks =
    LOOK_THEMSELVES.test(command) &&
    (command !== "git" || (rest.find(Array.isArray) ?? []).includes(WITHOUT_HOOKS));
  const { inProject, onPath, relative }: FoundProgram = program;
  const isHelperThere = whose === "omega" && !ON_WINDOWS;
  const instead =
    whose === "person" || whose === "model"
      ? `, where Omega does not look for it. Write its full path to use it${onPath || whose === "model" ? ", or trust this folder" : ""}.`
      : isHelperThere && relative
        ? `, in a folder that PATH names without its full path, and Omega does not start its own helper programs from there. Install ${command} on this computer, then try again.`
        : isHelperThere && onPath
          ? `, and Omega starts it from there only when you trust this folder. Install ${command} on this computer, or trust this folder.`
          : `, and Omega starts its own helper programs only from outside it. Install ${command} on this computer, then try again.`;
  const file = program.file ?? nowhere(command);
  return {
    file,
    ...(looks && program.path !== undefined && { path: program.path }),
    tell: (error) => {
      if (!(error instanceof Error)) return;
      const told = error as NodeJS.ErrnoException & { cmd?: string };
      told.message = isClosed
        ? "git was not started: this folder is not trusted, and from here git can go to another computer"
        : inProject === undefined
          ? told.message.replaceAll(file, command)
          : `${command} was found only inside this project (${inProject})${instead}`;
      if (told.path === file) told.path = command;
      if (told.syscall !== undefined) told.syscall = told.syscall.replaceAll(file, command);
      if (told.cmd !== undefined) told.cmd = told.cmd.replaceAll(file, command);
    },
  };
}

/** Node's arguments after the program, with `change` made to the options. */
function withOptions(rest: readonly unknown[], change: (given: Given) => Given): never[] {
  const args = rest.filter(Array.isArray);
  const others = rest.filter((one) => !Array.isArray(one) && !isOptions(one) && one != null);
  return [...args, change(rest.find(isOptions) ?? {}), ...others] as never[];
}

/** The options of a program with the PATH it gets. */
const withPath = (given: Given, { path: value }: OwnProgram): Given =>
  value === undefined ? given : { ...given, env: { ...(given.env ?? process.env), PATH: value } };

function start(
  command: string,
  rest: never[],
  whose?: Whose,
  isClosed?: boolean,
): ReturnType<typeof nodeSpawn> {
  const program = ownProgram(command, rest, whose, isClosed);
  if (program === undefined) return nodeSpawn(command, ...rest);
  // The program still reads the name it was started by.
  const child = nodeSpawn(
    program.file,
    ...withOptions(rest, (given) => ({ argv0: command, ...withPath(given, program) })),
  );
  child.prependListener("error", program.tell);
  return child;
}
function startSync(
  command: string,
  rest: never[],
  whose?: Whose,
  isClosed?: boolean,
): ReturnType<typeof nodeSpawnSync> {
  const program = ownProgram(command, rest, whose, isClosed);
  if (program === undefined) return nodeSpawnSync(command, ...rest);
  const result = nodeSpawnSync(
    program.file,
    ...withOptions(rest, (given) => ({ argv0: command, ...withPath(given, program) })),
  );
  program.tell(result.error);
  return result;
}

export const spawn = ((command: string, ...rest: never[]) =>
  start(command, rest, "omega", isGitClosed(command, rest))) as typeof nodeSpawn;

export const spawnSync = ((command: string, ...rest: never[]) =>
  startSync(command, rest, "omega", isGitClosed(command, rest))) as typeof nodeSpawnSync;

export const execFileSync = ((command: string, ...rest: never[]) => {
  const program = ownProgram(command, rest, "omega", isGitClosed(command, rest));
  if (program === undefined) return nodeExecFileSync(command, ...rest);
  try {
    return nodeExecFileSync(
      program.file,
      ...withOptions(rest, (given) => withPath(given, program)),
    );
  } catch (error) {
    program.tell(error);
    throw error;
  }
}) as typeof nodeExecFileSync;

export const execFile = ((command: string, ...rest: never[]) => {
  const program = ownProgram(command, rest, "omega", isGitClosed(command, rest));
  if (program === undefined) return nodeExecFile(command, ...rest);
  const told = rest.map((one: unknown) =>
    typeof one !== "function"
      ? one
      : (error: unknown, ...more: unknown[]) => {
          program.tell(error);
          (one as (...given: unknown[]) => void)(error, ...more);
        },
  ) as never[];
  return nodeExecFile(program.file, ...withOptions(told, (given) => withPath(given, program)));
}) as typeof nodeExecFile;
Object.defineProperty(execFile, promisify.custom, {
  value: async (command: string, ...rest: never[]) => {
    const program = ownProgram(command, rest, "omega", isGitClosed(command, rest));
    const run = promisify(nodeExecFile) as (...given: unknown[]) => Promise<unknown>;
    if (program === undefined) return await run(command, ...rest);
    try {
      return await run(program.file, ...withOptions(rest, (given) => withPath(given, program)));
    } catch (error) {
      program.tell(error);
      throw error;
    }
  },
});

const withPersonsEnvironment = (rest: never[]): never[] =>
  ON_WINDOWS
    ? withOptions(rest, (given) => ({
        ...given,
        env: personsEnvironment(given.env ?? process.env),
      }))
    : rest;

const namedBy = (command: string): Whose =>
  !ON_WINDOWS && SHOWS.test(command) ? "omega" : "person";

/** `spawn` for a program the person's settings name. */
export const spawnForPerson = ((command: string, ...rest: never[]) =>
  start(command, withPersonsEnvironment(rest), namedBy(command))) as typeof nodeSpawn;

/** `spawnSync` for a program the person's settings name. */
export const spawnSyncForPerson = ((command: string, ...rest: never[]) =>
  startSync(command, withPersonsEnvironment(rest), namedBy(command))) as typeof nodeSpawnSync;

/** `spawn` for a command of the project or of the command line. A program that is only in the project is started while the variable of Omega is not there. */
export const spawnForProject = ((command: string, ...rest: never[]) => {
  const given = withPersonsEnvironment(rest);
  if (!ON_WINDOWS) return nodeSpawn(command, ...given);
  if (look(command, given.find(isOptions), "project")?.file !== undefined)
    return start(command, given, "project");
  const ours = process.env[PATH_ONLY] === BY_OMEGA;
  if (ours) delete process.env[PATH_ONLY];
  try {
    return nodeSpawn(command, ...given);
  } finally {
    if (ours) process.env[PATH_ONLY] = BY_OMEGA;
  }
}) as typeof nodeSpawn;

/** `spawn` for a command in the sandbox. */
export const spawnForModel = ((command: string, ...rest: never[]) => {
  const given = withPersonsEnvironment(rest);
  const options = (given as readonly unknown[]).find(isOptions);
  if (!ON_WINDOWS) {
    const isHelper =
      OWN_SHELLS.test(command) ||
      (HELPERS_THERE.test(command) && look(command, options, "omega")?.instead === true);
    return isHelper ? start(command, given) : nodeSpawn(command, ...given);
  }
  if (
    OWN_SHELLS.test(command) ||
    (OWN_TOOLS.test(command) && look(command, options, "omega")?.file !== undefined)
  )
    return start(command, given);
  const at = typeof options?.cwd === "string" ? win.resolve(options.cwd) : process.cwd();
  return trust.chat === true && !trusted(at)
    ? start(command, given, "model")
    : spawnForProject(command, ...given);
}) as typeof nodeSpawn;

/** Folders of the system: no project, although one of them can be a repository. */
const OF_THE_SYSTEM = [
  "/usr",
  "/usr/local",
  "/opt",
  "/opt/homebrew",
  "/opt/local",
  ["/home", "linuxbrew", ".linuxbrew"].join("/"),
  "/nix",
];

/**
 * PATH without the folders of a project, for a program that may not come from there: a helper that Omega starts by itself, and a hook of the
 * company's settings in a folder that nobody trusted.
 *
 * A folder of PATH is left out when it lies in the project. That is asked of the disk (device and file number) and not of the name: on Windows one
 * folder has several spellings. The project is the whole repository of the open folder, as the question about the folder says it. `npm run` puts the
 * programs of every package above the folder on PATH, so those are left out as well.
 *
 * Not where the project is the home folder, a folder above it or a whole disk: there the person's own programs lie in it too, and without them
 * nothing would start. For the same reason the folders where a system keeps its programs are no project, although Homebrew's is a repository.
 */
export function pathOutside(
  folders: readonly string[],
  value: string,
  home: string = homedir(),
): string {
  const noProject = new Set([...upFrom(home), ...OF_THE_SYSTEM].map(idOf));
  const projects = folders
    .flatMap((folder) => upFrom(folder).filter((place, index) => index === 0 || hasGit(place)))
    .filter((place) => !noProject.has(idOf(place)) && path.dirname(place) !== place);
  const inProject = new Set(projects.map(idOf));
  const packages = new Set(
    folders
      .flatMap((folder) => upFrom(folder))
      .map((place) => idOf(path.join(place, "node_modules", ".bin"))),
  );
  const isOutside = (entry: string): boolean =>
    path.isAbsolute(entry) &&
    ![...upFrom(entry), ...upFrom(realOf(entry))].some((place) => inProject.has(idOf(place))) &&
    !(projects.length > 0 && packages.has(idOf(entry)));
  return value.split(path.delimiter).filter(isOutside).join(path.delimiter);
}

/** `place` and every folder above it. */
function upFrom(place: string): readonly string[] {
  const found = [path.resolve(place)];
  for (let above = path.dirname(found[0]!); above !== found.at(-1); above = path.dirname(above))
    found.push(above);
  return found;
}

function realOf(place: string): string {
  try {
    return realpathSync(place);
  } catch {
    return place;
  }
}

/** Whether something in `folder` has the name `.git`: a folder, a file, or a link, which is not followed. */
function hasGit(folder: string): boolean {
  try {
    return lstatSync(path.join(folder, ".git"), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** One folder has one of these, whatever way leads there. What is not there, or has no number, goes by its name. */
function idOf(place: string): string {
  try {
    const { dev, ino } = statSync(place, { bigint: true });
    if (ino !== 0n) return `${dev}:${ino}`;
  } catch {
    // It is not there, or nobody can look.
  }
  return process.platform === "win32" ? place.toLowerCase() : place;
}
