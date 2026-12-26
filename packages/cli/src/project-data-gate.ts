/**
 * Whether an automatic upgrade may change a file in a project folder. A project can be a repository someone just cloned, so its `.omega/` files are
 * changed only in a folder the person trusted, and a memory file that git tracks is not encrypted: the key stays on this machine, and nobody else who
 * pulls the file could read it. Files of the Omega home directory are the user's own and are not held.
 *
 * No `@omega/core` import: the chat fast start reads this before it loads anything else.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { isatty } from "node:tty";
import { directoryTrustAllowsRelaxations } from "./chat/directory-trust.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./chat/git-programs.js";
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";
import {
  noteFirstStart,
  unchangedSinceEarlierRelease,
  workedInItsProjectBefore,
} from "./first-start.js";
import { ownField } from "./own-fields.js";
import {
  homeKeyOfMemory,
  homeKeyPlace,
  homeKeyStanding,
  isOwnMemoryKey,
  isSealedAs,
  keyFileBesideMemory,
  memoryKeyFile,
  noteOwnMemoryKey,
  ownMemoryKeysCanBeNoted,
  sealedKeyId,
} from "./own-memory-keys.js";
import { listsAnySpelling, opensInOtherCapitals } from "./tracked-spellings.js";

/** `git-cannot-tell`: a repository git could not be asked about, taken as one that tracks the file. */
type GitHold = "tracked-by-git" | "git-cannot-tell";
/** Why a project file is left as it is. `came-with-project`: an encrypted memory whose key this user's Omega did not make, in a folder that is not trusted. */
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
  const folder = holderOfOmegaDir(file) ?? path.dirname(file);
  const real = path.join(realPathOr(folder), path.relative(folder, file));
  return [connectHomeDir(env), connectBaseHomeDir(env)].some((home) => isIn(home, file, real));
}

/** The folder whose `.omega/` holds `filePath`; undefined for the Omega home and for a file outside any `.omega/`. */
function projectFolderOf(filePath: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = path.resolve(filePath);
  return isInOmegaHome(file, env) ? undefined : holderOfOmegaDir(file);
}
function holderOfOmegaDir(file: string): string | undefined {
  let at = path.dirname(file);
  while (at !== path.dirname(at) && path.basename(at) !== ".omega") at = path.dirname(at);
  return path.basename(at) === ".omega" ? path.dirname(at) : undefined;
}

/** `directory` and the folders above it up to the one that holds `.git`; empty outside a repository. */
function foldersOfRepository(directory: string): readonly string[] {
  const folders = [directory];
  while (!existsSync(path.join(folders.at(-1)!, ".git"))) {
    const above = path.dirname(folders.at(-1)!);
    if (above === folders.at(-1)) return [];
    folders.push(above);
  }
  return folders;
}

/**
 * Whether git tracks one of `files`, which lie in one folder: undefined when it does not. The repository is the one whose `.git` is in a folder above
 * them, so one whose git folder is kept elsewhere (`--git-dir` with `--work-tree`) is not seen. Where the disk takes `.Omega` for `.omega`, a path that differs only so counts as tracked too.
 * What git tracks below such a name does not count, and with `asLinks` neither does a plain file of that name: the person has put a link of their own in its place.
 */
function trackedByGit(
  files: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
  asLinks = false,
): GitHold | undefined {
  const directory = realPathOr(path.dirname(path.resolve(files[0])));
  const top = foldersOfRepository(directory).at(-1);
  if (top === undefined) return undefined;
  // GIT_DIR and its like would point git at another repository.
  const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const listed = (cwd: string, ...which: readonly string[]): string => {
    const rows = execFileSync(
      "git",
      [...NO_GIT_PROGRAMS, "--no-optional-locks", "ls-files", "-s", "-z", "--full-name", ...which],
      {
        cwd,
        env: { ...gitEnv, ...NO_GIT_FETCH },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_CHECK_TIMEOUT_MS,
        maxBuffer: Number.POSITIVE_INFINITY, // -z: every name in the repository
      },
    );
    // `<mode> <object> <stage>`, a tab and the path in the repository, as deep as the file itself; 120000 is the mode of a link.
    const depth = path.relative(top, path.join(directory, "file")).split(path.sep).length;
    return rows
      .split("\0")
      .filter((row) => row !== "" && row.split("/").length === depth)
      .filter((row) => !asLinks || row.startsWith("120000 "))
      .map((row) => row.slice(row.indexOf("\t") + 1))
      .join("\0");
  };
  try {
    if (listed(directory, "--", ...files.map((file) => pathspec(top, directory, file))) !== "")
      return "tracked-by-git";
    // Windows: a folder opened as `OMEGA~1` by its own name, as git lists it. Git is still asked under the path the person uses.
    const own = realPathOr(directory, realpathSync.native);
    const ownTop = foldersOfRepository(own).at(-1);
    const folder = ownTop === undefined ? directory : path.join(top, path.relative(ownTop, own));
    const inOther = files
      .map((file) => path.join(folder, path.basename(file)))
      .filter((file) => opensInOtherCapitals(file, top));
    if (inOther.length === 0) return undefined;
    const every = listed(top);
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
const BESIDE_MEMORY = [".dreams.json", ".dreams.json.undo", ".tombstones.json", ".journal"]; // `.journal`: the store's opt-in journal, replayed with the document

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
    ["omegaDreamReceiptsEncrypted", [`${file}.dreams.json`, ...undoFiles]],
    ["omegaMemoryEncrypted", [`${file}.tombstones.json`]],
  ] as const;
  return sealedAs.flatMap(([mark, names]) =>
    names.filter((name) => {
      try {
        const text = readFileSync(name, "utf8");
        return !text.startsWith("{") || !isSealedAs(mark, JSON.parse(text)); // read as the store reads it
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
    (trackedByGit([schedule], env) !== undefined || memoryLinkHeld([schedule], env))
  );
}
/** Where the memory file at `filePath` really lies: undefined when that cannot be told. */
export function memoryPlace(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const file = path.resolve(filePath);
  const folder = projectFolderOf(file, env) ?? path.dirname(file);
  return placeOf(realPathOr(folder), path.relative(folder, file))?.place;
}
/**
 * Why nothing may be read from or written to the encrypted memory at `filePath` now, or undefined when it may. In a folder that is not trusted it is
 * used only with the person's own key: one from OMEGA_MEMORY_FILE_KEY, one this user's Omega made, or one that has been here since an earlier release
 * and in whose folder this person worked with that release (it is written down then, so this is asked once). What git tracks came with the project,
 * whoever made it first; if this person worked in this very folder all the same, its key is written down for this folder only. A key in the Omega
 * home counts only for the memory at the path it was made for: a copy elsewhere, also on a disk that is mounted at another path, waits for the trust
 * of its folder.
 */
export function foreignMemoryHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): "came-with-project" | undefined {
  const file = path.resolve(filePath);
  if (!waitsForTrust(file, env)) return undefined;
  if (memoryLeadsOutside(file, env)) return "came-with-project";
  if ((ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") !== "")
    return clearTextBeside(file).some((name) => trackedByGit([name], env) !== undefined)
      ? "came-with-project"
      : undefined;
  const keyBeside = keyFileBesideMemory(file);
  const key = keyBeside ?? homeKeyOfMemory(file, env);
  // A key file beside the memory that others can read is not used, and then the home is asked; so another person's key file does not change this.
  if (
    homeKeyStanding(file, env) === "other" &&
    (keyBeside === undefined || !isOwnMemoryKey(keyBeside, env))
  )
    return "came-with-project";
  const beside = BESIDE_MEMORY.map((ending) => `${file}${ending}`).filter((name) =>
    existsSync(name),
  );
  const [first, ...rest] = keyBeside === undefined ? beside : [keyBeside, ...beside];
  if (first === undefined && key === undefined) return undefined;
  const git = first === undefined ? undefined : trackedByGit([first, ...rest], env);
  const project = projectFolderOf(file, env);
  if (project === undefined) return git === "tracked-by-git" ? "came-with-project" : undefined; // else a file someone keeps elsewhere in a repository
  if (key === undefined) return "came-with-project";
  if (git !== "tracked-by-git" && isOwnMemoryKey(key, env)) return undefined;
  if (isOwnMemoryKey(key, env, project)) return undefined;
  if (keyBeside === undefined) return "came-with-project"; // a key that came into the home from another folder, once that was trusted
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
    memoryKeyFile(filePath, env) === undefined &&
    foldersToTrust(path.resolve(filePath), env).length > 0
  );
}

/** Whether `filePath` is a file git tracks in a folder that is not trusted: it came with the folder, and is not rewritten. */
export function cameWithUntrustedFolder(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    projectConfigHold(filePath, env) !== undefined &&
    trackedByGit([filePath], env, isLink(filePath)) !== undefined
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
export function trustCommandFor(file: string, env: NodeJS.ProcessEnv): string {
  const folder = realPathOr(foldersToTrust(file, env).at(-1) ?? path.dirname(file));
  const here = folder === realPathOr(process.cwd());
  return `\`omega permissions trust-directory trusted\`${here ? "" : ` (run it in ${printableLine(folder)})`}`;
}
/** `text` as one word of a command line. */
function shellWord(text: string): string {
  if (process.platform === "win32") return /^[\w@+=:,./\\-]+$/u.test(text) ? text : `"${text}"`;
  return /^[\w@%+=:,./-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}
/** How a chat without a terminal gets the memory of its project: opened alone, under the project's own name, or by trusting the folder. */
export function chatMemoryWay(filePath: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = path.resolve(filePath);
  const project = path.basename(projectFolderOf(file, env) ?? path.dirname(path.dirname(file)));
  return `start the chat with \`--memory-store ${shellWord(shownPath(file))} --project ${shellWord(project)}\`, which opens only this memory, or with \`--trust-directory trusted\`, which trusts the whole folder`;
}
/** Whether the disk of `file` cannot keep a file private (FAT, NTFS). A new empty file beside it is asked, and removed again. */
function rightsAreFixed(file: string): boolean {
  let probe: string | undefined;
  let opened: number | undefined;
  try {
    const name = path.join(path.dirname(file), `.omega-rights-${randomBytes(12).toString("hex")}`);
    opened = openSync(name, "wx", 0o600);
    probe = name;
    return (fstatSync(opened).mode & 0o077) !== 0;
  } catch {
    return false; // it cannot be told: the usual line
  } finally {
    if (opened !== undefined) closeSync(opened);
    if (probe !== undefined) rmSync(probe, { force: true });
  }
}
/** The key file beside a sealed memory, when other users can read it and the store so does not use it; `fixed` when chmod would not change that. */
export function openKeyFile(
  file: string,
  env: NodeJS.ProcessEnv,
): { readonly key: string; readonly fixed: boolean } | undefined {
  if (process.platform === "win32" || (ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") !== "")
    return undefined;
  try {
    const key = keyFileBesideMemory(file);
    if (key === undefined) return undefined;
    const info = lstatSync(key);
    if (!info.isFile() || (info.mode & 0o077) === 0 || info.uid !== process.getuid?.())
      return undefined;
    const sealed =
      existsSync(file) && /^\s*\{\s*"omegaMemoryEncrypted"/u.test(readFileSync(file, "utf8"));
    if (existsSync(file) && !sealed) return undefined; // clear text needs no key
    if (homeKeyOfMemory(file, env) !== undefined) return undefined; // that one is used
    const fixed = rightsAreFixed(key);
    return fixed && !sealed ? undefined : { key, fixed }; // the first save there makes a key in the home
  } catch {
    return undefined;
  }
}
/** Whether the key beside this memory is to be copied into the Omega home: its disk gives every file the same rights, and the memory is not one that waits for trust. */
export function keyBelongsInHome(filePath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = path.resolve(filePath);
  return openKeyFile(file, env)?.fixed === true && foreignMemoryHold(file, env) === undefined;
}
/** The one line after that copy: where the key is, and what to do with the old key file, which stays. */
export function keyInHomeNotice(
  filePath: string,
  key: { readonly beside: string; readonly kept: string },
): string {
  return `[omega] The memory in ${shownPath(path.resolve(filePath))} can be used: its key is in ${printableLine(key.kept)} now, because this disk gives every file the same rights. Other users of this computer can still read the old key file. To delete it, run \`rm ${shellWord(shownPath(key.beside))}\`; on another computer the memory then needs the key from your Omega home.`;
}
/** The one line about a memory whose key file other users can read: the store does not use such a key. Undefined for any other memory. */
export function openMemoryKeyNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const file = path.resolve(filePath);
  const open = openKeyFile(file, env);
  if (open === undefined) return homeKeyNotice(file, env);
  const key = shellWord(shownPath(open.key));
  if (open.fixed)
    return `[omega] The memory in ${shownPath(file)} is not used, and nothing is saved in it, because this disk gives every file the same rights, so other users of this computer can read its key file, and chmod does not change that. Nothing is lost. To use it, start Omega with \`OMEGA_MEMORY_FILE_KEY="$(cat ${key})"\`, or move both files to an ordinary disk and run chmod 600 on the key file there.`;
  return `[omega] The memory in ${shownPath(file)} is not used, and nothing is saved in it, because other users of this computer can read its key file. Run \`chmod 600 ${key}\` and start again.`;
}
/** The line about a memory whose key is not on this computer, or that could get none. */
function noKeyNotice(file: string, env: NodeJS.ProcessEnv): string | undefined {
  if (keyFileBesideMemory(file) !== undefined) return undefined;
  const id = sealedKeyId(file);
  const unused = `[omega] The memory in ${shownPath(file)} is not used, and nothing is saved in it, because`;
  if (id === undefined)
    return !existsSync(file) && !ownMemoryKeysCanBeNoted(env) && rightsAreFixed(file)
      ? `${unused} this disk gives every file the same rights and its key cannot be saved in your Omega home (${printableLine(connectBaseHomeDir(env))}) either. Make that folder writable, or start Omega with a key of your own in OMEGA_MEMORY_FILE_KEY, the same one at every start: 32 bytes as base64, for example from \`openssl rand -base64 32\`.`
      : undefined;
  const name = path.join("memory-store-keys", `${id}.key`);
  return rightsAreFixed(file)
    ? `${unused} its key is not on this computer. Nothing is lost: the key is on the computer where the memory was made, in the Omega home (usually ~/.omega) as ${name}. Copy that file to ${printableLine(path.join(connectBaseHomeDir(env), name))} on this computer, or start Omega with OMEGA_MEMORY_FILE_KEY set to the text in that file.`
    : `${unused} its key file is missing. Put it back as ${shownPath(`${file}.key`)}, or start Omega with OMEGA_MEMORY_FILE_KEY set to the text in that file.`;
}
/** The line about a key in an Omega home that lies on such a disk too. */
function homeKeyNotice(file: string, env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform === "win32" || (ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") !== "")
    return undefined;
  const key = homeKeyOfMemory(file, env);
  if (key === undefined) return noKeyNotice(file, env);
  const info = lstatSync(key, { throwIfNoEntry: false });
  return info === undefined || (info.mode & 0o077) === 0 || info.uid !== process.getuid?.()
    ? undefined
    : rightsAreFixed(key)
      ? `[omega] The memory in ${shownPath(file)} is used, but other users of this computer could read its key in ${printableLine(key)}: the disk of your Omega home gives every file the same rights too.`
      : `[omega] The memory in ${shownPath(file)} is not used, and nothing is saved in it, because other users of this computer can read its key file. Run \`chmod 600 ${shellWord(printableLine(key))}\` and start again.`;
}
/** The one line `omega serve` says about a schedule that {@link dreamScheduleHeld} holds. */
export function dreamScheduleNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = path.resolve(filePath);
  return `[omega] The dream schedule ${shownPath(`${file}.dream-schedule.json`)} came with this project. No memory dreaming runs in the background until you trust the folder with ${trustCommandFor(file, env)} and start the server again.`;
}
/** Whether the memory file at `filePath` is held because a link that is not known to be the person's leads it out of its project: a key in the environment does not change that. */
export function memoryLeadsOutside(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return memoryLinkHeld(linksOfMemory(path.resolve(filePath)), env);
}
/** Why such a memory is not simply the person's own. */
function whereFrom(file: string, env: NodeJS.ProcessEnv): string {
  return memoryLinkHeld([file], env)
    ? `is a link to ${printableLine(memoryPlace(file, env) ?? "a place that cannot be read")}, outside this project`
    : "came with this project or from another computer";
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
/** Whether a home holds `file`, which is `real` when the links to the folder of its `.omega/` are followed: an `.omega/` that is a link to a home is the project's. */
function isIn(home: string, file: string, real: string): boolean {
  const named = path.join(realPathOr(path.dirname(home)), path.basename(home));
  return [path.resolve(home), realPathOr(home), named].some((at, index) =>
    isInside(index === 0 ? file : real, at),
  );
}
/** Whether the link `file` leads out of the repository it lies in, or nobody can tell where. */
export function leadsOutOfRepository(file: string): boolean {
  const folder = longName(realPathOr(path.dirname(path.resolve(file))));
  const place = placeOf(folder, path.basename(file))?.place;
  return (
    place === undefined || !isInside(longName(place), foldersOfRepository(folder).at(-1) ?? folder)
  );
}
/** Whether a link that came with a project nobody has trusted leads one of `files` out of it. A link of the person's own, which git does not track, is followed. */
export function chatsLeadOutside(files: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return linkCameWith(files, env) !== undefined;
}
/** The one line about chats behind such a link: `files` are the project's store, the one to name first, and `apart` is the store that is used. */
export function chatsApartNotice(
  files: readonly [string, ...string[]],
  apart: string,
  env: NodeJS.ProcessEnv,
): string {
  const file = files.find((one) => chatsLeadOutside([one], env)) ?? files[0];
  const place = printableLine(memoryPlace(file, env) ?? "a place that cannot be read");
  const way = isatty(0)
    ? ""
    : ` Without a terminal, name them with \`${withPath("--session-store", nearPath(files[0]))}\`.`;
  return `[omega] The saved chats in ${shownPath(file)} are a link to ${place}, outside this project${gitWords(file, env)}. They are not used, and this chat is saved apart from them in ${printableLine(apart)}, until you trust the folder with ${trustCommandFor(file, env)} and start the chat again.${way}`;
}
/**
 * Why a project file is neither used nor changed: a link that came with a project nobody has trusted leads it out of there. Undefined when that is not so.
 * `anyLink`: also for a link of the person's own, and in a trusted folder.
 */
export function behindLink(
  filePath: string,
  env: NodeJS.ProcessEnv,
  anyLink = false,
): string | undefined {
  const file = path.resolve(filePath);
  const project = projectFolderOf(file, env);
  if (project === undefined) return undefined;
  const place = memoryPlace(file, env);
  if (place !== undefined && isInside(place, realPathOr(project))) return undefined;
  if (!anyLink && !chatsLeadOutside([file], env)) return undefined;
  return `${shownPath(file)} is a link to ${printableLine(place ?? "a place that cannot be read")}, outside this project`;
}
/** The one line of an erase about chats behind such a link: they belong to the project they lie in. */
export function chatsLeftNotice(
  files: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
): string {
  const file = files.find((one) => chatsLeadOutside([one], env)) ?? files[0];
  const place = printableLine(memoryPlace(file, env) ?? "a place that cannot be read");
  return `The saved chats in ${shownPath(file)} were left as they are: they are a link to ${place}, outside this project. To erase from them too, name them with \`${withPath("--session-store", nearPath(files[0]))}\`.`;
}
// Imported last (imports are hoisted) so no line above moves.
import { workedInBefore } from "./earlier-work.js";
import { earlierReleaseEnd } from "./first-start.js";
import { isOwnMemoryPlace, noteOwnMemoryPlace } from "./own-memory-keys.js";
import { readlinkSync } from "node:fs";
import { printableLine } from "./chat/terminal-text-sanitizer.js";

/** The memory file, and each file beside it that is a link of its own. */
function linksOfMemory(file: string): readonly string[] {
  const beside = [...BESIDE_MEMORY.map((ending) => `${file}${ending}`), ...clearTextBeside(file)];
  return [file, ...beside.filter(isLink)];
}
function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `file`, which lies in `directory`, as git is asked for it: by its path in the repository, in any case where the disk does not tell them apart. */
function pathspec(repository: string, directory: string, file: string): string {
  const name = path.relative(repository, path.join(directory, path.basename(file)));
  const icase = process.platform === "linux" ? "" : ",icase";
  return `:(top,literal${icase})${name.split(path.sep).join("/")}`;
}

/** The folder that `filePath`, a file in an `.omega/`, is named in. */
export function namedProjectOf(filePath: string): string {
  const file = path.resolve(filePath);
  return holderOfOmegaDir(file) ?? path.dirname(file);
}
/**
 * The project whose saved approvals the file `filePath`, in an `.omega/`, holds: the one the person shares it from with a link of their own, else the one
 * it is named in. An approval lets a call run without a question, so this is stricter than for memory and chats: a link that git tracks, or may track,
 * shares nothing in a trusted folder either. That git does not track it says little, since a folder can bring its `.git`: the folder is trusted too, or
 * is a worktree of a trusted checkout, or the person worked in it through this link with an earlier release.
 */
export function projectOfFile(filePath: string, env: NodeJS.ProcessEnv): string {
  const named = namedProjectOf(filePath);
  const root = longName(realPathOr(named));
  const found = placeOf(root, path.relative(named, path.resolve(filePath)));
  if (found === undefined || isInside(longName(found.place), root)) return named;
  const top = foldersOfRepository(root).at(-1);
  const ofProject = found.links.filter((link) =>
    isInside(path.join(longName(path.dirname(link)), path.basename(link)), top ?? root),
  );
  if (ofProject.some((link) => trackedByGit([link], env, true) !== undefined)) return named;
  if (
    !directoryTrustAllowsRelaxations({ workspaceRoot: named, env }) &&
    !linkedFromTrustedCheckout(filePath, env) &&
    !linkedWithEarlierRelease(named, found, env)
  )
    return named;
  return holderOfOmegaDir(found.place) ?? named;
}
/**
 * Whether this person worked in `project` with an earlier release when the links that lead its file to `found` were there. The Omega home says so, which no
 * project brings; the time of a link is the one the system sets itself. Written down then for this project and this place, so it is asked once.
 */
function linkedWithEarlierRelease(
  project: string,
  { place, linkedAt }: PlaceOfFile,
  env: NodeJS.ProcessEnv,
): boolean {
  if (isOwnMemoryPlace(place, env, project)) return true;
  noteFirstStart(env);
  const end = earlierReleaseEnd(env);
  if (end === undefined || linkedAt === undefined || !(linkedAt > 0 && linkedAt < end))
    return false;
  if (!workedInBefore(project, end, env, linkedAt)) return false;
  noteOwnMemoryPlace(place, env, project);
  return true;
}

/** As many as Linux follows. */
const MOST_LINKS = 40;

export interface PlaceOfFile {
  /** The path without links; what is not there yet keeps its name. */
  readonly place: string;
  /** When the newest of the links that led there was made or changed (ms); undefined when there was none. */
  readonly linkedAt?: number;
  /** The links that led there, each by its path without links. */
  readonly links: readonly string[];
}

/** Where a file in a project's `.omega/` really lies: a folder that came from elsewhere can bring `.omega/`, or a file in it, as a link to any place of this computer. Follows the names in `rest`, one after the other, from the folder `from`, which has no link in it. Undefined when that does not end, or when what a link leads to cannot be read. */
export function placeOf(from: string, rest: string): PlaceOfFile | undefined {
  const names = rest.split(path.sep);
  let at = from;
  let linkedAt: number | undefined;
  const links: string[] = [];
  try {
    for (let name = names.shift(); name !== undefined; name = names.shift()) {
      if (name === "" || name === ".") continue;
      if (name === "..") {
        at = path.dirname(at);
        continue;
      }
      const next = path.join(at, name);
      const info = entryAt(next);
      if (info === undefined || !info.isSymbolicLink()) {
        at = next;
        continue;
      }
      links.push(next);
      if (links.length > MOST_LINKS) return undefined;
      // On Windows a copied link keeps its change time.
      const changed =
        process.platform === "win32" ? Math.max(info.ctimeMs, info.birthtimeMs) : info.ctimeMs;
      linkedAt = Math.max(linkedAt ?? 0, changed);
      const written = readlinkSync(next);
      // Windows shortens `x\..` by name; elsewhere it is the folder above the one that `x` really leads to.
      const target = process.platform === "win32" ? path.normalize(written) : written;
      const { root } = path.parse(target);
      if (path.isAbsolute(target)) at = root;
      names.unshift(...target.slice(path.isAbsolute(target) ? root.length : 0).split(path.sep));
    }
  } catch {
    // No link led here, so nothing leads elsewhere: whoever opens the file gets the error itself.
    return links.length === 0 ? { place: path.join(from, rest), links } : undefined;
  }
  return linkedAt === undefined ? { place: at, links } : { place: at, linkedAt, links };
}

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
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    return code === "ENOENT" ? undefined : (CANNOT_OPEN[code] ?? code);
  }
}
/** Why the key at `key` of the memory at `file` cannot be read; undefined when it can, and when it is not there. */
function keyCannotBeRead(key: string, file: string): string | undefined {
  const folder = path.dirname(key);
  const name = folder === path.dirname(file) ? path.basename(key) : key;
  const why = cannotOpen(key);
  try {
    if (lstatSync(key, { throwIfNoEntry: false })?.isDirectory() === true)
      return `a folder is in the place of its key ${name}`;
    return why === undefined ? undefined : `${why} for its key ${name}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG")
      return `${CANNOT_OPEN.ENAMETOOLONG} for its key ${name}`; // it cannot be there
    // The key may well be there: nobody may take it for lost and start with a new one.
    return `its key could not be read, because the folder ${folder} cannot be opened (${why ?? "unknown error"}). Check who owns that folder and its permissions`;
  }
}
/**
 * The one line about a memory that cannot be opened, so that a chat, a run or a server goes on without it: its folder is closed to this user or is a file, or the memory
 * file or its key may not be read. Undefined when it opens or is not there yet. A key from the environment is used in place of the one beside the file or in the home.
 */
export function closedMemoryNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const file = path.resolve(filePath);
  let why = cannotOpen(file);
  if (why === undefined && (ownField(env, "OMEGA_MEMORY_FILE_KEY") ?? "") === "") {
    const key = memoryKeyFile(file, env) ?? homeKeyPlace(file, env);
    if (key !== undefined) why = keyCannotBeRead(key, file);
  }
  return why === undefined
    ? undefined
    : `[omega] The memory in ${printableLine(path.dirname(file))} cannot be opened: ${printableLine(why)}. The memory is not used: nothing is read from it or saved in it.`;
}

/**
 * Whether a link leads `filePath`, in the `.omega/` of a git worktree, into the `.omega/` of a trusted checkout of the same repository. Omega makes such
 * links when it sets a worktree up (`link` in `.omega/worktree.json`), and the worktree has no trust decision of its own.
 */
export function linkedFromTrustedCheckout(filePath: string, env: NodeJS.ProcessEnv): boolean {
  const checkout = checkoutBehindLink(path.resolve(filePath), env);
  return (
    checkout !== undefined && directoryTrustAllowsRelaxations({ workspaceRoot: checkout, env })
  );
}
/** The checkout, trusted or not, into whose `.omega/` a link leads `file` from a worktree of it. */
function checkoutBehindLink(file: string, env: NodeJS.ProcessEnv): string | undefined {
  const worktree = projectFolderOf(file, env);
  const place = memoryPlace(file, env);
  const checkout = place === undefined ? undefined : projectFolderOf(place, env);
  if (worktree === undefined || checkout === undefined) return undefined;
  try {
    const shared = gitFolderOfWorktree(realPathOr(worktree));
    return shared !== undefined && shared === gitFolderOf(checkout) ? checkout : undefined;
  } catch {
    return undefined; // not there, or it cannot be read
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

/** The one line of an erase about a memory it was not given and that stays: a link that is not known to be the person's leads it out of a project nobody has trusted, or the file itself is a link. Undefined for any other. */
export function memoryLeftNotice(filePath: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = path.resolve(filePath);
  const link =
    linksOfMemory(file).find((one) => memoryLinkHeld([one], env)) ??
    (isLink(file) && behindLink(file, env, true) !== undefined ? file : undefined); // the store opens no memory file that is a link itself, whoever made it
  if (link === undefined) return undefined;
  const place = memoryPlace(link, env);
  if (!existsSync(file))
    return `There is no memory file that Omega can read at ${shownPath(file)}; ${link === file ? "it" : shownPath(link)} is a link to ${place === undefined ? "a place that cannot be read" : `${printableLine(place)}, outside this project`}.`;
  const store = isLink(file) ? (memoryPlace(file, env) ?? file) : nearPath(file); // a memory file that is a link itself is never opened by that name
  return `The memory in ${shownPath(file)} is left as it is: ${link === file ? "it" : shownPath(link)} is a link to ${printableLine(place ?? "a place that cannot be read")}, outside this project. To include it, name it with \`${withPath("--store", store)}\`.`;
}

/** What is at `file`, without following a link; undefined when nothing is there, also when a name before it is a plain file. */
function entryAt(file: string): Stats | undefined {
  try {
    return lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOTDIR") return undefined;
    throw error;
  }
}
import type { Stats } from "node:fs";

/** `file` with the long names Windows has for its folders (`RUNNER~1` is a short one), since git knows only those. What is not there yet keeps its name. */
function longName(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    const above = path.dirname(file);
    return above === file ? file : path.join(longName(above), path.basename(file));
  }
}
/**
 * The links in the repository of a project nobody has trusted that lead `file` out of that repository; none when it stays inside, where all came with the
 * project. Undefined when it cannot be told where they lead.
 */
function linksOut(file: string, env: NodeJS.ProcessEnv): readonly string[] | undefined {
  const project = projectFolderOf(file, env);
  if (project === undefined || !waitsForTrust(file, env)) return [];
  const root = longName(realPathOr(project));
  const found = placeOf(root, path.relative(project, file));
  if (found === undefined) return undefined;
  const top = foldersOfRepository(root).at(-1) ?? root;
  if (found.links.length === 0 || isInside(longName(found.place), top)) return [];
  // The folder of a link by its long name, the link itself by the name it has: its real path is where it leads.
  return found.links
    .map((link) => path.join(longName(path.dirname(link)), path.basename(link)))
    .filter((link) => isInside(link, top));
}
/** So many links are named to git at once: Windows takes no more than 32,767 characters in a command. */
const LINKS_AT_ONCE = 100;
/**
 * Why one of `files` is behind a link that came with a project nobody has trusted: git tracks the link, or it cannot be told. Git is asked about the link
 * itself, never about a file behind it, which it does not look at.
 */
function linkCameWith(
  files: readonly string[],
  env: NodeJS.ProcessEnv,
): GitHold | "place-cannot-be-told" | undefined {
  const byFolder = new Map<string, Set<string>>();
  for (const file of files) {
    const links = linksOut(path.resolve(file), env);
    if (links === undefined) return "place-cannot-be-told";
    for (const link of links) {
      const folder = path.dirname(link);
      byFolder.set(folder, (byFolder.get(folder) ?? new Set<string>()).add(link));
    }
  }
  for (const links of byFolder.values()) {
    const all = [...links];
    for (let from = 0; from < all.length; from += LINKS_AT_ONCE) {
      const [first, ...more] = all.slice(from, from + LINKS_AT_ONCE);
      const git = first === undefined ? undefined : trackedByGit([first, ...more], env, true);
      if (git !== undefined) return git;
    }
  }
  return undefined;
}
/** What git says about the link that leads `file` away, for the line that names it. */
function gitWords(file: string, env: NodeJS.ProcessEnv): string {
  const why = linkCameWith([file], env);
  if (why === "tracked-by-git") return ", and git tracks the link";
  return why === "git-cannot-tell" ? ", and git could not say whether it tracks the link" : "";
}
/** The one line about chats of a folder that were saved apart in the store `apart`, now that the folder's own store is used. */
export function chatsStillApartNotice(apart: string, count: number): string {
  const [chats, them] = count === 1 ? ["1 chat", "it"] : [`${count} chats`, "them"];
  return `[omega] ${chats} of this folder ${count === 1 ? "is" : "are"} saved apart from the others, in ${printableLine(apart)}. To open ${them}, start the chat with \`${withPath("--session-store", apart)}\`.`;
}
/** The one line of an erase about single files of a chat store that are links; undefined when there are none. */
export function chatFilesLeftNotice(
  files: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const [first] = files;
  if (first === undefined) return undefined;
  const place = printableLine(memoryPlace(first, env) ?? "a place that cannot be read");
  const more = files.length === 1 ? "" : ` and ${files.length - 1} more`;
  return `Left as they are: files of the saved chats that are links, ${shownPath(first)} to ${place}${more}. To erase such a chat, delete the file the link leads to.`;
}
/** Whether a link leads one of `files`, of a memory in a project nobody has trusted, to a place that is not known to be the person's to share. */
function memoryLinkHeld(files: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return (
    linkCameWith(files, env) !== undefined ||
    files.some((file) => linkIsNotKnown(path.resolve(file), env))
  );
}
function linkIsNotKnown(file: string, env: NodeJS.ProcessEnv): boolean {
  const project = projectFolderOf(file, env);
  if (project === undefined || !waitsForTrust(file, env)) return false;
  const root = longName(realPathOr(project));
  const found = placeOf(root, path.relative(project, file));
  if (found === undefined) return true;
  const { links, linkedAt } = found;
  const place = longName(found.place);
  if (linkedAt === undefined || isInside(place, root)) return false;
  const top = foldersOfRepository(root).at(-1);
  // In one repository the link and what it leads to came together, when git has the link too.
  const cameTogether =
    top !== undefined &&
    isInside(place, top) &&
    links.every((link) => trackedByGit([link], env, true) === "tracked-by-git");
  if (cameTogether || checkoutBehindLink(file, env) !== undefined) return false;
  return !memoryLinkIsOwn(project, place, linkedAt, env);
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

/** Why the approvals behind a link may not have been given for the folder that is open. */
export type RulesLinkHold = "another-project" | "link-tracked-by-git" | "link-git-cannot-tell";
/**
 * What links on the way to the rules file of a folder say about it; undefined when they lead nowhere else. `because`: its answers may be another
 * folder's, or the link came with the project. `shared`: another folder keeps its own answers there. `folders` are the ones a trust decision names.
 * Every step of the way is looked at, not only its end. A folder that holds nothing but its `.omega` is a place to keep things and no project; a worktree and its checkout are the same project, and share the file.
 * A place deeper in a `.omega`, such as `~/.omega/state/work`, is no project either: only a `.omega` itself, or the rules file in it, belongs to the folder above. A link that another repository tracks did not come with this project.
 */
export function rulesBehindLink(
  filePath: string,
  env: NodeJS.ProcessEnv,
  folders: readonly string[],
): { readonly because?: RulesLinkHold; readonly shared: boolean } | undefined {
  const file = path.resolve(filePath);
  const project = projectFolderOf(file, env);
  if (project === undefined) return undefined;
  const root = realPathOr(project);
  const found = placeOf(root, path.relative(project, file));
  if (found === undefined) return { because: "another-project", shared: true };
  const { place, links } = found;
  if (links.length === 0 || isInside(place, root)) return undefined;
  const name = path.basename(file);
  const onTheWay = [...links, place].flatMap((step) => folderWithRules(step, name) ?? []);
  const leadThere = folders.filter((folder) => mayBeSame(path.join(folder, ".omega", name), place));
  const others = [...new Set([...onTheWay, ...leadThere])].filter(
    (folder) => !isSame(folder, root) && !holdsOnlyOmegaDir(folder),
  );
  const shared = others.length > 0;
  if (others.some((folder) => !inOneRepository(folder, root, env)))
    return { because: "another-project", shared };
  const top = foldersOfRepository(longName(root)).at(-1);
  const git = links
    .map((link) => path.join(longName(path.dirname(link)), path.basename(link)))
    .filter((link) => top !== undefined && isInside(link, top))
    .map((link) => trackedByGit([link], env, true));
  if (git.includes("tracked-by-git")) return { because: "link-tracked-by-git", shared };
  return git.includes("git-cannot-tell") ? { because: "link-git-cannot-tell", shared } : { shared };
}
/** The folder whose `.omega`, or whose rules file `name`, this is. macOS and Windows find both in any case. */
function folderWithRules(at: string, name: string): string | undefined {
  const omega = path.basename(at).toLowerCase() === name ? path.dirname(at) : at;
  return path.basename(omega).toLowerCase() === ".omega" ? path.dirname(omega) : undefined;
}
/** A name before it is a plain file, or its links lead in a circle: nothing can be there. */
const GONE = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
/** Whether two paths lead to one file or folder of the disk; undefined when that cannot be read. Nothing there is the same as nothing. */
function sameOnDisk(one: string, other: string): boolean | undefined {
  try {
    const [a, b] = [one, other].map((at) => statSync(at, { bigint: true, throwIfNoEntry: false }));
    return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
  } catch (error) {
    return error instanceof Error && "code" in error && GONE.has(String(error.code))
      ? false
      : undefined;
  }
}
const isSame = (one: string, other: string): boolean => sameOnDisk(one, other) === true;
const mayBeSame = (one: string, other: string): boolean => sameOnDisk(one, other) !== false;
function holdsOnlyOmegaDir(folder: string): boolean {
  try {
    return readdirSync(folder).every((name) => name === ".omega" || name === ".DS_Store");
  } catch {
    return false;
  }
}
/** Whether both folders lie in one checkout, or in checkouts of one repository, each read from its own `.git`. A home folder kept in git makes no project of what lies in it. */
function inOneRepository(one: string, other: string, env: NodeJS.ProcessEnv): boolean {
  const home = realPathOr(ownField(env, "HOME") ?? ownField(env, "USERPROFILE") ?? homedir());
  const [top, otherTop] = [one, other].map((folder) =>
    foldersOfRepository(realPathOr(folder)).at(-1),
  );
  if (top === undefined || otherTop === undefined) return false;
  if ([top, otherTop].some((at) => at === home || isInside(home, at))) return false;
  if (top === otherTop) return true;
  try {
    const shared = gitFolderOf(top);
    return shared !== undefined && shared === gitFolderOf(otherTop);
  } catch {
    return false;
  }
}
import { statSync } from "node:fs";
import { homedir } from "node:os";
