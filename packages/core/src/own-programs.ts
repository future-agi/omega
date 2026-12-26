/**
 * How Omega starts programs. On Windows a bare name, such as `git`, is started by its full path from the person's PATH. Every module of Omega takes
 * `spawn`, `spawnSync`, `execFile` and `execFileSync` from here, not from Node (own-programs.test.ts holds the list):
 *
 * - `spawn`, `spawnSync`, `execFile`, `execFileSync`: Omega's helper programs. Never one inside the project; and in a chat whose folder is not trusted
 *   no git where it would go to another computer (own-git.ts in core);
 * - `spawnForPerson`, `spawnSyncForPerson`: a program the settings of the person name, or one the person goes on to use, such as an editor or a browser. It may
 *   lie in a folder of PATH inside the project, such as an active Python environment, once the person trusts the project;
 * - `spawnForProject`: a command of the project or of the command line. PATH first; one that is only in the project starts as it is written;
 * - `spawnForModel`: a command in the sandbox. The same, but in a chat whose folder is not trusted never one inside the project. The shell and tools that Omega
 *   itself runs there (OWN_SHELLS, OWN_TOOLS) come from outside the project; a tool may be one of a trusted project when there is no other.
 *
 * The last three have the environment they would have without Omega.
 *
 * `packages/cli/src/own-programs.ts` and `packages/core/src/own-programs.ts` are the same text: neither package has to offer it to the other.
 */
import {
  execFile as nodeExecFile,
  execFileSync as nodeExecFileSync,
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
} from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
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
  /** Where one was found that is not started, and whether PATH names that folder. */
  readonly inProject?: string;
  readonly onPath?: true;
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

/** Whether the person trusts the folder a program starts in: that folder, one above it in the same project, or the folder of this process around it. */
function trusted(start: string): boolean {
  const { ask } = trust;
  if (ask === undefined) return false;
  const here = process.cwd();
  if (ask(start) || (contains(here, start) && ask(here))) return true;
  const above: string[] = [];
  for (let at = start; !isThere(win.join(at, ".git")); at = win.dirname(at)) {
    if (win.dirname(at) === at) return false;
    above.push(win.dirname(at));
  }
  return above.some((at) => ask(at));
}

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

/** PATH for a script of Omega's own that starts in `cwd` and looks for its helpers itself: nothing of the project, trusted or not. `undefined`: as it is. */
export const pathOutsideProject = (env: NodeJS.ProcessEnv, cwd: string): string | undefined =>
  pathWithout(
    valueOf(env, "PATH") ?? valueOf(process.env, "PATH"),
    insideProject({ ...thisComputer(), folders: [process.cwd(), cwd] }),
  );

type Whose = "omega" | "person" | "model" | "project";
const found = new Map<string, string>();
/** The bare name `command` on this computer; `undefined` where it is none, or not Omega that looks it up. */
function look(command: unknown, given: Given | undefined, whose: Whose): FoundProgram | undefined {
  if (!ON_WINDOWS || typeof command !== "string") return undefined;
  if (command === "" || /[\\/:]/u.test(command)) return undefined;
  if (given?.shell !== undefined && given.shell !== false) return undefined;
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

/** The full path of a helper program on Windows, for a start in `cwd` with `env`; undefined elsewhere, or when PATH has none outside the project. */
export const programFile = (
  command: string,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): string | undefined =>
  look(command, { ...(env && { env }), ...(cwd !== undefined && { cwd }) }, "omega")?.file;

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

/** What to start for `command`, and how its errors read: with the name it was started by. */
function ownProgram(
  command: string,
  rest: readonly unknown[],
  whose: Whose = "omega",
  isClosed = false,
): { readonly file: string; readonly tell: (error: unknown) => void } | undefined {
  const program = isClosed ? {} : look(command, rest.find(isOptions), whose);
  if (program === undefined) return undefined;
  const { inProject, onPath }: FoundProgram = program;
  const instead =
    whose === "person" || whose === "model"
      ? `, where Omega does not look for it. Write its full path to use it${onPath || whose === "model" ? ", or trust this folder" : ""}.`
      : `, and Omega starts its own helper programs only from outside it. Install ${command} on this computer, then try again.`;
  // No such file: starting it fails as a name that is nowhere on PATH does.
  const file =
    (program as FoundProgram).file ??
    win.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "no-such-program",
      `${command}.exe`,
    );
  return {
    file,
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
    ...withOptions(rest, (given) => ({ argv0: command, ...given })),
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
    ...withOptions(rest, (given) => ({ argv0: command, ...given })),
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
    return nodeExecFileSync(program.file, ...rest);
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
  return nodeExecFile(program.file, ...told);
}) as typeof nodeExecFile;
Object.defineProperty(execFile, promisify.custom, {
  value: async (command: string, ...rest: never[]) => {
    const program = ownProgram(command, rest, "omega", isGitClosed(command, rest));
    const run = promisify(nodeExecFile) as (...given: unknown[]) => Promise<unknown>;
    if (program === undefined) return await run(command, ...rest);
    try {
      return await run(program.file, ...rest);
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

/** `spawn` for a program the person's settings name. */
export const spawnForPerson = ((command: string, ...rest: never[]) =>
  start(command, withPersonsEnvironment(rest), "person")) as typeof nodeSpawn;

/** `spawnSync` for a program the person's settings name. */
export const spawnSyncForPerson = ((command: string, ...rest: never[]) =>
  startSync(command, withPersonsEnvironment(rest), "person")) as typeof nodeSpawnSync;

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
  if (!ON_WINDOWS) return nodeSpawn(command, ...given);
  const options = (given as readonly unknown[]).find(isOptions);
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
