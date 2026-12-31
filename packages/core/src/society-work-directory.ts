/**
 * Members' own copies of a society's work directory, and the merge after each wave.
 *
 * When members that change files run at the same time (`runSociety` with `maxConcurrentSubtasks` above 1, a
 * `workerExecutor` and a `workDirectory`), each subtask of a wave of two or more works in its own copy of the work
 * directory. The wave-start snapshot records every entry: a regular file by the sha256 of its bytes and its mode, a
 * symbolic link by its target, a directory by its path. After the wave each copy is read the same way and compared
 * with the snapshot, and each path that one member changed, or that every member who touched it changed the same
 * way, is brought into the work directory. A path members changed differently is a conflict: the work directory
 * keeps the bytes it had when the wave started, and each member's version is saved where a reader can find it. A
 * path the work directory itself changed during the wave is held back the same way, unless it already holds the
 * members' version, and so is every path under a held-back path. A merge never writes through a symbolic link, and replaces a path only by a rename once its new version is whole.
 *
 * In a git repository (a `.git` at the top of the work directory) each copy is the member's own detached git worktree
 * (`git worktree add --detach --no-checkout`) at the work directory's HEAD, filled with the work directory's files as
 * the wave found them (uncommitted edits and untracked files included), with its index read from HEAD: each member
 * has its own index and HEAD, and `git status` in the copy shows what the work directory holds beyond HEAD. Only the
 * working-tree file changes are merged. A member's own commits are not carried over: its merge record names them.
 * Each worktree is removed (`git worktree remove --force`, then `git worktree prune`) whenever its copy is, however
 * the wave ends. When git cannot make a worktree (no `git`, or a repository with no commit), no copies are made and
 * the wave runs one member at a time in the work directory, which the result says. Outside a repository the copies
 * hold no `.git`; `.git` is never linked into a copy.
 *
 * Shared refs: worktrees share the repository's refs and its config. A branch, a tag or a stash a member makes in its
 * copy is made in the work directory's repository and outlives the copy, and so do the commits it points at; a
 * commit only the member's own detached HEAD pointed at stays in the object store, unreferenced, until git collects
 * it. Two members cannot make one branch name (git refuses the second), and a stash made in one copy can be popped in
 * another, where its changes then merge as that member's own. So the refs under `refs/heads`, `refs/tags` and
 * `refs/stash` are listed at the wave's start and again at its merge, and each one made, moved or deleted in between
 * is named on a merge record (`SocietyWorkDirectoryMerge.refs`): on the record of the member whose worktree has that
 * branch checked out, else of the members whose commit it points at, else of every member of the wave. Core neither
 * deletes nor restores them.
 *
 * The other skipped entries (`node_modules` by default) are linked into each copy and are read-only by convention:
 * what a member writes through the link reaches the work directory at once and is neither compared nor merged.
 * Dependencies and environments belong in a subtask of their own before the parts. A skip-named entry a member makes
 * in its copy itself, instead of the link or worktree `.git` it was given, is not merged and is named as a failed path
 * (`neverMerged`); the run can still be completed. Tool caches (`ignoreNames`) are never copied, compared or merged.
 *
 * A merged regular file (up to 1 MiB) or symbolic link that holds the absolute path of its member's copy is not
 * merged and is named as a failed path: the copy is removed after the merge, so that path would point nowhere (a
 * virtual environment or a build cache made in a copy, for example).
 *
 * What a copy holds when it is read does not go away without a word. When a path comes or goes while its copy is read (a
 * tool still renaming its output or cleaning up its temporary files), the copy is read again: a file with a new name is
 * merged under it, one that was removed is not there, and the rest is merged. When paths still come and go after the
 * last reading, the copy is looked at once more after the merge, and what is new is named as a failed path. Once a
 * reading has found every path in its place, what a process still writes to the copy is not looked for. A
 * path that could not be brought in is saved as a conflict's version is (`savedPath`). A copy that holds work which was
 * neither merged nor saved (it could not be read, its member was still writing, or a file was renamed after the last
 * reading) is not removed: its merge record names it (`keptCopy`). In a git repository it is still a worktree of it,
 * which `git worktree remove --force <path>` removes.
 *
 * Saved versions of conflicted paths are under `<conflictsDirectory>/wave-<waveIndex>/<subtask>/<path>`, with the
 * wave's index from 0 as in every record. Core never removes that folder: the host removes it once it has read it.
 * It is made under `parentDirectory`, by default the operating system's temporary directory, which a reboot or the
 * end of a container clears; a host that wants the versions to last sets `parentDirectory` to a directory that does.
 *
 * Each merge record also says what its member's copy cost (`copyBytes`, `copyMs`, `mergeMs`): the bytes of the files
 * copied into it, the time to make it and the time the merge spent on it, in milliseconds of the clock the caller
 * passes (`runSociety` passes its `clock`).
 *
 * File-system and `git` work only (`node:fs/promises`, `node:child_process`); `runSociety` decides when a wave uses
 * copies.
 *
 * @module society-work-directory
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  access, chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, type FileHandle, unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path"; import { getSystemErrorMap } from "node:util";

/** How a society makes its members' own copies of its work directory. */
export interface SocietyMemberWorkDirectoryOptions {
  /**
   * Where the copies, and the folder of saved versions of conflicted paths
   * (`SocietyWorkDirectoryReport.conflictsDirectory`), are made. Default: the operating system's temporary directory
   * (`os.tmpdir()`), which a reboot or the end of a container clears, so versions saved there may be gone before anyone
   * reads them; the run's final answer calls that folder temporary. To keep the versions, set a directory that
   * outlives the run, such as one kept with the run's outputs or on a volume that outlasts the container: the
   * conflicts folder is made inside it and the run never removes it (each copy is still removed after its wave). The
   * final answer names that folder without calling it temporary or lasting: how long it lasts is the host's to know.
   */
  readonly parentDirectory?: string;
  /**
   * Entry names that are never copied, compared or merged, at any depth. Default `[".git", "node_modules"]`: a
   * repository and installed packages are large and are not the members' work. A skip-named entry a member makes in
   * its copy itself (not the link or worktree `.git` it was given) is named as a failed path of that member.
   */
  readonly skipNames?: readonly string[];
  /**
   * Tool caches: entry names that are never copied, compared or merged, at any depth, and that a member may make
   * freely. Default `["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]`: their bytes differ from copy
   * to copy (a compiled file records its source's path and time), so comparing them would report conflicts no member
   * made.
   */
  readonly ignoreNames?: readonly string[];
  /**
   * Default `true`: in each copy a skipped entry other than `.git` is a symbolic link to the work directory's own, so
   * a member can still use the installed packages. The link is read-only by convention: what a member writes through
   * it (an install) reaches the work directory at once and is neither compared nor merged, so dependencies are
   * installed by a subtask of their own before the parts. `false`: a copy holds no skipped entry. `.git` is never
   * linked: in a git repository each copy is its own worktree (see the module comment).
   */
  readonly linkSkipped?: boolean;
  /**
   * Most bytes of regular files the work directory may hold at a wave's start for the wave to use copies. Above it
   * the wave runs one member at a time in the work directory. Default 268,435,456 (256 MiB).
   */
  readonly maxBytes?: number;
  /** Most regular files the work directory may hold at a wave's start for the wave to use copies. Default 20,000. */
  readonly maxFiles?: number;
}

/** One path a member added, changed or deleted in its copy. */
export interface SocietyWorkDirectoryChange {
  /** The path, relative to the work directory, with `/` between its parts. */
  readonly path: string;
  /** What the member did to it. */
  readonly change: "added" | "changed" | "deleted";
}

/** A path a member changed that could not be brought into the work directory. */
export interface SocietyWorkDirectoryMergeFailure {
  /** The path, relative to the work directory. */ readonly path: string;
  /** Why it could not be brought in. */ readonly reason: string;
  /** Set for an entry of a name that is never merged (`skipNames`), such as `node_modules`; it does not keep the run from `completed`. */ readonly neverMerged?: true;
  /** Set on the run's result when the path holds exactly this member's version at the end of the run after all, so nothing is missing. Another later change to the path does not set it. */ readonly arrivedLater?: true;
  /** Where the member's version was saved, under the run's `conflictsDirectory`. Absent when there was none to save. */ readonly savedPath?: string;
}

/** What one member's copy brought into the work directory after its wave. */
export interface SocietyWorkDirectoryMerge {
  /** The wave, from 0. */
  readonly waveIndex: number;
  /** The subtask the copy was made for. */
  readonly subtaskId: string;
  /** The member that worked in the copy. */
  readonly memberId: string;
  /** The changes brought into the work directory, by path. */
  readonly merged: readonly SocietyWorkDirectoryChange[];
  /** The paths this member changed that are conflicts (`SocietyWorkDirectoryReport.conflicts`), by path. */
  readonly conflicted: readonly string[];
  /** The paths that could not be brought in, with why. Absent when there were none. */
  readonly failed?: readonly SocietyWorkDirectoryMergeFailure[];
  /** Why this copy was not merged at all. Absent when it was. */
  readonly notMerged?: string;
  /** The copy, kept because it holds work that is nowhere else; the host removes it once it has read it. Else absent. */
  readonly keptCopy?: string;
  /**
   * The commits the member made in its copy, a git worktree (newest first, at most 100): they are not carried over;
   * only the copy's file changes are merged. Absent when it made none or the work directory is not a repository.
   */
  readonly commits?: readonly string[];
  /**
   * The shared refs (branches, tags, the stash) made, moved or deleted in the work directory's repository during the
   * wave that are named on this member's record (see the module comment), in ref order. They are not undone. Absent
   * when there are none, when the work directory is not a repository, or when git could not list the refs at the
   * merge.
   */
  readonly refs?: readonly SocietyWorkDirectoryRefChange[];
  /**
   * The bytes copied into this member's copy before its wave: the sum of the sizes of the regular files the copy was
   * filled with, as copied (their full size even where the file system clones a file instead of writing it again).
   * Not counted: directories and symbolic links (made, not copied), the skipped entries linked into the copy instead
   * (`skipNames` other than `.git`, `node_modules` by default), the tool caches never copied (`ignoreNames`), and in a
   * git repository the worktree's own `.git` and what git writes for the worktree in the repository. Every merge
   * record of a run has it, because a record is made only for a member that worked in a copy: a run at width 1, and a
   * wave run one member at a time in the work directory, make no copy and so no merge record.
   */
  readonly copyBytes?: number;
  /**
   * The wall time, in milliseconds, to make this member's copy before its wave (in a git repository its worktree
   * too), from the start of the copy until it was ready, read from the clock the caller passes (`runSociety`'s
   * `clock`, `Date.now` by default). The wave-start snapshot the copies are made from is not counted. Present when
   * `copyBytes` is.
   */
  readonly copyMs?: number;
  /**
   * The wall time, in milliseconds, the wave's merge spent on this member's copy, read from the same clock as
   * `copyMs`: reading the copy and comparing it with the wave-start snapshot, then bringing in, or saving as a conflict,
   * the paths taken from it (a path several members changed the same way is charged to the first of them, whose
   * version is brought in). The merge's shared steps (listing the shared refs, making the conflicts directory) are
   * charged to no member, so the records of one wave add up to a little less than the merge's wall time. Absent when
   * the copy was not merged at all because its member did not stop when its time ran out, and when the merge as a
   * whole failed (`notMerged` says which).
   */
  readonly mergeMs?: number;
}

/**
 * A shared git ref (under `refs/heads`, `refs/tags` or `refs/stash`) that was made, moved or deleted in the work
 * directory's repository while a wave's members worked in their worktrees.
 */
export interface SocietyWorkDirectoryRefChange {
  /** The full ref name, for example `refs/heads/fix`. */
  readonly ref: string;
  /** What happened to it during the wave. */
  readonly change: "created" | "moved" | "deleted";
  /** The object it named when the wave started. Absent when it was created. */
  readonly from?: string;
  /** The object it names at the merge. Absent when it was deleted. */
  readonly to?: string;
  /**
   * Why it is on this member's record: `checked-out` (the member's worktree has this branch checked out),
   * `commit` (it points at a commit the member made in its worktree), or `unattributed` (no member's worktree
   * accounts for it, as for a tag or a stash on the HEAD every copy started at, so it is on every record of the wave).
   */
  readonly attribution: "checked-out" | "commit" | "unattributed";
}

/** One member's change to a conflicted path. */
export interface SocietyWorkDirectoryConflictMember {
  /** The member. */
  readonly memberId: string;
  /** The subtask it changed the path in. */
  readonly subtaskId: string;
  /** What it did to the path. */
  readonly change: "added" | "changed" | "deleted";
  /** The sha256 of its version: a file's bytes, or a symbolic link's target. Absent for a deletion or a directory. */
  readonly sha256?: string;
  /** Where its version was saved. Absent for a deletion or a directory, and when saving it failed. */
  readonly savedPath?: string;
}

/**
 * A path two or more members of one wave changed differently. The work directory keeps the bytes the path had when
 * the wave started (or keeps it absent); no member's version is brought in.
 */
export interface SocietyWorkDirectoryConflict {
  /** The wave, from 0. */
  readonly waveIndex: number;
  /** The path, relative to the work directory. */
  readonly path: string;
  /** Every member that changed the path in the wave, in dispatch order. */
  readonly members: readonly SocietyWorkDirectoryConflictMember[];
  /** Set when the work directory itself changed at the path during the wave; then even one member's change is held back. */
  readonly taskDirectoryChanged?: true;
  /** Set when the path was held back because a path above it is a conflict: that path. */
  readonly underConflict?: string;
  /**
   * Set on the run's result when the integrator resolved the conflict: an integrating step that ran after its wave
   * itself changed the path (what the path held just before that step differs from what it held just after it), and
   * the task's completion check passed. A write by any other step does not resolve it. A path held back under a
   * conflicted path (`underConflict`) is resolved with that path. A resolved conflict does not keep the run from
   * `completed`; every other conflict does.
   */
  readonly resolved?: true;
}

/** What the members' copies of the work directory did over a run. */
export interface SocietyWorkDirectoryReport {
  /** The work directory, as given. */
  readonly path: string;
  /** One record per member copy and wave, in wave order and then dispatch order. */
  readonly merges: readonly SocietyWorkDirectoryMerge[];
  /** Every conflict, in wave order and then path order. */
  readonly conflicts: readonly SocietyWorkDirectoryConflict[];
  /** The waves that ran one member at a time in the work directory instead of in copies, with why. */
  readonly sequentialWaves: readonly { readonly waveIndex: number; readonly reason: string }[];
  /**
   * Where the members' versions of conflicted paths were saved, under `wave-<waveIndex>/<subtask>/<path>` with the
   * wave's index from 0: one folder per run, made under `memberWorkDirectories.parentDirectory` at the first conflict.
   * Absent when no wave had a conflict, or when the folder could not be made. Core never removes it: the host removes
   * it once it has read it, or keeps it with the run's outputs. At the default `parentDirectory`, the operating
   * system's temporary directory, a reboot or the end of a container clears it; to keep the versions, a host sets
   * `parentDirectory` to a directory that outlives the run. When an open conflict's version was saved, the final answer
   * names this folder right after the conflicted paths, and calls it temporary at the default location.
   */
  readonly conflictsDirectory?: string;
}

/** One entry of a snapshot. A socket, a pipe or a device is left out. */
export type SocietyWorkDirectorySnapshotEntry =
  | { readonly kind: "file"; readonly sha256: string; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string }
  | { readonly kind: "directory" };

/** A wave-start snapshot of a work directory: each entry by relative path, and where the skipped entries are. */
export interface SocietyWorkDirectorySnapshot {
  /** The work directory. */
  readonly root: string;
  /** Each entry, a directory before its contents. */
  readonly entries: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  /** The relative paths of the skipped entries found. */
  readonly skipped: readonly string[];
  /**
   * In a git repository: each shared ref (under `refs/heads`, `refs/tags` and `refs/stash`) and the object it names,
   * at the wave's start. Absent outside a repository.
   */
  readonly refs?: ReadonlyMap<string, string>;
}

/** {@link SocietyMemberWorkDirectoryOptions} with every default filled in. */
export interface ResolvedSocietyMemberWorkDirectoryOptions {
  /** Where copies are made. */
  readonly parentDirectory: string;
  /** The names never copied, compared or merged. */
  readonly skipNames: ReadonlySet<string>;
  /** The tool caches never copied, compared or merged. */
  readonly ignoreNames: ReadonlySet<string>;
  /** Whether a copy links its skipped entries. */
  readonly linkSkipped: boolean;
  /** The byte limit at a wave's start. */
  readonly maxBytes: number;
  /** The file limit at a wave's start. */
  readonly maxFiles: number;
}

/** The default `skipNames`. */
const DEFAULT_SKIP_NAMES: readonly string[] = Object.freeze([".git", "node_modules"]);
/** The default `ignoreNames`. */
const DEFAULT_IGNORE_NAMES: readonly string[] = Object.freeze(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
/** The most bytes of a merged file read to look for its copy's own path. */
const COPY_PATH_SCAN_MAX_BYTES = 1_048_576;
/** How long one `git` command may run. */
const GIT_TIMEOUT_MS = 120_000;
/** The refs every worktree of a repository shares and a member can make or move: branches, tags and the stash. */
const SHARED_REF_PATTERNS: readonly string[] = Object.freeze(["refs/heads", "refs/tags", "refs/stash"]);
/** Git's variables that would point a command at another repository; they are left out of its environment. */
const GIT_LOCATION_VARIABLES: ReadonlySet<string> = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
]);
const DEFAULT_MAX_BYTES = 268_435_456;
const DEFAULT_MAX_FILES = 20_000;

/**
 * Fills in the defaults of {@link SocietyMemberWorkDirectoryOptions}.
 *
 * @throws TypeError - When `parentDirectory` is not a non-empty string, or `skipNames` or `ignoreNames` is not a list
 * of names.
 * @throws RangeError - When `maxBytes` or `maxFiles` is not a positive whole number.
 */
export function resolveSocietyMemberWorkDirectoryOptions(
  options: SocietyMemberWorkDirectoryOptions | undefined,
): ResolvedSocietyMemberWorkDirectoryOptions {
  const parentDirectory = options?.parentDirectory ?? tmpdir();
  if (typeof parentDirectory !== "string" || parentDirectory.length === 0) {
    throw new TypeError("memberWorkDirectories.parentDirectory must be a non-empty path.");
  }
  const skipNames = options?.skipNames ?? DEFAULT_SKIP_NAMES;
  const ignoreNames = options?.ignoreNames ?? DEFAULT_IGNORE_NAMES;
  for (const [name, list] of [["skipNames", skipNames], ["ignoreNames", ignoreNames]] as const) {
    if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string" || entry.length === 0 || entry.includes("/"))) {
      throw new TypeError(`memberWorkDirectories.${name} must be a list of entry names (no "/").`);
    }
  }
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  for (const [name, value] of [["maxBytes", maxBytes], ["maxFiles", maxFiles]] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`memberWorkDirectories.${name} must be a positive whole number, got ${String(value)}.`);
    }
  }
  return {
    parentDirectory,
    skipNames: new Set(skipNames),
    ignoreNames: new Set(ignoreNames),
    linkSkipped: options?.linkSkipped !== false,
    maxBytes,
    maxFiles,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Runs `git -C cwd ...args` with hooks off and without the caller's repository variables. Resolves its standard
 * output; rejects with git's first line of error text. Git fetches nothing: a project can name the program for it.
 */
async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  // Of these calls, only the two that write the index or a ref run hooks.
  const runsHooks = args[0] === "read-tree" || args[1] === "add";
  return runGitAsGiven(cwd, runsHooks ? [...await withoutNamedHooks(cwd), ...args] : args);
}

/**
 * The options that switch off the hooks named in git's settings (git 2.54 and later), which `core.hooksPath` does not
 * cover: those at `root`, and those a settings file adds under a condition, which a worktree about to be made may meet.
 */
async function withoutNamedHooks(root: string): Promise<string[]> {
  const hooks = new Set<string>();
  const seen = new Set<string>();
  const ask = async (...args: string[]): Promise<string[]> => (await runGitAsGiven(root, ["config", "--null", ...args]).catch((error: Error) => {
    if ((error.cause as { readonly code?: unknown }).code === 1) return ""; // No such setting.
    throw error;
  })).split("\0");
  const add = (settings: readonly string[]): void => {
    for (const setting of settings) {
      const name = /^hook\.(.*)\.command$/su.exec(setting.split("\n", 1)[0]!)?.[1];
      // `-c` splits at the first "=".
      if (name?.includes("=") === true) throw new Error("a hook named in the git settings cannot be switched off");
      if (name !== undefined) hooks.add(name);
    }
  };
  const readFileAndIncluded = async (file: string): Promise<void> => {
    if (seen.has(file)) return;
    seen.add(file);
    add(await ask("--file", file, "--list"));
    for (const setting of await ask("--file", file, "--type=path", "--get-regexp", "^include(if\\..*)?\\.path$")) {
      const included = resolvePath(dirname(file), setting.slice(setting.indexOf("\n") + 1));
      if (setting !== "" && await lstatIfPresent(included) !== undefined) await readFileAndIncluded(included);
    }
  };
  const settings = await ask("--show-origin", "--get-regexp", "^(hook|includeif)\\.");
  add(settings.filter((_field, index) => index % 2 === 1));
  for (const [index, setting] of settings.entries()) {
    const origin = settings[index - 1];
    if (index % 2 === 1 && setting.startsWith("includeif.") && origin?.startsWith("file:") === true)
      await readFileAndIncluded(resolvePath(root, origin.slice("file:".length)));
  }
  return [...hooks].flatMap((name) => ["-c", `hook.${name}.enabled=false`]);
}

/** No hooks: a path below a file. On Windows Git LFS takes `/dev/null` for a folder of the project, and puts its hooks there. */
const NO_HOOKS = `core.hooksPath=${process.platform === "win32" ? `${process.env.SystemRoot ?? "C:/Windows"}/System32/cmd.exe/none`.replaceAll("\\", "/") : "/dev/null"}`;

function runGitAsGiven(cwd: string, args: readonly string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_VARIABLES.has(key)));
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, "-c", NO_HOOKS, ...args],
      { env: { ...env, GIT_ALLOW_PROTOCOL: "none" }, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(String(stdout));
          return;
        }
        const detail = String(stderr).trim().split("\n")[0] ?? "";
        reject(new Error(`git ${args.slice(0, 2).join(" ")} failed: ${detail.length > 0 ? detail : error.message}`, { cause: error }));
      });
  });
}

/** The shared refs of the repository at `root` (see `SHARED_REF_PATTERNS`), each with the object it names. */
async function readSharedRefs(root: string): Promise<Map<string, string>> {
  const listing = await runGit(root, ["for-each-ref", "--format=%(objectname) %(refname)", ...SHARED_REF_PATTERNS]);
  const refs = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) refs.set(line.slice(space + 1).trim(), line.slice(0, space));
  }
  return refs;
}

/** The last part of a relative path. */
function entryName(relative: string): string {
  return relative.slice(relative.lastIndexOf("/") + 1);
}

/** The absolute path of a relative snapshot path under `root`. */
function under(root: string, relative: string): string {
  return join(root, ...relative.split("/"));
}

/** The error codes of a path that no longer is the regular file that was seen there. */
const NOT_THAT_FILE: ReadonlySet<string> = new Set(["ELOOP", "EMLINK", "ENOENT", "ENOTDIR", "ENXIO", "EISDIR"]);

/**
 * Opens the regular file at `path` with its size; undefined when something else, or nothing, is there now. A symbolic
 * link is not followed, and a pipe is not waited for. A caller reads the file through this one handle and never past
 * the size, so what happens at the path later does not matter.
 */
async function openRegularFile(path: string): Promise<{ readonly handle: FileHandle; readonly size: number } | undefined> {
  let handle: FileHandle;
  try {
    // Windows has neither flag; the second look below finds a link there.
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (NOT_THAT_FILE.has(errorCode(error) ?? "")) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    const regular = info.isFile() && (fsConstants.O_NOFOLLOW !== undefined || (await lstatIfPresent(path))?.isFile() === true);
    if (regular) return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return undefined;
}

/** The most bytes of a file held at once while it is read. */
const READ_BYTES = 262_144;
/** The first `size` bytes of an open file, in order; fewer when it ends sooner. A chunk is valid until the next one. */
async function* bytesOf(handle: FileHandle, size: number): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(Math.min(size, READ_BYTES));
  for (let position = 0; position < size;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** A regular file's sha256, and how many bytes that covers. */
async function readFileHash(path: string): Promise<{ readonly sha256: string; readonly size: number }> {
  const opened = await openRegularFile(path);
  if (opened === undefined) throw new Error("a file was replaced while it was read");
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of bytesOf(opened.handle, opened.size)) {
      hash.update(chunk);
      size += chunk.length;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await opened.handle.close();
  }
}

/** `lstat`, or undefined when nothing is at `path` (or a parent of it is not a directory). */
async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Reads one entry without following a symbolic link; undefined when there is none (or it is a socket, pipe or device). */
async function readEntry(path: string): Promise<SocietyWorkDirectorySnapshotEntry | undefined> {
  const info = await lstatIfPresent(path);
  if (info === undefined) return undefined;
  if (info.isSymbolicLink()) return { kind: "symlink", target: await readlink(path) };
  if (info.isDirectory()) return { kind: "directory" };
  if (info.isFile()) return { kind: "file", sha256: (await readFileHash(path)).sha256, mode: info.mode & 0o777 };
  return undefined;
}

function sameEntry(left: SocietyWorkDirectorySnapshotEntry | undefined, right: SocietyWorkDirectorySnapshotEntry | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === "file") return right.kind === "file" && left.sha256 === right.sha256 && left.mode === right.mode;
  if (left.kind === "symlink") return right.kind === "symlink" && left.target === right.target;
  return right.kind === "directory";
}

/**
 * Walks `root` without following symbolic links, leaving out `ignoreNames` and listing `skipNames` as skipped. With
 * `limits`, stops with an error once the regular files pass either limit, before any is read; then hashes them.
 * `sizes` has the bytes read of each file, and `gone` each path that was listed and then not there.
 */
async function walk(
  root: string,
  names: Pick<ResolvedSocietyMemberWorkDirectoryOptions, "skipNames" | "ignoreNames">,
  limits?: { readonly maxBytes: number; readonly maxFiles: number },
): Promise<{ readonly entries: Map<string, SocietyWorkDirectorySnapshotEntry>; readonly skipped: string[]; readonly sizes: Map<string, number>; readonly gone: string[] }> {
  const entries = new Map<string, SocietyWorkDirectorySnapshotEntry>();
  const skipped: string[] = [];
  let files = 0;
  let bytes = 0;
  const gone: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const listing = prefix.length === 0 ? await readdir(directory) : await unlessGone(readdir(directory));
    if (listing === undefined) gone.push(prefix);
    for (const name of (listing ?? []).sort()) {
      const relative = prefix.length === 0 ? name : `${prefix}/${name}`;
      if (names.ignoreNames.has(name)) continue;
      if (names.skipNames.has(name)) {
        skipped.push(relative);
        continue;
      }
      const path = join(directory, name);
      const info = await lstatIfPresent(path);
      const target = info?.isSymbolicLink() === true ? await unlessGone(readlink(path)) : undefined;
      if (info === undefined || (info.isSymbolicLink() && target === undefined)) {
        gone.push(relative); // It was there when its directory was listed, and is not now: not there.
      } else if (target !== undefined) {
        entries.set(relative, { kind: "symlink", target });
      } else if (info.isDirectory()) {
        entries.set(relative, { kind: "directory" });
        await visit(path, relative);
      } else if (info.isFile()) {
        files += 1;
        bytes += info.size;
        if (limits !== undefined && files > limits.maxFiles) {
          throw new Error(`the work directory holds more than maxFiles (${limits.maxFiles}) files`);
        }
        if (limits !== undefined && bytes > limits.maxBytes) {
          throw new Error(`the work directory holds more than maxBytes (${limits.maxBytes}) bytes of files`);
        }
        entries.set(relative, { kind: "file", sha256: "", mode: info.mode & 0o777 }); // Hashed once all are listed.
      }
    }
  };
  await visit(root, "");
  return { entries, skipped, sizes: await hashWalkedFiles(root, entries, gone), gone };
}

/**
 * What `relative` under `root` holds now, read as a snapshot reads it, without following a symbolic link: a file by
 * its sha256 and mode, a link by its target, a directory as such; undefined when nothing is there.
 *
 * @throws Error - When it cannot be read.
 */
export async function readSocietyWorkDirectoryPath(
  root: string,
  relative: string,
): Promise<SocietyWorkDirectorySnapshotEntry | undefined> {
  return readEntry(under(root, relative));
}

/** Whether two readings of one directory found the same entries, and the same skipped ones. */
function sameWalk(left: Pick<SocietyWorkDirectorySnapshot, "entries" | "skipped">, right: Pick<SocietyWorkDirectorySnapshot, "entries" | "skipped">): boolean {
  return left.entries.size === right.entries.size && left.skipped.length === right.skipped.length
    && left.skipped.every((relative, index) => relative === right.skipped[index])
    && [...left.entries].every(([relative, entry]) => sameEntry(entry, right.entries.get(relative)));
}

/** Whether two snapshot entries hold the same thing (undefined: nothing is there). */
export function sameSocietyWorkDirectoryEntry(
  left: SocietyWorkDirectorySnapshotEntry | undefined,
  right: SocietyWorkDirectorySnapshotEntry | undefined,
): boolean {
  return sameEntry(left, right);
}

/**
 * Snapshots a work directory at a wave's start; in a git repository, its shared refs too.
 *
 * @throws Error - When `root` is not a directory, when it is over `maxBytes` or `maxFiles`, when it cannot be read,
 * or, in a git repository, when git cannot list its refs.
 */
export async function snapshotSocietyWorkDirectory(
  root: string,
  options: ResolvedSocietyMemberWorkDirectoryOptions,
): Promise<SocietyWorkDirectorySnapshot> {
  if (!(await stat(root)).isDirectory()) throw new Error(`the work directory ${root} is not a directory`);
  const { entries, skipped } = await walk(root, options, options);
  // Every worktree shares these refs: what they are now, to name each one a member makes or moves during the wave.
  const refs = skipped.includes(".git") ? await readSharedRefs(root) : undefined;
  return { root, entries, skipped, ...(refs !== undefined ? { refs } : {}) };
}

/** One member's copy of the work directory. */
export interface SocietyWorkDirectoryCopy {
  /** The copy's path. */
  readonly path: string;
  /**
   * What the copy was given under a skipped name, by relative path: a link to the work directory's entry, or the
   * worktree's own `.git`. Anything else under a skipped name in the copy is the member's own and is not merged.
   */
  readonly given: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>;
  /** Set when the copy is a git worktree: the repository it belongs to (the work directory) and the HEAD it started at. */
  readonly worktree?: { readonly repository: string; readonly head: string };
  /** The bytes of the regular files copied into it (see `SocietyWorkDirectoryMerge.copyBytes`). Set on every copy made. */
  readonly copyBytes?: number;
  /** The milliseconds it took to make (see `SocietyWorkDirectoryMerge.copyMs`). Set on every copy made. */
  readonly copyMs?: number;
}

/**
 * Removes a member's copy, and its git worktree when it is one, read-only folders in it included. Never throws: a copy
 * that cannot be removed is left behind, and a worktree git cannot remove is pruned once its folder is gone.
 */
export async function removeSocietyWorkDirectoryCopy(copy: SocietyWorkDirectoryCopy): Promise<void> {
  const ignore = (): void => undefined;
  if (copy.worktree !== undefined) {
    await runGit(copy.worktree.repository, ["worktree", "remove", "--force", copy.path]).then(ignore, ignore);
  }
  const remove = (): Promise<void> => rm(copy.path, { recursive: true, force: true, maxRetries: 2 });
  try {
    // A read-only folder a member made keeps what is in it until it can be written again.
    await remove().catch(() => makeFoldersWritable(copy.path).then(remove));
  } catch {
    // A copy left on disk loses no work: its changes were merged or saved first.
  }
  if (copy.worktree !== undefined) await runGit(copy.worktree.repository, ["worktree", "prune"]).then(ignore, ignore);
}

/** Lets their owner change `directory` and every folder in it. A symbolic link is never followed. */
async function makeFoldersWritable(directory: string): Promise<void> {
  const info = await lstatIfPresent(directory);
  if (info?.isDirectory() !== true) return;
  await chmod(directory, (info.mode & 0o777) | 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeFoldersWritable(join(directory, entry.name));
  }
}

/**
 * Makes one member's copy of the snapshotted work directory under `parentDirectory`: in a git repository a detached
 * worktree at HEAD (see the module comment); then its directories, its regular files (cloned where the file system
 * can, else copied) with their modes, its symbolic links as links, and, with `linkSkipped`, a link to each skipped
 * entry other than `.git`.
 *
 * @param now - The clock `copyMs` is read from, in milliseconds. Default `Date.now`; `runSociety` passes its `clock`.
 * @returns The copy, with the bytes of the regular files copied into it and the milliseconds it took to make.
 * @throws Error - When the copy cannot be made (a worktree included); a partial copy is removed first.
 */
export async function createSocietyWorkDirectoryCopy(
  snapshot: SocietyWorkDirectorySnapshot,
  options: ResolvedSocietyMemberWorkDirectoryOptions,
  now: () => number = Date.now,
): Promise<SocietyWorkDirectoryCopy> {
  const startedAt = now();
  const path = await mkdtemp(join(options.parentDirectory, "omega-society-copy-"));
  const given = new Map<string, SocietyWorkDirectorySnapshotEntry>();
  const repository = snapshot.skipped.includes(".git") ? snapshot.root : undefined;
  let head = "";
  let copyBytes = 0;
  try {
    if (repository !== undefined) {
      // Its own index and HEAD: a worktree with nothing checked out, filled below with the work directory's files.
      await runGit(repository, ["worktree", "add", "--detach", "--no-checkout", path, "HEAD"]);
      head = (await runGit(path, ["rev-parse", "HEAD"])).trim();
      const dotGit = await readEntry(join(path, ".git"));
      if (dotGit !== undefined) given.set(".git", dotGit);
    }
    // Its directories first, one at a time in snapshot order (a directory comes before what it holds), so each one
    // exists before anything is put in it.
    for (const [relative, entry] of snapshot.entries) {
      if (entry.kind === "directory") await mkdir(under(path, relative));
    }
    // Then its links and files, a few at a time (see `fillSocietyWorkDirectoryCopy` at the end of this file). The
    // members' copies are still made one after another, so `copyMs` is still this copy's own time. On a failure no
    // more are started, and every one already started has settled before the error comes out here: the catch below
    // removes a copy nothing is still writing into.
    copyBytes = await fillSocietyWorkDirectoryCopy(snapshot, path);
    // Every entry of the snapshot is now in the copy: its directories, its links as links, and its regular files
    // with their modes. `copyBytes` is the files' sizes as copied, cloned or not: what this member's copy cost in
    // bytes.
    // The index from HEAD, so `git status` in the copy shows the work directory's own changes; the files stay as copied.
    if (repository !== undefined) await runGit(path, ["read-tree", "HEAD"]);
    if (options.linkSkipped) {
      for (const relative of snapshot.skipped) {
        if (entryName(relative) === ".git") continue;
        const target = under(snapshot.root, relative);
        await symlink(target, under(path, relative));
        given.set(relative, { kind: "symlink", target });
      }
    }
    return {
      path,
      given,
      ...(repository !== undefined ? { worktree: { repository, head } } : {}),
      copyBytes,
      copyMs: Math.max(0, now() - startedAt),
    };
  } catch (error) {
    await removeSocietyWorkDirectoryCopy({ path, given, ...(repository !== undefined ? { worktree: { repository, head } } : {}) });
    throw error;
  }
}

/** One member's copy to merge after its wave. */
export interface SocietyWorkDirectoryCopyToMerge {
  /** The subtask the copy was made for. */
  readonly subtaskId: string;
  /** The member that worked in it. */
  readonly memberId: string;
  /** The copy. */
  readonly copy: SocietyWorkDirectoryCopy;
  /** Set to leave the copy unmerged, with why. */
  readonly notMerged?: string;
  /** What the copy held when its changes were shown for approval: a copy that holds anything else is not merged. */
  readonly expected?: SocietyWorkDirectorySnapshot;
}

/** The commits a member made in its worktree copy, newest first (at most 100); empty when none, or when git cannot say. */
async function memberCommits(copy: SocietyWorkDirectoryCopy): Promise<string[]> {
  if (copy.worktree === undefined || copy.worktree.head.length === 0) return [];
  return runGit(copy.path, ["rev-list", "--max-count=100", `${copy.worktree.head}..HEAD`]).then(
    (listing) => listing.split("\n").map((line) => line.trim()).filter((line) => line.length > 0),
    () => [],
  );
}

/**
 * The shared refs made, moved or deleted since the wave's start (`before`), by the index in `copies` of each member
 * whose record names them: the member whose worktree has the branch checked out, else the members whose commits
 * (`commits`, by the same index) it points at, else every member of the wave. Empty when git cannot list the refs now.
 */
async function sharedRefChangesByMember(
  root: string,
  before: ReadonlyMap<string, string>,
  copies: readonly SocietyWorkDirectoryCopyToMerge[],
  commits: ReadonlyMap<number, readonly string[]>,
): Promise<Map<number, SocietyWorkDirectoryRefChange[]>> {
  const byMember = new Map<number, SocietyWorkDirectoryRefChange[]>();
  const now = await readSharedRefs(root).then((listed) => listed, () => undefined);
  if (now === undefined) return byMember;
  const changedRefs = [...new Set([...before.keys(), ...now.keys()])]
    .filter((ref) => before.get(ref) !== now.get(ref)).sort();
  if (changedRefs.length === 0) return byMember;
  // The branch each member's worktree has checked out; none while its HEAD is detached, as it was given.
  const checkedOut: (string | undefined)[] = [];
  for (const entry of copies) {
    checkedOut.push(entry.copy.worktree === undefined
      ? undefined
      : await runGit(entry.copy.path, ["symbolic-ref", "-q", "HEAD"]).then((name) => name.trim(), () => undefined));
  }
  const everyMember = copies.map((_entry, member) => member);
  for (const ref of changedRefs) {
    const from = before.get(ref);
    const to = now.get(ref);
    let attribution: SocietyWorkDirectoryRefChange["attribution"] = "checked-out";
    let members = everyMember.filter((member) => checkedOut[member] === ref);
    if (members.length === 0 && to !== undefined) {
      attribution = "commit";
      members = everyMember.filter((member) => (commits.get(member) ?? []).includes(to));
    }
    if (members.length === 0) {
      attribution = "unattributed";
      members = everyMember;
    }
    const record: SocietyWorkDirectoryRefChange = {
      ref,
      change: from === undefined ? "created" : to === undefined ? "deleted" : "moved",
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      attribution,
    };
    for (const member of members) {
      const list = byMember.get(member) ?? [];
      list.push(record);
      byMember.set(member, list);
    }
  }
  return byMember;
}

/** The paths a file in `copy` must not hold: the copy's path as given and as resolved. */
async function copyPathNeedles(copy: string): Promise<string[]> {
  const resolved = await realpath(copy);
  return resolved === copy ? [copy] : [copy, resolved];
}

/** Whether a member's version of a path holds its copy's own path (a file is read, from `source`, up to the scan limit). */
async function holdsCopyPath({ after, size }: MemberChange, source: FileHandle | undefined, needles: readonly string[]): Promise<boolean> {
  if (after?.kind === "symlink") return needles.some((needle) => after.target.includes(needle));
  if (source === undefined || size > COPY_PATH_SCAN_MAX_BYTES) return false;
  const chunks: Buffer[] = [];
  for await (const chunk of bytesOf(source, size)) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  return needles.some((needle) => bytes.includes(Buffer.from(needle)));
}

/** The nearest path above `relative` that is in `held`, if any. */
function heldAncestor(relative: string, held: ReadonlySet<string>): string | undefined {
  const parts = relative.split("/");
  for (let index = parts.length - 1; index >= 1; index--) {
    const ancestor = parts.slice(0, index).join("/");
    if (held.has(ancestor)) return ancestor;
  }
  return undefined;
}

interface MemberChange {
  readonly member: number;
  readonly change: SocietyWorkDirectoryChange["change"];
  readonly after: SocietyWorkDirectorySnapshotEntry | undefined;
  /** The bytes of `after` when it is a file, as it was listed; else 0. */
  readonly size: number;
}

const COPY_CHANGED = "the copy changed while its changes were brought in, so this version was not";

/**
 * Opens a member's file once, for everything the merge reads from it: what is at the path need not stay what was
 * listed.
 *
 * @throws Error - When it is not a regular file of the listed `size`, or cannot be opened.
 */
async function openListedFile(path: string, size: number): Promise<FileHandle> {
  const opened = await openRegularFile(path).catch((error: unknown) => {
    throw new Error(`the member's version could not be read: ${systemReason(error)}`);
  });
  if (opened === undefined) throw new Error(COPY_CHANGED);
  if (opened.size === size) return opened.handle;
  await opened.handle.close();
  throw new Error(COPY_CHANGED);
}

/** Writes the first `size` bytes of `source` to a new file at `path`. */
async function writeNewFile(source: FileHandle, size: number, path: string): Promise<void> {
  const target = await open(path, "wx", 0o600);
  try {
    for await (const chunk of bytesOf(source, size)) await target.writeFile(chunk);
  } finally {
    await target.close();
  }
}

/**
 * Makes sure every parent of `relative` under `root` is a real directory: with `create`, a missing one is made;
 * without it, a missing one returns false (there is nothing to delete). A parent that is a symbolic link or a file
 * refuses the path, so nothing is ever written or deleted through a link.
 */
export async function ensureRealParents(root: string, relative: string, create: boolean): Promise<boolean> {
  const parts = relative.split("/");
  for (let index = 1; index < parts.length; index++) {
    const path = join(root, ...parts.slice(0, index));
    const info = await lstatIfPresent(path);
    if (info === undefined) {
      if (!create) return false;
      await mkdir(path);
    } else if (!info.isDirectory()) {
      throw new Error(`${parts.slice(0, index).join("/")} is not a directory in the work directory`);
    }
  }
  return true;
}

/** Why a file-system call failed, in the system's own words and without the paths it names; other errors as they are. */
function systemReason(error: unknown): string {
  const errno = (error as { readonly errno?: unknown } | null)?.errno;
  return (typeof errno === "number" ? getSystemErrorMap().get(errno)?.[1] : undefined) ?? errorMessage(error);
}

/**
 * Throws when the work directory's own permissions refuse a change of `relative`: a folder that cannot be written, or
 * a file that cannot be and that the change would write (a rename alone would replace a read-only file).
 */
async function refuseUnwritable(root: string, relative: string, before: SocietyWorkDirectorySnapshotEntry | undefined,
  after: SocietyWorkDirectorySnapshotEntry | undefined): Promise<void> {
  const cannotWrite = (what: string) => (error: unknown): never => {
    throw new Error(`${what} cannot be written: ${systemReason(error)}`);
  };
  let folder = root;
  for (const part of relative.split("/").slice(0, -1)) {
    const next = join(folder, part);
    if ((await lstatIfPresent(next))?.isDirectory() !== true) break;
    folder = next;
  }
  await access(folder, fsConstants.W_OK).catch(cannotWrite("its folder in the work directory"));
  if (before?.kind === "file" && after?.kind === "file") {
    await access(under(root, relative), fsConstants.W_OK).catch(cannotWrite("the file in the work directory"));
  }
}

function temporaryBeside(path: string): string {
  return join(dirname(path), `.omega-apply-${randomBytes(8).toString("hex")}`);
}

/**
 * Renames `temporary` to `destination`, where a file or an empty folder that a rename cannot replace is: that is moved
 * aside first, put back when the rename fails, and removed after it. The error names it when it is left aside.
 */
async function renameOverOtherKind(temporary: string, destination: string, folder: boolean): Promise<void> {
  if (folder && (await readdir(destination)).length > 0) throw new Error("directory not empty");
  const aside = temporaryBeside(destination);
  await rename(destination, aside);
  try {
    await rename(temporary, destination);
  } catch (error) {
    try {
      if ((await lstatIfPresent(destination)) !== undefined) throw new Error("something else is there now");
      await rename(aside, destination);
    } catch {
      throw new Error(`${systemReason(error)}; what was there could not be put back and is kept as ${basename(aside)} in the same folder`);
    }
    throw error;
  }
  await (folder ? rmdir(aside) : unlink(aside)).catch((error: unknown) => {
    throw new Error(`the new version is in place, but what it replaced could not be removed and is left as ${basename(aside)} in the same folder: ${systemReason(error)}`);
  });
}

/**
 * Brings one member's version of `relative` (a file from its open `source`) into the work directory, which holds
 * `before` there. The new version is made under a temporary name in the same directory, a file is checked against the
 * sha256 it was read with, and only then is it renamed into place: until that rename the work directory keeps what it
 * had. No rename puts a folder over a file, or a file over a folder, so there the old one is moved aside, and put back
 * when the rename fails (or kept aside and named, when it cannot be). A process killed between those two steps leaves
 * nothing at the path, and both the old and the new one beside it under temporary names.
 */
async function applyChange(root: string, relative: string, change: MemberChange, source: FileHandle | undefined,
  before: SocietyWorkDirectorySnapshotEntry | undefined): Promise<void> {
  const destination = under(root, relative);
  const after = change.after;
  if (after === undefined) {
    if (!(await ensureRealParents(root, relative, false))) return;
    const current = await readEntry(destination);
    if (current === undefined) return;
    if (current.kind === "directory") {
      // A directory is removed only once it is empty: a held-back path in it, or a skipped entry, keeps it.
      try {
        await rmdir(destination);
      } catch (error) {
        if (errorCode(error) !== "ENOTEMPTY" && errorCode(error) !== "EEXIST") throw error;
        throw new Error("it still holds entries that were not deleted, so it was kept");
      }
      return;
    }
    await unlink(destination);
    return;
  }
  await ensureRealParents(root, relative, true);
  await refuseUnwritable(root, relative, before, after);
  const temporary = temporaryBeside(destination);
  try {
    try {
      if (after.kind === "directory") await mkdir(temporary);
      else if (after.kind === "symlink") await symlink(after.target, temporary);
      else if (source !== undefined) {
        await writeNewFile(source, change.size, temporary);
        await chmod(temporary, after.mode);
      }
    } catch (error) {
      throw new Error(`the new version could not be written to its folder: ${systemReason(error)}`);
    }
    if (after.kind === "file" && (await readFileHash(temporary)).sha256 !== after.sha256) throw new Error(COPY_CHANGED);
    const current = await readEntry(destination);
    if (!sameEntry(current, before)) throw new Error("it changed in the work directory while the new version was written");
    // Its folder must still be the project's own when the file goes in.
    if (!(await ensureRealParents(root, relative, false))) throw new Error("its folder is gone");
    const folder = current?.kind === "directory";
    if (current !== undefined && folder !== (after.kind === "directory")) await renameOverOtherKind(temporary, destination, folder);
    else await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/** Saves one member's version of a conflicted path under `directory`; undefined when there is nothing to save. */
async function saveVersion(directory: string, waveIndex: number, subtaskId: string, copy: string, relative: string,
  { after, size }: MemberChange): Promise<string | undefined> {
  if (after === undefined || after.kind === "directory") return undefined;
  const destination = join(directory, `wave-${waveIndex}`, encodeURIComponent(subtaskId), ...relative.split("/"));
  try {
    await mkdir(dirname(destination), { recursive: true });
    if (after.kind === "symlink") {
      await symlink(after.target, destination);
      return destination;
    }
    const source = await openListedFile(under(copy, relative), size);
    try {
      await rm(destination, { force: true });
      await writeNewFile(source, size, destination);
    } finally {
      await source.close();
    }
    await chmod(destination, after.mode);
    if ((await readFileHash(destination)).sha256 !== after.sha256) throw new Error(COPY_CHANGED);
    return destination;
  } catch {
    if (after.kind === "file") await rm(destination, { force: true }).catch(() => undefined);
    // The conflict is still recorded with the member and its sha256; only the saved copy is missing.
    return undefined;
  }
}

function depth(relative: string): number {
  return relative.split("/").length;
}

/**
 * Merges a wave's member copies into the work directory; see the module comment. Never throws for one path: a path
 * that cannot be brought in is listed in its member's `failed`. `conflictsDirectory` is the run's directory for saved
 * versions when an earlier wave made one. `now` is the clock each record's `mergeMs` is read from, in milliseconds
 * (default `Date.now`; `runSociety` passes its `clock`); each record also carries its copy's `copyBytes` and `copyMs`.
 * With `dryRun` nothing is written and no version is saved: the records say what the merge would bring in, hold back
 * and fail on, as far as the paths and their permissions tell (a full disk shows only in the merge itself).
 *
 * @returns The merge record of each copy (in the order given), the wave's conflicts (by path), and the directory the
 * saved versions are in (made on the first conflict).
 */
export async function mergeSocietyWorkDirectoryCopies(input: {
  readonly snapshot: SocietyWorkDirectorySnapshot;
  readonly copies: readonly SocietyWorkDirectoryCopyToMerge[];
  readonly waveIndex: number;
  readonly options: ResolvedSocietyMemberWorkDirectoryOptions;
  readonly conflictsDirectory?: string;
  readonly now?: () => number;
  readonly dryRun?: boolean;
}): Promise<{
  readonly merges: SocietyWorkDirectoryMerge[];
  readonly conflicts: SocietyWorkDirectoryConflict[];
  readonly conflictsDirectory?: string;
}> {
  const { snapshot, copies, waveIndex, options } = input;
  const root = snapshot.root;
  const clock = input.now ?? Date.now;
  // The time the merge spends on each member's copy (`mergeMs`), by the member's index in `copies`.
  const spentMs = new Map<number, number>();
  const spend = (member: number, since: number): void => {
    spentMs.set(member, (spentMs.get(member) ?? 0) + Math.max(0, clock() - since));
  };
  // Own option only: an inherited one must not turn an apply into a dry run.
  const dryRun = Object.hasOwn(input, "dryRun") && input.dryRun === true;
  const notMerged = new Map<number, string>();
  const byPath = new Map<string, MemberChange[]>();
  const merged = new Map<number, SocietyWorkDirectoryChange[]>();
  const conflicted = new Map<number, string[]>();
  const failed = new Map<number, SocietyWorkDirectoryMergeFailure[]>();
  const commits = new Map<number, string[]>();
  const needles = new Map<number, string[]>();
  const conflicts: SocietyWorkDirectoryConflict[] = [];
  /** The members whose copy holds work that is neither merged nor saved: the caller leaves these copies where they are. */
  const keep = new Set<number>();
  /** By member, the paths of its copy that went away while the copy was read or brought in. */
  const wentAway = new Map<number, string[]>();
  const push = <T>(map: Map<number, T[]>, member: number, value: T): void => {
    const list = map.get(member) ?? [];
    list.push(value);
    map.set(member, list);
  };
  for (const [member, copy] of copies.entries()) {
    if (copy.notMerged !== undefined) {
      notMerged.set(member, copy.notMerged);
      if (await copyHoldsWork(copy.copy, snapshot, options)) keep.add(member);
      continue;
    }
    const readStartedAt = clock();
    let after: Map<string, SocietyWorkDirectorySnapshotEntry>;
    let sizes: Map<string, number>;
    try {
      const walked = await readCopy(copy.copy.path, options);
      if (copy.expected !== undefined && !sameWalk(walked, copy.expected)) {
        notMerged.set(member, "its copy changed after its changes were shown, so nothing from it was merged");
        keep.add(member);
        spend(member, readStartedAt);
        continue;
      }
      after = walked.entries;
      sizes = walked.sizes;
      for (const relative of walked.gone) push(wentAway, member, relative);
      // A skip-named entry the member made itself (not the link or the worktree .git it was given) is never merged.
      for (const relative of walked.skipped) {
        const given = copy.copy.given.get(relative);
        if (given !== undefined && sameEntry(await readEntry(under(copy.copy.path, relative)), given)) continue;
        const name = entryName(relative);
        push(failed, member, {
          path: relative,
          reason: `the member made this ${name} in its copy; entries named ${name} are never merged, so it was not brought in`, neverMerged: true,
        });
      }
      needles.set(member, await copyPathNeedles(copy.copy.path));
    } catch (error) {
      notMerged.set(member, `its copy could not be read, so nothing from it was merged: ${errorMessage(error)}`);
      if ((await lstatIfPresent(copy.copy.path).catch(() => true)) !== undefined) keep.add(member);
      spend(member, readStartedAt);
      continue;
    }
    const made = await memberCommits(copy.copy);
    if (made.length > 0) commits.set(member, made);
    for (const relative of new Set([...snapshot.entries.keys(), ...after.keys()])) {
      const before = snapshot.entries.get(relative);
      const now = after.get(relative);
      if (sameEntry(before, now)) continue;
      const change: SocietyWorkDirectoryChange["change"] = before === undefined ? "added" : now === undefined ? "deleted" : "changed";
      const changes = byPath.get(relative) ?? [];
      changes.push({ member, change, after: now, size: sizes.get(relative) ?? 0 });
      byPath.set(relative, changes);
    }
    spend(member, readStartedAt);
  }
  // Worktrees share the repository's refs: each one made, moved or deleted during the wave is named (module comment).
  const refChanges = snapshot.refs !== undefined
    ? await sharedRefChangesByMember(root, snapshot.refs, copies, commits)
    : new Map<number, SocietyWorkDirectoryRefChange[]>();

  const held: {
    readonly path: string;
    readonly changes: readonly MemberChange[];
    readonly taskDirectoryChanged: boolean;
    readonly underConflict?: string;
  }[] = [];
  const heldPaths = new Set<string>();
  const hold = (path: string, changes: readonly MemberChange[], taskDirectoryChanged: boolean, underConflict?: string): void => {
    held.push({ path, changes, taskDirectoryChanged, ...(underConflict !== undefined ? { underConflict } : {}) });
    heldPaths.add(path);
  };

  // Deletions first, deepest first; then additions and changes, shallowest first (a directory before its contents).
  const paths = [...byPath.keys()];
  const deletions = paths.filter((path) => byPath.get(path)!.every((change) => change.after === undefined))
    .sort((left, right) => depth(right) - depth(left) || (left < right ? 1 : left > right ? -1 : 0));
  const deleted = new Set(deletions);
  const writes = paths.filter((path) => !deleted.has(path))
    .sort((left, right) => depth(left) - depth(right) || (left < right ? -1 : left > right ? 1 : 0));
  // A path members changed differently is a conflict; found before anything is applied, so the paths under it are held too.
  const toApply: string[] = [];
  for (const path of [...deletions, ...writes]) {
    const changes = byPath.get(path)!;
    if (!changes.every((change) => sameEntry(change.after, changes[0]!.after))) hold(path, changes, false);
    else toApply.push(path);
  }
  let conflictsDirectory = input.conflictsDirectory;
  /** The folder of the saved versions, made when it is first needed. Without one the records name the members' copies. */
  const versionsFolder = async (): Promise<string | undefined> => conflictsDirectory
    ??= await mkdtemp(join(options.parentDirectory, "omega-society-conflicts-")).catch(() => undefined);
  /** Whether the file a member's copy held at `path` is not there any more; the copy is then looked at once more. */
  const isGone = async (member: number, path: string): Promise<boolean> => {
    if ((await lstatIfPresent(under(copies[member]!.copy.path, path)).catch(() => true)) !== undefined) return false;
    push(wentAway, member, path);
    return true;
  };
  /** Saves the version of `path` a member's copy holds; when that fails, the copy itself is kept. */
  const save = async (change: MemberChange, path: string): Promise<string | undefined> => {
    const { member, after } = change;
    if (dryRun || after === undefined || after.kind === "directory") return undefined;
    if (after.kind === "file" && await isGone(member, path)) return undefined;
    const { subtaskId, copy } = copies[member]!;
    const folder = await versionsFolder();
    const saved = folder !== undefined ? await saveVersion(folder, waveIndex, subtaskId, copy.path, path, change) : undefined;
    if (saved === undefined) keep.add(member);
    return saved;
  };
  const fail = async (changes: readonly MemberChange[], path: string, reason: string): Promise<void> => {
    for (const change of changes) {
      const savedPath = await save(change, path);
      push(failed, change.member, setLeftOutVersion({ path, reason, ...(savedPath !== undefined ? { savedPath } : {}) }, change.after));
    }
  };
  for (const path of toApply) {
    const changes = byPath.get(path)!;
    const first = changes[0]!;
    const ancestor = heldAncestor(path, heldPaths);
    if (ancestor !== undefined) {
      hold(path, changes, false, ancestor);
      continue;
    }
    // The time spent on this path is spent on the copy its version is taken from: the first member's (mergeMs).
    const applyStartedAt = clock();
    let source: FileHandle | undefined;
    try {
      // The work directory itself must still hold what it held at the wave's start.
      const current = await readEntry(under(root, path));
      if (!sameEntry(current, snapshot.entries.get(path))) {
        // The same change made there too leaves nothing to bring in.
        const there = sameEntry(current, first.after)
          && (current === undefined || (await ensureRealParents(root, path, false).catch(() => false)));
        if (there) for (const change of changes) push(merged, change.member, { path, change: change.change });
        else hold(path, changes, true);
        continue;
      }
      // A version that points into its member's copy would point nowhere once the copy is removed.
      const copy = copies[first.member]!.copy.path;
      if (first.after?.kind === "file") source = await openListedFile(under(copy, path), first.size);
      if (await holdsCopyPath(first, source, needles.get(first.member) ?? [copy])) {
        await fail(changes, path, `it holds the path of the member's copy (${copy}), which is removed after the merge, so it was not brought in`);
        continue;
      }
      if (dryRun) await refuseUnwritable(root, path, snapshot.entries.get(path), first.after);
      else await applyChange(root, path, first, source, snapshot.entries.get(path));
      for (const change of changes) push(merged, change.member, { path, change: change.change });
    } catch (error) {
      // A new file that went away since it was read is not there: nothing failed. What became of it is looked for below.
      if (first.after?.kind === "file" && source === undefined && first.change === "added" && changes.length === 1
        && await isGone(first.member, path)) continue;
      await fail(changes, path, systemReason(error));
    } finally {
      await source?.close();
      spend(first.member, applyStartedAt);
    }
  }

  for (const conflict of held.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    if (!dryRun) await versionsFolder();
    const members: SocietyWorkDirectoryConflictMember[] = [];
    for (const change of conflict.changes) {
      const copy = copies[change.member]!;
      const after = change.after;
      const sha256 = after?.kind === "file"
        ? after.sha256
        : after?.kind === "symlink" ? createHash("sha256").update(after.target).digest("hex") : undefined;
      const saveStartedAt = clock();
      const savedPath = await save(change, conflict.path);
      spend(change.member, saveStartedAt);
      members.push({
        memberId: copy.memberId,
        subtaskId: copy.subtaskId,
        change: change.change,
        ...(sha256 !== undefined ? { sha256 } : {}),
        ...(savedPath !== undefined ? { savedPath } : {}),
      });
      push(conflicted, change.member, conflict.path);
    }
    conflicts.push({
      waveIndex,
      path: conflict.path,
      members,
      ...(conflict.taskDirectoryChanged ? { taskDirectoryChanged: true as const } : {}),
      ...(conflict.underConflict !== undefined ? { underConflict: conflict.underConflict } : {}),
    });
  }

  // A file that went away may have been renamed: its new path is in no reading yet. What such a copy holds that was not
  // read is left out by name, and the copy is kept.
  if (!dryRun) for (const [member, paths] of wentAway) {
    const lookStartedAt = clock();
    const named = new Set([...(failed.get(member) ?? []).map((failure) => failure.path), ...(conflicted.get(member) ?? [])]);
    const leaveOut = (path: string, reason: string, entry?: SocietyWorkDirectorySnapshotEntry): void => {
      keep.add(member);
      if (named.has(path)) return;
      named.add(path);
      const failure = { path, reason };
      push(failed, member, entry !== undefined ? setLeftOutVersion(failure, entry) : failure);
    };
    try {
      const { entries, gone } = await readCopy(copies[member]!.copy.path, options);
      for (const [path, entry] of entries) {
        const change = byPath.get(path)?.find((candidate) => candidate.member === member);
        if (sameEntry(entry, change !== undefined ? change.after : snapshot.entries.get(path))) continue;
        leaveOut(path, "it was written after the member's copy was read, so it was not brought in", entry);
      }
      for (const path of gone) leaveOut(path, "it came or went each time the member's copy was read, so it was not brought in");
    } catch (error) {
      for (const path of paths) leaveOut(path, `it went away while the member's copy was read, and the copy could not be read again: ${systemReason(error)}`);
    }
    spend(member, lookStartedAt);
  }

  const byPathOrder = (left: { readonly path: string }, right: { readonly path: string }): number =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  const merges = copies.map((copy, member): SocietyWorkDirectoryMerge => {
    const memberFailed = failed.get(member);
    const reason = notMerged.get(member);
    const memberCommitList = commits.get(member);
    const memberRefChanges = refChanges.get(member);
    const memberMergeMs = spentMs.get(member);
    return {
      waveIndex,
      subtaskId: copy.subtaskId,
      memberId: copy.memberId,
      merged: (merged.get(member) ?? []).sort(byPathOrder),
      conflicted: (conflicted.get(member) ?? []).sort(),
      ...(memberFailed !== undefined ? { failed: memberFailed.sort(byPathOrder) } : {}),
      ...(reason !== undefined ? { notMerged: reason } : {}),
      ...(keep.has(member) ? { keptCopy: copy.copy.path } : {}),
      ...(memberCommitList !== undefined ? { commits: memberCommitList } : {}),
      ...(memberRefChanges !== undefined ? { refs: memberRefChanges } : {}),
      ...(copy.copy.copyBytes !== undefined ? { copyBytes: copy.copy.copyBytes } : {}),
      ...(copy.copy.copyMs !== undefined ? { copyMs: copy.copy.copyMs } : {}),
      // Absent for a copy left unmerged because its member did not stop in time: the merge never read it.
      ...(memberMergeMs !== undefined ? { mergeMs: memberMergeMs } : {}),
    };
  });
  return { merges, conflicts, ...(conflictsDirectory !== undefined ? { conflictsDirectory } : {}) };
}

/** Whether a member's work is missing after its merge: its copy was not merged, or a path of it was left out. */
export function societyMergeLeftWorkOut(merge: SocietyWorkDirectoryMerge): boolean {
  return merge.notMerged !== undefined
    || (merge.failed ?? []).some((failure) => failure.neverMerged !== true && failure.arrivedLater !== true);
}

/** The version each failed path left out, `entry` undefined for a deletion: with it the end of a run can tell whether the path has it after all. */
const leftOutVersions = new WeakMap<SocietyWorkDirectoryMergeFailure, { readonly entry: SocietyWorkDirectorySnapshotEntry | undefined }>();
export function readLeftOutVersion(failure: SocietyWorkDirectoryMergeFailure): { readonly entry: SocietyWorkDirectorySnapshotEntry | undefined } | undefined {
  return leftOutVersions.get(failure);
}
export function setLeftOutVersion(failure: SocietyWorkDirectoryMergeFailure, entry: SocietyWorkDirectorySnapshotEntry | undefined): SocietyWorkDirectoryMergeFailure {
  leftOutVersions.set(failure, { entry });
  return failure;
}

/**
 * A run's merges at its end, with `arrivedLater` on each left-out path that now holds exactly the version that was left
 * out. Any other later change to the path (an edit, another mode, a deletion, a rename) was made without that version,
 * so the member's work is still missing.
 */
export async function markArrivedSocietyPaths(root: string | undefined, merges: readonly SocietyWorkDirectoryMerge[]): Promise<readonly SocietyWorkDirectoryMerge[]> {
  if (root === undefined) return merges;
  const mark = async (failure: SocietyWorkDirectoryMergeFailure): Promise<SocietyWorkDirectoryMergeFailure> => {
    const version = leftOutVersions.get(failure);
    if (version === undefined) return failure;
    // A path that cannot be read has not arrived.
    const there = await readSocietyWorkDirectoryPath(root, failure.path).then((entry) => sameEntry(entry, version.entry), () => false);
    return there ? { ...failure, arrivedLater: true } : failure;
  };
  return Promise.all(merges.map(async (merge) => merge.failed === undefined ? merge : { ...merge, failed: await Promise.all(merge.failed.map(mark)) }));
}

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * How many files one copy works on at once. Each is a job on Node's file-system thread pool (4 threads unless the host
 * sets `UV_THREADPOOL_SIZE`), so a few in flight keep the pool busy; more only queue, and hold the pool longer from
 * other work in the same process. Copies made at the same time (sibling teams of a recursive society) each have
 * their own.
 */
const FILE_WORK_CONCURRENCY = 8;

/**
 * Runs `work` on each item, at most `limit` at once, starting them in order. After the first failure no more are
 * started; it waits for every one already started to settle, then throws that first error.
 */
async function forEachBounded<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const pending = items[Symbol.iterator]();
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (let next = pending.next(); failure === undefined && next.done !== true; next = pending.next()) {
      try {
        await work(next.value);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failure !== undefined) throw failure.error;
}

/**
 * Puts the snapshot's symbolic links and regular files into a copy at `path` whose directories are all made: each
 * link as a link, each file cloned where the file system can, else copied, then given its mode. Up to
 * `FILE_WORK_CONCURRENCY` at once; on a failure, throws only once none is still being written.
 *
 * @returns The bytes of the regular files as copied, cloned or not.
 */
async function fillSocietyWorkDirectoryCopy(snapshot: SocietyWorkDirectorySnapshot, path: string): Promise<number> {
  const entries: (readonly [string, SocietyWorkDirectorySnapshotEntry])[] = [];
  for (const [relative, entry] of snapshot.entries) {
    if (entry.kind !== "directory") entries.push([relative, entry]);
  }
  let copyBytes = 0;
  await forEachBounded(entries, FILE_WORK_CONCURRENCY, async ([relative, entry]) => {
    const target = under(path, relative);
    if (entry.kind === "symlink") {
      await symlink(entry.target, target);
    } else if (entry.kind === "file") {
      await copyFile(under(snapshot.root, relative), target, fsConstants.COPYFILE_FICLONE);
      await chmod(target, entry.mode);
      // Read before adding: `copyBytes += await ...` would add to the total as it was before the wait.
      const { size } = await lstat(target);
      copyBytes += size;
    }
  });
  return copyBytes;
}

/**
 * Sets the sha256 of every regular file `walk` listed under `root`, up to `FILE_WORK_CONCURRENCY` at once. Each key
 * is set again in place, so the entries keep the walk's order; none is left unhashed when this returns.
 *
 * @returns The bytes read of each file, by its key. A file that is gone is taken out of `entries` and added to `gone`.
 * @throws Error - When a file cannot be read; only once none is still being read.
 */
async function hashWalkedFiles(
  root: string,
  entries: Map<string, SocietyWorkDirectorySnapshotEntry>,
  gone: string[],
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const files: (readonly [string, number])[] = [];
  for (const [relative, entry] of entries) {
    if (entry.kind === "file") files.push([relative, entry.mode]);
  }
  await forEachBounded(files, FILE_WORK_CONCURRENCY, async ([relative, mode]) => {
    const path = under(root, relative);
    const read = await readFileHash(path).catch(async (error: unknown) => {
      if ((await lstatIfPresent(path)) === undefined) return undefined;
      throw error;
    });
    if (read !== undefined) {
      entries.set(relative, { kind: "file", sha256: read.sha256, mode });
      sizes.set(relative, read.size);
    } else if (entries.delete(relative)) gone.push(relative);
  });
  // Something went away while it was read: a directory that went with it is not there either, nor is what it held (in
  // the walk's order a directory comes right before that).
  let without: string | undefined;
  if (gone.length > 0) for (const [relative, entry] of entries) {
    if (without !== undefined && relative.startsWith(without)) entries.delete(relative);
    else if (entry.kind === "directory" && (await lstatIfPresent(under(root, relative))) === undefined) {
      entries.delete(relative);
      without = `${relative}/`;
    }
  }
  return sizes;
}

/** What `read` gives, or undefined when what it reads is gone (`lstatIfPresent`'s rule). */
async function unlessGone<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return undefined;
    throw error;
  }
}

/** How often a copy is read, at most, until a reading finds everything it listed, and nothing else is there after it. */
const COPY_READINGS = 3;
/**
 * Reads a member's copy; again when a path came or went meanwhile: a renamed file is then at its new path, which may
 * be in a directory that was listed before. `gone` is what the last reading missed.
 */
async function readCopy(root: string, options: ResolvedSocietyMemberWorkDirectoryOptions): ReturnType<typeof walk> {
  for (let reading = 1; ; reading++) {
    const read = await walk(root, options);
    const gone = read.gone.length > 0 ? read.gone : await cameOrWent(root, read.entries, options);
    if (gone.length === 0 || reading >= COPY_READINGS) return { ...read, gone };
  }
}

/** The paths that are under `root` and not in `entries`, or the other way round, by their names alone. */
async function cameOrWent(root: string, entries: ReadonlyMap<string, SocietyWorkDirectorySnapshotEntry>,
  names: Pick<ResolvedSocietyMemberWorkDirectoryOptions, "skipNames" | "ignoreNames">): Promise<string[]> {
  const came: string[] = [];
  const left = new Set(entries.keys());
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const item of (await unlessGone(readdir(directory, { withFileTypes: true }))) ?? []) {
      if (names.ignoreNames.has(item.name) || names.skipNames.has(item.name)) continue;
      if (!item.isFile() && !item.isDirectory() && !item.isSymbolicLink()) continue; // `walk` leaves these out too.
      const relative = prefix.length === 0 ? item.name : `${prefix}/${item.name}`;
      if (!left.delete(relative)) came.push(relative);
      if (item.isDirectory()) await visit(join(directory, item.name), relative);
    }
  };
  await visit(root, "");
  return [...came, ...left];
}

/** Whether a copy that is not merged holds anything the snapshot does not, or cannot be read to tell. */
async function copyHoldsWork(copy: SocietyWorkDirectoryCopy, snapshot: SocietyWorkDirectorySnapshot,
  options: ResolvedSocietyMemberWorkDirectoryOptions): Promise<boolean> {
  try {
    const { entries, gone } = await readCopy(copy.path, options);
    return gone.length > 0 || [...entries].some(([relative, entry]) => !sameEntry(snapshot.entries.get(relative), entry));
  } catch {
    return (await lstatIfPresent(copy.path).catch(() => true)) !== undefined;
  }
}

/**
 * Validate a member unified diff against its active file-region leases before merging into the shared work directory.
 * Emits a violation telemetry event (and optional `society.region_lease.violation` trace event) when out-of-lease
 * hunks are detected.
 */
export function verifySocietyWorkDirectoryDiffWithLeases(
  leaseRuntime: SocietyRegionLeaseRuntime,
  agentId: string,
  unifiedDiff: string,
): DiffBoundaryCheckResult {
  return leaseRuntime.verifyUnifiedDiffBeforeMerge(agentId, unifiedDiff);
}

import type { DiffBoundaryCheckResult } from "./society-region-lease.js";
import type { SocietyRegionLeaseRuntime } from "./society-region-lease-wiring.js";

/** Whether every folder above `relative` under `root` is there and is a real one, not a symbolic link. */
async function hasRealFolders(root: string, relative: string): Promise<boolean> {
  let folder = root;
  for (const part of relative.split("/").slice(0, -1)) {
    folder = join(folder, part);
    if ((await lstatIfPresent(folder))?.isDirectory() !== true) return false;
  }
  return true;
}

/**
 * Copies the regular file `relative` under `root` to a new file at `destination`, following no symbolic link, neither
 * at the path nor at a folder above it. The file may be written meanwhile: the answer says what the copy holds.
 *
 * @returns The entry of the copy; undefined when no regular file is there. `destination` may then still be there.
 * @throws Error - When the file cannot be read, or `destination` is there already or cannot be written.
 */
export async function copySocietyWorkDirectoryFile(
  root: string,
  relative: string,
  destination: string,
): Promise<Extract<SocietyWorkDirectorySnapshotEntry, { readonly kind: "file" }> | undefined> {
  if (!(await hasRealFolders(root, relative))) return undefined;
  const opened = await openRegularFile(under(root, relative));
  if (opened === undefined) return undefined;
  try {
    // A folder that became a link before the file was opened is one still.
    if (!(await hasRealFolders(root, relative))) return undefined;
    const mode = (await opened.handle.stat()).mode & 0o777;
    await writeNewFile(opened.handle, opened.size, destination);
    return { kind: "file", sha256: (await readFileHash(destination)).sha256, mode };
  } finally {
    await opened.handle.close();
  }
}
