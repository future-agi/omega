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
  closeSync,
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
import { connectBaseHomeDir, connectHomeDir } from "./connect/store.js";
import {
  noteFirstStart,
  unchangedSinceEarlierRelease,
  workedInItsProjectBefore,
} from "./first-start.js";
import { ownField } from "./own-fields.js";
import {
  homeKeyOfMemory,
  homeKeyStanding,
  isOwnMemoryKey,
  isSealedAs,
  keyFileBesideMemory,
  memoryKeyFile,
  noteOwnMemoryKey,
  ownMemoryKeysCanBeNoted,
  sealedKeyId,
} from "./own-memory-keys.js";

/** `git-cannot-tell`: a repository git could not be asked about, taken as one that tracks the file. */
type GitHold = "tracked-by-git" | "git-cannot-tell";
/** Why a project file is left as it is. `came-with-project`: an encrypted memory whose key this user's Omega did not make, in a folder that is not trusted. */
export type ProjectDataHold = "folder-not-trusted" | GitHold | "came-with-project";

/** What a command does with a memory file it leaves as it is. */
export type HeldMemoryUse = "not-used" | "read-only" | "read-only-from-next-start";
/** What is done with a memory that came with the project: used when the person named it or runs a command about it, else not. */
export type ForeignMemoryUse = "not-used" | "used-as-asked";

const GIT_CHECK_TIMEOUT_MS = 5_000;

function realPathOr(target: string): string {
  try {
    return realpathSync(target);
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
  return [connectHomeDir(env), connectBaseHomeDir(env)].some(
    (home) => isInside(file, path.resolve(home)) || isInside(real, realPathOr(home)),
  );
}

/** The folder whose `.omega/` holds `filePath`; undefined for the Omega home and for a file outside any `.omega/`. */
function projectFolderOf(filePath: string, env: NodeJS.ProcessEnv): string | undefined {
  const file = path.resolve(filePath);
  if (isInOmegaHome(file, env)) return undefined;
  for (let at = path.dirname(file); at !== path.dirname(at); at = path.dirname(at)) {
    if (path.basename(at) === ".omega") return path.dirname(at);
  }
  return undefined;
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
 * them, so one whose git folder is kept elsewhere (`--git-dir` with `--work-tree`) is not seen.
 */
function trackedByGit(
  files: readonly [string, ...string[]],
  env: NodeJS.ProcessEnv,
): GitHold | undefined {
  const directory = realPathOr(path.dirname(path.resolve(files[0])));
  if (foldersOfRepository(directory).length === 0) return undefined;
  // GIT_DIR and its like would point git at another repository.
  const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith("GIT_")),
  );
  try {
    const listed = execFileSync(
      "git",
      [
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--",
        ...files.map((file) => path.basename(file)),
      ],
      {
        cwd: directory,
        env: gitEnv,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_CHECK_TIMEOUT_MS,
      },
    );
    return listed.length === 0 ? undefined : "tracked-by-git";
  } catch {
    return "git-cannot-tell";
  }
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
    trackedByGit([schedule], env) !== undefined
  );
}
/**
 * Why nothing may be read from or written to the encrypted memory at `filePath` now, or undefined when it may. In a folder that is not trusted it is
 * used only with the person's own key: one from OMEGA_MEMORY_FILE_KEY, one this user's Omega made, or one that has been here since an earlier release
 * (it is written down then, so this is asked once). What git tracks came with the project, whoever made it first, unless this person worked in this
 * very folder with that earlier release; then its key is written down for this folder only. A key in the Omega home counts only for the memory at the
 * path it was made for: a copy elsewhere, also on a disk that is mounted at another path, waits for the trust of its folder.
 */
export function foreignMemoryHold(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): "came-with-project" | undefined {
  const file = path.resolve(filePath);
  if (!waitsForTrust(file, env)) return undefined;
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
  if (git !== undefined && !workedInItsProjectBefore(key, env)) return "came-with-project";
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
    projectConfigHold(filePath, env) !== undefined && trackedByGit([filePath], env) !== undefined
  );
}

const USE_SENTENCE: Readonly<Record<HeldMemoryUse, string>> = {
  "not-used": "Its memory is not used.",
  "read-only": "Its memory is read, but nothing new is saved in it.",
  "read-only-from-next-start":
    "This session does not use its memory; from the next start on it is read, but nothing new is saved in it.",
};

/** A file as a notice names it: from the current folder when it is inside it. */
function shownPath(file: string): string {
  const relative = path.relative(process.cwd(), file);
  const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  return inside ? relative : file;
}
function trustCommandFor(file: string, env: NodeJS.ProcessEnv): string {
  const folder = realPathOr(foldersToTrust(file, env).at(-1) ?? path.dirname(file));
  const here = folder === realPathOr(process.cwd());
  return `\`omega permissions trust-directory trusted\`${here ? "" : ` (run it in ${folder})`}`;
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
function openKeyFile(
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
  return `[omega] The memory in ${shownPath(path.resolve(filePath))} can be used: its key is in ${key.kept} now, because this disk gives every file the same rights. Other users of this computer can still read the old key file. To delete it, run \`rm ${shellWord(shownPath(key.beside))}\`; on another computer the memory then needs the key from your Omega home.`;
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
      ? `${unused} this disk gives every file the same rights and its key cannot be saved in your Omega home (${connectBaseHomeDir(env)}) either. Make that folder writable, or start Omega with a key of your own in OMEGA_MEMORY_FILE_KEY, the same one at every start: 32 bytes as base64, for example from \`openssl rand -base64 32\`.`
      : undefined;
  const name = path.join("memory-store-keys", `${id}.key`);
  return rightsAreFixed(file)
    ? `${unused} its key is not on this computer. Nothing is lost: the key is on the computer where the memory was made, in the Omega home (usually ~/.omega) as ${name}. Copy that file to ${path.join(connectBaseHomeDir(env), name)} on this computer, or start Omega with OMEGA_MEMORY_FILE_KEY set to the text in that file.`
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
      ? `[omega] The memory in ${shownPath(file)} is used, but other users of this computer could read its key in ${key}: the disk of your Omega home gives every file the same rights too.`
      : `[omega] The memory in ${shownPath(file)} is not used, and nothing is saved in it, because other users of this computer can read its key file. Run \`chmod 600 ${shellWord(key)}\` and start again.`;
}
/** The one line `omega serve` says about a schedule that {@link dreamScheduleHeld} holds. */
export function dreamScheduleNotice(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = path.resolve(filePath);
  return `[omega] The dream schedule ${shownPath(`${file}.dream-schedule.json`)} came with this project. No memory dreaming runs in the background until you trust the folder with ${trustCommandFor(file, env)} and start the server again.`;
}
/** The one line about a memory that came with the project: what is done with it, and how to use it in full. `way` is one that needs no terminal. */
export function foreignMemoryNotice(
  filePath: string,
  use: ForeignMemoryUse,
  env: NodeJS.ProcessEnv = process.env,
  way = `name it with \`--memory-store ${shownPath(path.resolve(filePath))}\``,
): string {
  const file = path.resolve(filePath);
  const noted = ownMemoryKeysCanBeNoted(env); // the answer that trusts a folder is saved in the same home
  const what = noted
    ? `[omega] The memory in ${shownPath(file)} came with this project or from another computer.`
    : `[omega] Omega cannot tell whether the memory in ${shownPath(file)} is yours: it cannot write its own notes in ${connectBaseHomeDir(env)}.`;
  const trust = noted ? ` until you trust the folder with ${trustCommandFor(file, env)}` : "";
  if (use === "used-as-asked")
    return `${what} It is used because you asked for it. A chat or server that finds it by itself does not use it${trust}.`;
  const named = noted && isatty(0) ? "" : ` ${noted ? "Without a terminal" : "To use it"}, ${way}.`;
  return noted
    ? `${what} It is not used, and nothing is saved in it,${trust}.${named}`
    : `${what} It is not used, and nothing is saved in it.${named}`;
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
  const save = `either run \`omega memory list --store ${/\s/u.test(shown) ? JSON.stringify(shown) : shown}\` once with OMEGA_MEMORY_FILE_ENCRYPTION=true (nobody else who pulls the file can read it then), or keep it to yourself with \`git rm --cached\``;
  const steps =
    git === undefined
      ? `To back it up, encrypt it and use it in full, ${trust}.`
      : trust === undefined
        ? `To save in it too, ${save}.`
        : `To use it in full, ${trust}, and then ${save}.`;
  return `[omega] ${shown} is not encrypted${why}. ${USE_SENTENCE[use]} ${steps}`;
}
