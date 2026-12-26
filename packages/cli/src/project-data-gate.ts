/**
 * Whether an automatic upgrade may change a file in a project folder. A project can be a repository someone just cloned, so its `.omega/` files are
 * changed only in a folder the person trusted, and a memory file that git tracks is not encrypted: the key stays on this machine, and nobody else who
 * pulls the file could read it. Files of the Omega home directory are the user's own and are not held.
 *
 * No `@omega/core` import: the chat fast start reads this before it loads anything else.
 */
import { canLeadGitAway, execFileSync } from "./own-programs.js"; import { hasGit } from "./chat/repository-on-disk.js";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { directoryTrustAllowsRelaxations } from "./chat/directory-trust.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./chat/git-programs.js";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";
import { workedInBefore } from "./earlier-work.js";
import {
  earlierReleaseEnd,
  noteFirstStart,
  unchangedSinceEarlierRelease,
  workedInItsProjectBefore,
} from "./first-start.js";
import { ownField } from "./own-fields.js";
import {
  isOwnMemoryKey,
  isOwnMemoryPlace,
  memoryKeyFile,
  noteOwnMemoryKey,
  noteOwnMemoryPlace,
  ownMemoryKeysCanBeNoted,
} from "./own-memory-keys.js";
import { listsAnySpelling, opensInOtherCapitals } from "./tracked-spellings.js";

/** `git-cannot-tell`: a repository git could not be asked about, taken as one that tracks the file. */
type GitHold = "tracked-by-git" | "git-cannot-tell";
/**
 * Why a project file is left as it is. `came-with-project`: in a folder that is not trusted, an encrypted memory whose key this user's Omega did not
 * make, or any memory behind an `.omega` that is a link ({@link omegaLinkHoldsMemory}).
 */
export type ProjectDataHold = "folder-not-trusted" | GitHold | "came-with-project";

/** What a command does with a memory file it leaves as it is. */
export type HeldMemoryUse = "not-used" | "read-only" | "read-only-from-next-start";
/** What is done with a memory that came with the project: used when the person named it or runs a command about it, else not. */
export type ForeignMemoryUse = "not-used" | "used-as-asked";

const GIT_CHECK_TIMEOUT_MS = 5_000;

function realPathOr(target: string, realPath: typeof realpathSync.native = realpathSync): string {
  try {
    return realPath(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(file: string, directory: string): boolean {
  const relative = path.relative(directory, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isInOmegaHome(file: string, env: NodeJS.ProcessEnv): boolean {
  const real = path.join(realPathOr(path.dirname(file)), path.basename(file));
  return (
    [connectHomeDir(env), connectBaseHomeDir(env)].some(
      (home) => isInside(file, path.resolve(home)) || isInside(real, realPathOr(home)),
    ) && !omegaLinkHoldsMemory(file, env)
  );
}

/** The folder whose `.omega/` holds `filePath`; undefined for the Omega home and for a file outside any `.omega/`. */
function projectFolderOf(filePath: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = path.resolve(filePath);
  return isInOmegaHome(file, env) ? undefined : holderOfOmegaDir(file);
}
function holderOfOmegaDir(file: string): string | undefined {
  for (let at = path.dirname(file); at !== path.dirname(at); at = path.dirname(at)) {
    if (path.basename(at) === ".omega") return path.dirname(at);
  }
  return undefined;
}

/** The `.omega` that holds `filePath`, when it is a link in a folder nobody has trusted; undefined for the Omega home, which can be a link itself. */
function omegaLinkBeforeTrust(filePath: string, env: NodeJS.ProcessEnv) {
  const project = holderOfOmegaDir(path.resolve(filePath));
  if (project === undefined) return undefined;
  const root = realPathOr(project);
  const link = path.join(root, ".omega");
  if (!isLink(link)) return undefined;
  // The Omega home itself can be a link, kept with a person's other settings in a repository of theirs. The person has
  // chosen that place, so nothing in it waits for a yes to this folder; and a folder that is trusted already has
  // nothing to wait for.
  if (
    isOmegaHomeAt(project, root, env) ||
    directoryTrustAllowsRelaxations({ workspaceRoot: project, env })
  )
    return undefined;
  const { place, links } = placeOfLink(link);
  const top = foldersOfRepository(root).at(-1);
  const staysIn = (folder: string | undefined): boolean =>
    folder !== undefined && place !== undefined && (place === folder || isInside(place, folder));
  const git = (at: string): GitHold | undefined =>
    top !== undefined && isInside(at, top) ? trackedByGit([at], env, true) : undefined;
  return { project, root, top, place, links, staysIn, git };
}
function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}
/**
 * Whether the `.omega` that holds `filePath` is a link out of the repository, git tracks it or a link on its way there, and nobody has trusted its
 * folder. What lies behind it is not the project's: another project of this person, or the Omega home. For chats a link (or a junction, which git never
 * makes) that git does not track is followed, and so is one that stays in the repository, which shows only what came with it.
 */
export function omegaLinkCameWithProject(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const link = omegaLinkBeforeTrust(filePath, env);
  if (link?.top === undefined || link.staysIn(link.top)) return false;
  return link.links.some((at) => link.git(at) !== undefined);
}
/** Whether such a link leads the memory at `filePath` to a place that is not known to be the person's to share. */
export function omegaLinkHoldsMemory(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const link = omegaLinkBeforeTrust(filePath, env);
  if (link === undefined || link.staysIn(link.root)) return false;
  const { project, top, place, links, git } = link;
  if (place === undefined) return true;
  // In one repository the link and what it leads to came together, when git has the link too.
  if (link.staysIn(top)) {
    if (links.every((at) => git(at) === "tracked-by-git")) return false;
  } else if (links.some((at) => git(at) !== undefined)) return true;
  return (
    !leadsToItsCheckout(project, place) && !memoryLinkIsOwn(project, place, madeAt(links), env)
  );
}
/** When the newest of `links` was made or changed (ms). */
function madeAt(links: readonly string[]): number {
  return Math.max(
    ...links.map((link) => {
      const { ctimeMs, birthtimeMs } = lstatSync(link);
      return process.platform === "win32" ? Math.max(ctimeMs, birthtimeMs) : ctimeMs; // a copied link keeps its change time there
    }),
  );
}
/** What {@link memoryLinkIsOwn} found: what was done before this release first ran does not change. */
const ownLinks = new Map<string, boolean>();
/**
 * Whether the links that lead a memory from `project` to `place` are this person's own: they were there when this release first ran, and the Omega home
 * says that the person worked in `project` before that. That git does not track a link says nothing: an unpacked archive can bring one. Written down
 * then for this project and this place, apart from what is asked for approvals.
 */
function memoryLinkIsOwn(
  project: string,
  place: string,
  linkedAt: number,
  env: NodeJS.ProcessEnv,
): boolean {
  const memoryAt = `memory ${place}`;
  if (isOwnMemoryPlace(memoryAt, env, project)) return true;
  noteFirstStart(env);
  const end = earlierReleaseEnd(env);
  if (end === undefined || !(linkedAt > 0 && linkedAt < end)) return false;
  const asked = [connectBaseHomeDir(env), end, realPathOr(project)].join("\0");
  const isOwn = ownLinks.get(asked) ?? workedInBefore(project, end, env);
  ownLinks.set(asked, isOwn);
  if (isOwn) noteOwnMemoryPlace(memoryAt, env, project);
  return isOwn;
}
/** Whether `project` is a git worktree and `place` the `.omega` of its checkout. Omega makes such links when it sets a worktree up (`link` in `.omega/worktree.json`). */
function leadsToItsCheckout(project: string, place: string): boolean {
  if (path.basename(place) !== ".omega") return false;
  try {
    const shared = gitFolderOfWorktree(realPathOr(project));
    return shared !== undefined && shared === gitFolderOf(path.dirname(place));
  } catch {
    return false; // not there, or it cannot be read
  }
}
/** The git folder of the checkout at `top`: its own, or the one it shares as a worktree. */
function gitFolderOf(top: string): string | undefined {
  const own = path.join(top, ".git");
  return lstatSync(own).isDirectory() ? realpathSync.native(own) : gitFolderOfWorktree(top);
}
/**
 * The git folder that the worktree at `top` shares with its repository. Read in both directions, since a folder can bring any `.git` file: that file names
 * an entry in the repository's `worktrees/`, and the entry must name this file. Undefined when it does not; throws when a file is missing.
 */
function gitFolderOfWorktree(top: string): string | undefined {
  const own = path.join(top, ".git");
  const named = /^gitdir: (.+?)\r?\n?$/u.exec(shortFile(own))?.[1];
  if (named === undefined) return undefined;
  const entry = realpathSync.native(path.resolve(top, named));
  const back = path.resolve(entry, shortFile(path.join(entry, "gitdir")).trim());
  if (realpathSync.native(back) !== realpathSync.native(own)) return undefined;
  const shared = realpathSync.native(
    path.resolve(entry, shortFile(path.join(entry, "commondir")).trim()),
  );
  return path.dirname(entry) === path.join(shared, "worktrees") ? shared : undefined;
}
/** The text of a small file of git; empty for a link, a folder, a pipe or a large file. */
function shortFile(file: string): string {
  const info = lstatSync(file);
  return info.isFile() && info.size <= 64 * 1024 ? readFileSync(file, "utf8") : "";
}

/**
 * Where `link` (or `below` in it), in a folder without links above it, leads, and every link on the way there, each by its path without links. `place` is
 * told also when nothing is there yet, because a chat would make it; undefined when the links do not end.
 */
function placeOfLink(link: string, ...below: readonly string[]): LedPlace {
  const names = [path.basename(link), ...below];
  const links: string[] = [];
  let at = path.dirname(link);
  while (links.length <= MOST_LINKS) {
    const name = names.shift();
    if (name === undefined) return { place: realPathOr(at), links };
    if (name === "" || name === ".") continue;
    at = name === ".." ? path.dirname(at) : path.join(at, name);
    if (name === "..") continue;
    try {
      const target = readlinkSync(at);
      links.push(at);
      const { root } = path.parse(target);
      at = path.isAbsolute(target) ? root : path.dirname(at);
      names.unshift(...target.slice(root.length).split(path.sep));
    } catch {
      // No link: a folder, or nothing yet.
    }
  }
  return { place: undefined, links };
}
/** As many as Linux follows. */
const MOST_LINKS = 40;

/** `directory` and the folders above it up to the one that holds `.git`; empty outside a repository. */
function foldersOfRepository(directory: string): readonly string[] {
  const folders = [directory];
  while (!hasGit(folders.at(-1)!)) {
    const above = path.dirname(folders.at(-1)!);
    if (above === folders.at(-1)) return [];
    folders.push(above);
  }
  return folders;
}

/**
 * Whether git tracks one of `files`, which lie in one folder: undefined when it does not. The repository is the one whose `.git` is in a folder above
 * them, so one whose git folder is kept elsewhere (`--git-dir` with `--work-tree`) is not seen. `asLink`: only what git tracks as a symbolic link
 * counts, not a folder with tracked files that a person has replaced with a link (or, on Windows, a junction) of their own.
 */
function trackedByGit(
  files: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
  asLink = false,
): GitHold | undefined {
  const directory = realPathOr(path.dirname(path.resolve(files[0])));
  const top = foldersOfRepository(directory).at(-1);
  if (top === undefined) return undefined;
  // This can come before the question about the folder.
  if (canLeadGitAway(top, ["ls-files"]) && !isTrustedFolder(top, env)) return "git-cannot-tell";
  const names = files.map((file) => path.basename(file));
  // GIT_DIR and its like would point git at another repository.
  const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const listed = (cwd: string, ...which: readonly string[]): string => {
    const text = execFileSync(
      "git",
      [
        ...NO_GIT_PROGRAMS,
        "--no-optional-locks",
        "--literal-pathspecs",
        "ls-files",
        ...(asLink ? ["-s"] : []),
        ...which,
      ],
      {
        cwd,
        env: { ...gitEnv, ...NO_GIT_FETCH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_CHECK_TIMEOUT_MS,
        maxBuffer: Number.POSITIVE_INFINITY, // -z: every name in the repository
      },
    );
    return asLink ? namesOfLinks(text) : text;
  };
  try {
    if (listed(directory, "--", ...names) !== "") return "tracked-by-git";
    // Windows: a folder opened as `OMEGA~1` by its own name, as git lists it. Git is still asked under the path the person uses.
    const own = realPathOr(directory, realpathSync.native);
    const ownTop = foldersOfRepository(own).at(-1);
    const folder = ownTop === undefined ? directory : path.join(top, path.relative(ownTop, own));
    const inOther = names
      .map((name) => path.join(folder, name))
      .filter((file) => opensInOtherCapitals(file, top));
    if (inOther.length === 0) return undefined;
    const every = listed(top, "-z");
    return inOther.some((file) => listsAnySpelling(every, file, top))
      ? "tracked-by-git"
      : undefined;
  } catch {
    return "git-cannot-tell";
  }
}

/** Why `file` may have come with the project: git tracks it, or a repository around it could not be asked. Undefined when git does not track it. */
export function gitMayTrack(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): GitHold | undefined {
  return trackedByGit([file], env);
}

/** The names of the symbolic links in `git ls-files -s`: `120000 <object> <stage>`, a tab and the name in each row. */
function namesOfLinks(rows: string): string {
  return rows
    .split(/[\n\0]/u)
    .filter((row) => row.startsWith("120000 "))
    .map((row) => row.slice(row.indexOf("\t") + 1))
    .join("\0");
}

/** Why the project chat config at `filePath` may not be rewritten now, or undefined when it may. */
export function projectConfigHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  const folder = projectFolderOf(filePath, env);
  return folder === undefined || directoryTrustAllowsRelaxations({ workspaceRoot: folder, env })
    ? undefined
    : "folder-not-trusted";
}

/** Why the memory file at `filePath` may not be encrypted now, or undefined when it may. `OMEGA_MEMORY_FILE_ENCRYPTION=true` asks for a tracked one. */
export function memoryEncryptionHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectDataHold | undefined {
  if (omegaLinkHoldsMemory(filePath, env)) return "came-with-project";
  const held = projectConfigHold(filePath, env);
  if (held !== undefined) return held;
  if (
    Object.hasOwn(env, "OMEGA_MEMORY_FILE_ENCRYPTION") &&
    env.OMEGA_MEMORY_FILE_ENCRYPTION?.trim().toLowerCase() === "true"
  )
    return undefined;
  return trackedByGit([filePath], env);
}

/** What lies beside a memory file and is read with it, also in clear text. */
const BESIDE_MEMORY = [".dreams.json", ".dreams.json.undo", ".tombstones.json"];

/** The files beside a memory file that are in clear text although the store writes them encrypted: a key from the environment says nothing about them. */
function clearTextBeside(file: string): readonly string[] {
  const undo = `${file}.dreams.json.undo`;
  let undoFiles: readonly string[] = [];
  try {
    undoFiles = readdirSync(undo).map((name) => path.join(undo, name));
  } catch {
    // No undo files.
  }
  const sealedAs = [
    [/^\s*\{\s*"omegaDreamReceiptsEncrypted"/u, [`${file}.dreams.json`, ...undoFiles]],
    [/^\s*\{\s*"omegaMemoryEncrypted"/u, [`${file}.tombstones.json`]],
  ] as const;
  return sealedAs.flatMap(([sealed, names]) =>
    names.filter((name) => {
      try {
        return !sealed.test(readFileSync(name, "utf8"));
      } catch {
        return existsSync(name);
      }
    }),
  );
}
/** The folders whose trust opens the memory file: the project of an `.omega/`, else every folder up to the repository's own. */
function foldersToTrust(file: string, env: NodeJS.ProcessEnv): readonly string[] {
  if (isInOmegaHome(file, env)) return [];
  const project = projectFolderOf(file, env);
  return project !== undefined ? [project] : foldersOfRepository(realPathOr(path.dirname(file)));
}

/** Whether the memory file at `file` lies in a project, and nobody has trusted a folder that would open it. */
function waitsForTrust(file: string, env: NodeJS.ProcessEnv): boolean {
  const folders = foldersToTrust(file, env);
  return (
    folders.length > 0 &&
    !folders.some((workspaceRoot) => directoryTrustAllowsRelaxations({ workspaceRoot, env }))
  );
}
/** Whether the dream schedule beside the memory file at `filePath` came with a folder nobody has trusted: git tracks it, whoever's the memory is. */
export function dreamScheduleHeld(filePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const schedule = `${path.resolve(filePath)}.dream-schedule.json`;
  return (
    existsSync(schedule) &&
    waitsForTrust(path.resolve(filePath), env) &&
    trackedByGit([schedule], env) !== undefined
  );
}
/**
 * Why nothing may be read from or written to the encrypted memory at `filePath` now, or undefined when it may. In a folder that is not trusted it is
 * used only with the person's own key: one from OMEGA_MEMORY_FILE_KEY, one this user's Omega made, or one that has been here since an earlier release
 * and in whose folder this person worked with that release (it is written down then, so this is asked once). What git tracks came with the project,
 * whoever made it first; if this person worked in this very folder all the same, its key is written down for this folder only.
 */
export function foreignMemoryHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): "came-with-project" | undefined {
  const file = path.resolve(filePath);
  if (omegaLinkHoldsMemory(file, env)) return "came-with-project";
  if (!waitsForTrust(file, env)) return undefined;
  if ((ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") !== "")
    return clearTextBeside(file).some((name) => trackedByGit([name], env) !== undefined)
      ? "came-with-project"
      : undefined;
  const key = memoryKeyFile(file);
  const beside = BESIDE_MEMORY.map((ending) => `${file}${ending}`).filter((name) =>
    existsSync(name),
  );
  const [first, ...rest] = key === undefined ? beside : [key, ...beside];
  if (first === undefined) return undefined;
  const git = trackedByGit([first, ...rest], env);
  const project = projectFolderOf(file, env);
  if (project === undefined) return git === "tracked-by-git" ? "came-with-project" : undefined; // else a file someone keeps elsewhere in a repository
  if (key === undefined) return "came-with-project";
  if (git !== "tracked-by-git" && isOwnMemoryKey(key, env)) return undefined;
  if (isOwnMemoryKey(key, env, project)) return undefined;
  noteFirstStart(env); // a home this run made itself is not one from before this release
  if (!unchangedSinceEarlierRelease(key, env)) return "came-with-project";
  if (![key, file].some((one) => workedInItsProjectBefore(one, env))) return "came-with-project"; // on some mounts the change time of a file is the one its archive gave it
  noteOwnMemoryKey(key, env, git === undefined ? undefined : project);
  return undefined;
}

/** Whether the store at `filePath` is about to make its key, in a place where {@link foreignMemoryHold} will ask who made it. */
export function memoryHasNoKeyYet(filePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    (ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") === "" &&
    memoryKeyFile(filePath) === undefined &&
    foldersToTrust(path.resolve(filePath), env).length > 0
  );
}

/**
 * Whether `filePath` is a file git tracks in a folder that is not trusted: it came with the folder, and is not rewritten. `asLink`: whether it is a
 * link git tracks, see {@link trackedByGit}.
 */
export function cameWithUntrustedFolder(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  asLink = false,
): boolean {
  return (
    projectConfigHold(filePath, env) !== undefined &&
    trackedByGit([filePath], env, asLink) !== undefined
  );
}

const USE_SENTENCE: Readonly<Record<HeldMemoryUse, string>> = {
  "not-used": "Its memory is not used.",
  "read-only": "Its memory is read, but nothing new is saved in it.",
  "read-only-from-next-start":
    "This session does not use its memory; from the next start on it is read, but nothing new is saved in it.",
};

/** A file from the current folder when it is inside it. */
function nearPath(file: string): string {
  const relative = path.relative(process.cwd(), file);
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  return inside ? relative : file;
}
/** That as a notice names it. */
function shownPath(file: string): string {
  return printableLine(nearPath(file));
}
/**
 * `flag` with a path as words to paste. A folder that came from elsewhere can have any name: one that a shell may read as more than a name (Windows
 * reads `$` and a backtick in double quotes too), or that has hidden characters, is left out.
 */
export function withPath(flag: string, file: string): string {
  const windows = process.platform === "win32";
  if (/^[\w@%+=:,./-]+$/u.test(windows ? file.replaceAll("\\", "/") : file))
    return `${flag} ${file}`;
  if (printableLine(file) !== file || (windows && /[$`]/u.test(file))) return `${flag} <that file>`;
  return `${flag} ${windows ? `"${file}"` : `'${file.split("'").join("'\\''")}'`}`;
}
function trustCommandFor(file: string, env: NodeJS.ProcessEnv): string {
  const folder = realPathOr(foldersToTrust(file, env).at(-1) ?? path.dirname(file));
  const here = folder === realPathOr(process.cwd());
  return `\`omega permissions trust-directory trusted\`${here ? "" : ` (run it in ${printableLine(folder)})`}`;
}
/** The one line `omega serve` says about a schedule that {@link dreamScheduleHeld} holds. */
export function dreamScheduleNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = path.resolve(filePath);
  return `[omega] The dream schedule ${shownPath(`${file}.dream-schedule.json`)} came with this project. No memory dreaming runs in the background until you trust the folder with ${trustCommandFor(file, env)} and start the server again.`;
}
/** Why such a memory is not simply the person's own. */
function whereFrom(file: string, env: NodeJS.ProcessEnv): string {
  if (omegaLinkCameWithProject(file, env) || !omegaLinkHoldsMemory(file, env))
    return "came with this project or from another computer";
  const { root, place } = omegaLinkBeforeTrust(file, env) ?? {};
  if (root === undefined || place === undefined) return "is behind a link that leads nowhere";
  const at = path.join(
    place,
    path.relative(path.join(holderOfOmegaDir(file) ?? root, ".omega"), file),
  );
  return `is a link to ${printableLine(at)}, outside this project`;
}
/** The one line about a memory that came with the project: what is done with it, and how to use it in full. `way` is one that needs no terminal. */
export function foreignMemoryNotice(
  filePath: string,
  use: ForeignMemoryUse,
  env: NodeJS.ProcessEnv = process.env,
  way = `name it with \`${withPath("--memory-store", nearPath(path.resolve(filePath)))}\``,
): string {
  const file = path.resolve(filePath);
  const noted = ownMemoryKeysCanBeNoted(env); // the answer that trusts a folder is saved in the same home
  const what = noted
    ? `[omega] The memory in ${shownPath(file)} ${whereFrom(file, env)}.`
    : `[omega] Omega cannot tell whether the memory in ${shownPath(file)} is yours: it cannot write its own notes in ${printableLine(connectBaseHomeDir(env))}.`;
  const trust = noted ? ` until you trust the folder with ${trustCommandFor(file, env)}` : "";
  if (use === "used-as-asked")
    return `${what} It is used because you asked for it. A chat or server that finds it by itself does not use it${trust}.`;
  const named = noted && isatty(0) ? "" : ` ${noted ? "Without a terminal" : "To use it"}, ${way}.`;
  return noted
    ? `${what} It is not used, and nothing is saved in it,${trust}.${named}`
    : `${what} It is not used, and nothing is saved in it.${named}`;
}
/** Why a command that hands a memory to a model and was given no file does not start, with both ways on in words to paste. */
export function foreignMemoryRefusal(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  way = withPath("--store", path.resolve(filePath)),
): string {
  const file = path.resolve(filePath);
  const noted = ownMemoryKeysCanBeNoted(env);
  const what = noted
    ? `The memory in ${printableLine(file)} ${whereFrom(file, env)}`
    : `Omega cannot tell whether the memory in ${printableLine(file)} is yours, because it cannot write its own notes in ${printableLine(connectBaseHomeDir(env))}`;
  const trust = noted ? `, or trust the folder once with ${trustCommandFor(file, env)}` : "";
  return `${what}. So it is not used, and nothing in it was changed. To use it, start this command with \`${way}\`${trust}.`;
}
/** The one line that says why the memory file was left as it is, what that means now, and every step that changes it. */
export function memoryEncryptionHoldNotice(
  filePath: string,
  hold: Exclude<ProjectDataHold, "came-with-project">,
  use: HeldMemoryUse,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = path.resolve(filePath);
  const shown = shownPath(file);
  const trustCommand = trustCommandFor(file, env);
  const git = hold === "folder-not-trusted" ? trackedByGit([file], env) : hold;
  const why =
    git === "tracked-by-git"
      ? " and git tracks it"
      : git === "git-cannot-tell"
        ? ", and git could not say whether it tracks it"
        : "";
  const trust = hold === "folder-not-trusted" ? `trust the folder with ${trustCommand}` : undefined;
  const save = `either run \`${withPath("omega memory list --store", nearPath(file))}\` once with OMEGA_MEMORY_FILE_ENCRYPTION=true (nobody else who pulls the file can read it then), or keep it to yourself with \`git rm --cached\``;
  const steps =
    git === undefined
      ? `To back it up, encrypt it and use it in full, ${trust}.`
      : trust === undefined
        ? `To save in it too, ${save}.`
        : `To use it in full, ${trust}, and then ${save}.`;
  return `[omega] ${shown} is not encrypted${why}. ${USE_SENTENCE[use]} ${steps}`;
}
// Imported last (imports are hoisted) so no line above moves.
import { printableLine } from "./chat/terminal-text-sanitizer.js";

const CANNOT_OPEN: Readonly<Record<string, string>> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOTDIR: "a file is in the place of the folder",
  ELOOP: "its links lead in a circle",
  ENAMETOOLONG: "the name is too long",
};
/** Why this user may not read what is at `at`; undefined when they may, and when nothing is there. */
function cannotOpen(at: string): string | undefined {
  try {
    accessSync(at, constants.R_OK);
    return undefined;
  } catch (error) {
    const code = belowAFile(at, (error as NodeJS.ErrnoException).code) ?? "unknown error";
    return code === "ENOENT" ? undefined : (CANNOT_OPEN[code] ?? code);
  }
}
/**
 * The one line about a memory that cannot be opened, so that a chat, a run or a server goes on without it: its folder is closed to this user or is a file, or the memory
 * file or its key may not be read. Undefined when it opens or is not there yet. A key from the environment is used in place of the one beside the file.
 */
export function closedMemoryNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const file = path.resolve(filePath);
  let why = cannotOpen(file);
  if (why === undefined && (ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") === "") {
    const key = memoryKeyFile(file);
    const closed = key === undefined ? undefined : cannotOpen(key);
    if (closed !== undefined) why = `${closed} for its key ${path.basename(key!)}`;
  }
  return why === undefined
    ? undefined
    : `[omega] The memory in ${printableLine(path.dirname(file))} cannot be opened: ${printableLine(why)}. It is not used: nothing is read from it or saved in it.`;
}
/** `code`, or ENOTDIR when a file is above `at`: for such a path Windows says ENOENT, as if nothing were there. */
function belowAFile(at: string, code: string | undefined): string | undefined {
  if (process.platform !== "win32" || code !== "ENOENT") return code;
  try {
    let above = path.dirname(at);
    let found = statSync(above, { throwIfNoEntry: false });
    while (found === undefined && above !== path.dirname(above)) {
      above = path.dirname(above);
      found = statSync(above, { throwIfNoEntry: false });
    }
    return found?.isFile() === true ? "ENOTDIR" : code;
  } catch {
    return code;
  }
}
/** Whether the link `file` leads out of the repository it lies in, or nobody can tell where. */
export function leadsOutOfRepository(file: string): boolean {
  const folder = realPathOr(path.dirname(path.resolve(file)));
  const { place } = placeOfLink(path.join(folder, path.basename(file)));
  const top = foldersOfRepository(folder).at(-1);
  return place === undefined || top === undefined || !isInside(place, top);
}
import { statSync } from "node:fs";

// ---- approvals, approval rules and skills behind a link (appended, so that no line above moves) ----

/** Where a link leads, and the links on the way there. */
type LedPlace = { readonly place: string | undefined; readonly links: readonly string[] };

/** Why what a file in `.omega/` allows is not taken as given in the folder whose links lead to it, when nothing in it names its folder. */
export type LinkHold = "another-project" | "link-tracked-by-git" | "link-git-cannot-tell";

/** A file of a project's `.omega/` that links lead to. */
export interface LinkedFile {
  readonly place: string;
  /** Another folder has this file as its own, so no rule is written there for this one. */
  readonly keptByAnother: boolean;
  /** The links pass or end in the `.omega` of another project, whatever is in it: a first rule is not written there either. */
  readonly inAnotherProject: boolean;
  /** Why what is in it does not count here, unless it is signed for this very folder; undefined when it does. */
  readonly because?: LinkHold;
  /** The folders of the same project that have it as their own: the checkout of a worktree, or its worktrees. */
  readonly sameProject: readonly string[];
  /** The links on the way there. */
  readonly links: readonly string[];
}

/**
 * What links say about the file at `ownFile` (`<folder>/.omega/<name>`: approvals, approval rules or skills): whether they lead to a file of another folder,
 * and whether git tracks one of them, so that it may have come with the project. Undefined without a link, for one that stays in the folder, for a file
 * that is in no `.omega/`, and for the Omega home, which a person may keep elsewhere. Trust and age are not asked: neither tells who made the link.
 *
 * Another folder is one whose own `.omega` the links pass or end in, or one in the trust log whose file is this very one. A checkout and its
 * worktree are the same project. A folder with nothing but `.omega` in it that Omega was never opened in is a place for files and no project; the folder of
 * the Omega home is one in any case. What the trust log knows does not count for a worktree whose checkout has the file itself.
 */
export function linkedFile(
  ownFile: string,
  env: NodeJS.ProcessEnv = process.env,
): LinkedFile | undefined {
  const file = path.resolve(ownFile);
  if (path.basename(path.dirname(file)) !== ".omega") return undefined;
  const project = path.dirname(path.dirname(file));
  const root = realPathOr(project);
  const { place, links } = placeOfLink(path.join(root, ".omega"), path.basename(file));
  if (links.length === 0 || isOmegaHomeAt(project, root, env)) return undefined;
  // The links do not end: there is no file.
  if (place === undefined)
    return {
      place: file,
      keptByAnother: true,
      inAnotherProject: false,
      because: "another-project",
      sameProject: [],
      links,
    };
  if (isInside(place, root)) return undefined;
  const name = path.basename(file);
  const opened = directoriesInTrustLog(env);
  const isProject = (folder: string): boolean =>
    holdsMoreThanOmega(folder) ||
    isOmegaHomeAt(folder, folder, env) ||
    opened.some((one) => isSameEntry(one, folder) === true);
  const isOther = (folder: string | undefined): folder is string =>
    folder !== undefined && !isSameEntry(folder, root) && isProject(folder);
  const isAnotherProject = (folder: string): boolean => !isWorktreeOfOne(root, folder);
  // The folder that has the file itself comes first.
  const passed = [place, ...links].map((at) => folderWithFile(at, name)).filter(isOther);
  const others = [...passed, ...trustedFoldersWithFile(place, name, env).filter(isOther)];
  // The checkout has the file itself: a third folder whose link leads there too takes nothing from its worktrees, as it takes nothing from the checkout.
  const owner = folderWithFile(place, name);
  const isOurs = isOther(owner) && !isAnotherProject(owner);
  const found = {
    place,
    keptByAnother: others.length > 0,
    inAnotherProject: passed.some(isAnotherProject),
    sameProject: [...new Set(others.filter((folder) => !isAnotherProject(folder)))],
    links,
  };
  if ((isOurs ? passed : others).some(isAnotherProject))
    return { ...found, because: "another-project" };
  // Each link is asked about in the repository it lies in: the way can lead through a clone.
  for (const link of links) {
    const held = trackedByGit([link], env, true);
    if (held !== undefined) return { ...found, because: `link-${held}` };
  }
  return found;
}

/** Whether the `.omega` of `project`, whose path without links is `root`, is the Omega home or holds it. */
function isOmegaHomeAt(project: string, root: string, env: NodeJS.ProcessEnv): boolean {
  return [connectHomeDir(env), connectBaseHomeDir(env)]
    .map((home) => path.resolve(home))
    .flatMap((home) => [home, path.join(realPathOr(path.dirname(home)), path.basename(home))])
    .some((home) =>
      [root, project]
        .map((folder) => path.join(folder, ".omega"))
        .some((at) => home === at || isInside(home, at)),
    );
}

/** The folder whose `.omega`, or whose file `name` in it, is at `at`; also as macOS and Windows find it, whose names do not tell `.Omega` from `.omega`. */
function folderWithFile(at: string, name: string): string | undefined {
  const isNamed = (file: string, as: string): boolean => path.basename(file).toLowerCase() === as;
  const omega = isNamed(at, name) ? path.dirname(at) : at;
  return isNamed(omega, ".omega") ? path.dirname(omega) : undefined;
}

/** The folders of the trust log whose own file `name` is the one at `place`, also when one that is there does not let that be seen. */
function trustedFoldersWithFile(
  place: string,
  name: string,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  return directoriesInTrustLog(env).filter(
    (folder) => isSameEntry(path.join(folder, ".omega", name), place) !== false,
  );
}

/** Whether both paths open the same file or folder, however they are spelled; not when one opens nothing. Undefined when that cannot be read. */
function isSameEntry(one: string, other: string): boolean | undefined {
  try {
    const [a, b] = [one, other].map((at) => statSync(at, { bigint: true }));
    return a!.dev === b!.dev && a!.ino === b!.ino;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    return ["ENOENT", "ENOTDIR", "ELOOP"].includes(code) ? false : undefined;
  }
}

/** Whether `folder` holds a file or folder beside its `.omega`; also when it cannot be read. */
function holdsMoreThanOmega(folder: string): boolean {
  try {
    return readdirSync(folder).some((name) => name !== ".omega" && name !== ".DS_Store");
  } catch {
    return true;
  }
}

/** Whether both are the same folder of a repository, each in a checkout or worktree of its own. No other two are: an archive can be unpacked in either. */
function isWorktreeOfOne(one: string, other: string): boolean {
  const [top, otherTop] = [one, other].map((folder) => foldersOfRepository(folder).at(-1));
  if (top === undefined || otherTop === undefined || top === otherTop) return false;
  if (path.relative(top, one) !== path.relative(otherTop, other)) return false;
  try {
    const shared = gitFolderOf(top);
    return shared !== undefined && shared === gitFolderOf(otherTop);
  } catch {
    return false; // not there, or it cannot be read
  }
}
/** Whether the person has trusted the folder. */
export function isTrustedFolder(workspaceRoot: string, env: NodeJS.ProcessEnv): boolean {
  return directoryTrustAllowsRelaxations({ workspaceRoot, env });
}
import { directoriesInTrustLog } from "./chat/directory-trust.js";
/**
 * What waits for the person before a project file that a link leads out of its project is used: the folders to trust, and the link in words. Undefined when
 * nothing does: the file is this project's ({@link linkedFile}), or git has the link and it stays in its repository. In a worktree the trust of the checkout
 * is enough. Only a project or a repository with a link on the way is asked for, not a folder like `/tmp`.
 */
export function waitsBehindLink(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly folders: readonly string[]; readonly words: string } | undefined {
  const file = path.resolve(filePath);
  const linked = linkedFile(file, env);
  if (linked?.because === undefined) return undefined;
  const { links, place, sameProject } = linked;
  const root = realPathOr(path.dirname(path.dirname(file)));
  if (staysInRepository(root, place, links, env)) return undefined;
  if (sameProject.some((folder) => isTrustedFolder(folder, env))) return undefined;
  const ofLinks = links.map((link) => {
    if (isInside(link, root)) return root;
    const project = holderOfOmegaDir(path.join(link, "file"));
    if (project !== undefined || trackedByGit([link], env, true) === undefined) return project;
    return foldersOfRepository(path.dirname(link)).at(-1);
  });
  const folders = [...new Set(ofLinks)]
    .filter((folder) => folder !== undefined)
    .filter((folder) => !isTrustedFolder(folder, env));
  if (folders.length === 0) return undefined;
  const unasked = links.some((link) => trackedByGit([link], env, true) === "git-cannot-tell");
  const end = unasked ? "; git could not be asked whether the link came with it" : "";
  const words = `${shownPath(file)} is a link to ${printableLine(place)}, outside this project${end}`;
  return { folders: folders.map(printableLine), words };
}
/** Whether the links and what they lead to came together: git tracks every one of them, and they do not leave the repository. */
function staysInRepository(
  root: string,
  place: string,
  links: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  const top = foldersOfRepository(root).at(-1);
  return (
    top !== undefined &&
    isInside(place, top) &&
    foldersOfRepository(path.dirname(place)).at(-1) === top &&
    links.every((link) => trackedByGit([link], env, true) === "tracked-by-git")
  );
}
