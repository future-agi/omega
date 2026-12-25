import { createHash } from "node:crypto";
import { constants, existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { resolveGitStartPoint } from "./chat-worktree.js";
import { boundIdentifier, createIdentifierSuffix } from "../identifiers.js"; import { CHANGED_NAMES_OPTIONS, chatDiffPathspecs } from "./diff-exclusions.js"; import { ownField } from "../own-fields.js"; import { recordedDiffParts } from "./background-worktree-base.js"; import type { ChatBackgroundMergeReceipt } from "./background-tasks.js";
import { containedWorkspaceDir } from "./contained-workspace-dir.js";
import { isBackgroundWorktreePath, isStrictlyInside, LEAVING_CHECKOUT, MADE_CHECKOUTS, worktreeBucket } from "./worktree-sweep.js";
import { formatWorktreeSetupFailure, setupCreatedWorktree } from "./worktree-setup.js";

/**
 * P1 — every git call here runs OFF the event loop with a deadline (`execGit`). These functions are
 * reached from `/background coder …`, `/cancel-task`, lane settlement and `/merge-task`, all on the
 * thread that renders the TUI; the old `execFileSync` calls froze the screen for the length of a full
 * checkout, and a held lock or a blocking post-checkout hook hung it indefinitely.
 */
const GIT_METADATA_TIMEOUT_MS = 15_000;
const GIT_WORKTREE_ADD_TIMEOUT_MS = 120_000;
const GIT_WORKTREE_REMOVE_TIMEOUT_MS = 60_000;
const GIT_DIFF_TIMEOUT_MS = 30_000;
const GIT_DIFF_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/** A longer list of changed files (a lane that left a dependency folder unignored) is recorded by folder instead. */
const MAX_STATUS_CHARS = 16_000;

export interface ChatBackgroundWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string; /** The commit an operator's base ref named at the start: the ref can move. */ readonly baseCommit?: string;
  readonly createdAt: string;
  readonly status?: string;
  readonly diffStat?: string;
  readonly diffSummary?: string;
  /** The branch tip and paths captured when the lane settled, for merge coordination. */
  readonly commit?: string;
  readonly changedPaths?: readonly string[];
  /**
   * F-TREE-08 — the dependency work this checkout started from (e.g. `bg-1 (draft)`), when it was added
   * from a commit of that work rather than from `HEAD`. Its diff is then this lane's change on top of it.
   */
  readonly baseFrom?: string;
}

export type ChatBackgroundWorktreeResult =
  | { readonly ok: true; readonly worktree: ChatBackgroundWorktree }
  | { readonly ok: false; readonly reason: string };

export interface ChatBackgroundRecoveryPatch {
  readonly path: string;
  readonly createdAt: string;
  readonly files: number;
  readonly bytes: number;
}

/** What the patches being made now have to end when the process does: a git call goes on without its parent. */
const unfinishedPatches = new Set<() => void>();
const endUnfinishedPatches = (): void => { for (const end of unfinishedPatches) end(); };

/**
 * Save all that a lane's checkout holds as one patch, before the checkout is reclaimed. The patch is returned only when it is
 * proven: applied to the commit it was made from, it gives the same files as the checkout. Undefined means the checkout has to stay.
 */
export async function exportBackgroundWorktreePatch(input: {
  readonly workspaceRoot: string;
  readonly taskId: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path">;
  /** The patch taken of this checkout before. It is returned again, and stays the one that is named, while it still holds everything. */
  readonly previous?: ChatBackgroundRecoveryPatch;
  /** Shared with {@link reasonToKeepWorktree} when that asks about the checkout at the same time. */
  readonly readings?: Map<string, Promise<unknown>>;
  /** Asked just before the patch is written. False: the exit has said what stays, and would leave a patch that nobody names. */
  readonly wanted?: () => boolean;
}): Promise<ChatBackgroundRecoveryPatch | undefined> {
  const { worktree: { path: checkout }, previous } = input;
  // A path read back from a session record may name any folder: no git runs in one this module did not make.
  if (!isBackgroundWorktreePath(checkout) || !existsSync(checkout)) {
    return undefined;
  }
  let scratch: string | undefined;
  const ended = new AbortController();
  const end = (): void => {
    ended.abort();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  };
  if (unfinishedPatches.add(end).size === 1) process.on("exit", endUnfinishedPatches);
  try {
    const { readings = new Map<string, Promise<unknown>>() } = input;
    const git = (args: readonly string[], env: Readonly<Record<string, string>> = {}) => execGit(
      ["-C", checkout, ...args],
      { cwd: checkout, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES, env, signal: ended.signal, readings }
    );
    const [above, base = "", ...places] = (await git(["rev-parse", "--show-prefix", "HEAD^{tree}", "--git-path", "index", "--git-path", "objects"])).split("\n");
    if (above !== "") return undefined; // git answers for a folder above
    const [index, objects] = places.map((place) => path.resolve(checkout, place)) as [string, string];

    // Too much for a patch is not copied first.
    const touched = await Promise.all([["diff-index", "-z", "--name-only", "HEAD"], ["ls-files", "-z", "--others", "--exclude-standard"]].map((args) => git(args)));
    let size = 0;
    for (const file of touched.join("").split("\0")) size += file === "" ? 0 : (await lstat(path.join(checkout, file)).catch(() => undefined))?.size ?? 0;
    if (size > GIT_DIFF_MAX_BUFFER_BYTES) return undefined;

    // The files of the checkout as a tree. The index and the objects of the project stay as they are.
    scratch = await mkdtemp(path.join(tmpdir(), "omega-lane-patch-"));
    await mkdir(path.join(scratch, "objects"));
    const store = { GIT_OBJECT_DIRECTORY: path.join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    const mine = { ...store, GIT_INDEX_FILE: path.join(scratch, "index") };
    await copyFile(index, mine.GIT_INDEX_FILE);
    const writtenAt = Math.floor((await stat(index)).mtimeMs / 1000);
    await utimes(mine.GIT_INDEX_FILE, writtenAt, writtenAt); // by this time git knows which files it has to read again
    const clean = { ...store, GIT_INDEX_FILE: path.join(scratch, "clean") };
    // At the same time where it can be, here and below: a chat that ends has a second for all of this, and git starts slowly on Windows.
    await Promise.all([git(["add", "--all"], mine), git(["read-tree", base], clean)]);
    const held = (await git(["write-tree"], mine)).trim();
    if (held === base) {
      return previous ?? { path: path.join(path.resolve(input.workspaceRoot), ".omega", "background-recovery"), createdAt: new Date().toISOString(), files: 0, bytes: 0 };
    }
    const draft = path.join(scratch, "patch");
    const [raw, ignored] = await Promise.all([git(["diff-tree", "-r", "-z", "--raw", base, held], store), ignoredInWorktree(checkout, readings),
      // Git writes the file itself: read as text here, a Latin-1 file would lose its bytes.
      git(["diff-tree", "-p", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "-U3",
        "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--ignore-submodules=none", `--output=${draft}`, base, held], store)]);
    const entries = raw.split("\0"); // `:<mode> <new mode> <id> <new id> <status>`, then the path
    const changed = entries.filter((_, at) => at % 2 === 1);
    if (process.platform === "win32") {
      // There git gives a link back as a text file, and takes a junction for a folder with files of its own.
      const real = await realpath(checkout);
      for (const [at, file] of changed.entries()) {
        const [, mode] = entries[at * 2]!.split(" ");
        if (mode === "120000") return undefined;
        const folder = path.dirname(file);
        if (mode !== "000000" && await realpath(path.join(real, folder)) !== path.join(real, folder)) return undefined;
      }
    }
    if ((await stat(draft)).size > GIT_DIFF_MAX_BUFFER_BYTES) return undefined;
    const patch = await readFile(draft);
    if (/^[-+]Subproject commit /mu.test(patch.toString("latin1"))) return undefined; // not what is inside it
    // git apply skips the lines before the first file.
    const content = Buffer.concat([Buffer.from(ignored === "" ? "" : `Ignored by git, so not in this patch: ${ignored}\n\n`), patch]);
    await writeFile(draft, content);

    const applied = async (file: string, own: string): Promise<string> => {
      const copy = { ...store, GIT_INDEX_FILE: own };
      await copyFile(clean.GIT_INDEX_FILE, own);
      await git(["apply", "--cached", "--whitespace=nowarn", "--no-ignore-whitespace", file], copy);
      return (await git(["write-tree"], copy)).trim();
    };
    // The patch holds the lane's file contents: a repository that commits either folder as a link elsewhere gets
    // no patch, and the caller keeps the checkout.
    const recoveryDir = containedWorkspaceDir(input.workspaceRoot, [".omega", "background-recovery"]);
    if (recoveryDir === undefined) {
      return undefined;
    }
    const older = previous !== undefined && path.dirname(previous.path) === recoveryDir && existsSync(previous.path) ? previous : undefined;
    const same = older !== undefined && (await readFile(older.path)).equals(content);
    const [attributes, now, before] = await Promise.all([
      git(["check-attr", "-z", "filter", "--", ...changed]),
      applied(draft, path.join(scratch, "now")),
      older === undefined || same ? undefined : applied(older.path, path.join(scratch, "before"))
    ]);
    // A filter (Git LFS, nbstripout) stores something else than the file has.
    const filters = attributes.split("\0").filter((_, at) => at % 3 === 2);
    if (filters.some((filter) => filter !== "unspecified" && filter !== "unset")) return undefined;
    if (now !== held) return undefined;
    if (same) return older;
    if (before !== undefined) {
      const since = (await git(["diff-tree", "-r", "-z", "--name-status", before, held], store)).split("\0").filter((_, at) => at % 2 === 0).join("");
      // Files are gone since that patch, such as to a cleaner of old temporary files: it stays the one to take.
      if (/^D*$/u.test(since)) return older;
      if (since.includes("D")) return undefined; // neither patch holds everything
    }
    // The name follows from the content: two that save the same at the same time write one patch.
    const name = createHash("sha256").update(content).digest("hex").slice(0, 16);
    const patchPath = path.join(recoveryDir, `${sanitizeRefPart(input.taskId)}-${name}-${hashPath(checkout).slice(0, 8)}.patch`);
    const isThere = async (): Promise<boolean> => existsSync(patchPath) && (await readFile(patchPath)).equals(content);
    if (!(await isThere())) {
      if (input.wanted?.() === false) return undefined;
      const unfinished = `${patchPath}.${createIdentifierSuffix()}`;
      try {
        await writeFile(unfinished, content, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW });
        await rename(unfinished, patchPath);
      } catch (error) {
        if (!(await isThere())) throw error;
      } finally {
        await rm(unfinished, { force: true });
      }
    }
    return {
      path: patchPath,
      createdAt: new Date().toISOString(),
      files: changed.length,
      bytes: content.length
    };
  } catch {
    return undefined;
  } finally {
    unfinishedPatches.delete(end);
    if (unfinishedPatches.size === 0) process.off("exit", endUnfinishedPatches);
    ended.abort(); // a call that still runs would write into the folder
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => undefined);
  }
}

/** The saved patch's path, when it holds changes and is still the file this module wrote for this workspace. */
export function savedRecoveryPatchPath(workspaceRoot: string, patch: ChatBackgroundRecoveryPatch | undefined): string | undefined {
  if (patch === undefined || !(patch.files > 0) || typeof patch.path !== "string") return undefined;
  // It is read back from a session record, which can name any path.
  const inside = path.dirname(patch.path) === path.join(path.resolve(workspaceRoot), ".omega", "background-recovery");
  return inside && /^[A-Za-z0-9._-]+\.patch$/u.test(path.basename(patch.path)) && existsSync(patch.path) ? patch.path : undefined;
}

export async function prepareBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly taskId: string;
  /** Deadline for `git worktree add` (checkout + hooks). Defaults to 120 s. */
  readonly timeoutMs?: number;
  /**
   * F-TREE-08 — add the checkout from this commit (a dependent lane's base, from
   * `commitTaskTreeLaneBase`) instead of `HEAD`; `from` names the work it holds.
   */
  readonly base?: { readonly commit: string; readonly from: string };
  /** Operator-selected base ref. It may be local or remote and is fetched when it is not cached. */
  readonly baseRef?: string;
}): Promise<ChatBackgroundWorktreeResult> {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u.test(input.taskId)) {
    return { ok: false, reason: "invalid_task_id" };
  }
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return { ok: false, reason: "not_git_workspace" };
  }
  let startPoint = input.base?.commit ?? "HEAD";
  let baseRef = (await gitOutput(topLevel, ["rev-parse", "--short", startPoint])) ?? startPoint;
  if (input.baseRef !== undefined) {
    const resolved = await resolveGitStartPoint(topLevel, input.baseRef);
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    startPoint = resolved.commit;
    baseRef = resolved.display;
  }
  const safeSession = sanitizeRefPart(input.sessionId);
  const branch = `omega/chat/${safeSession}/${input.taskId}-${createIdentifierSuffix()}`;
  const root = path.join(
    worktreeBucket(),
    hashPath(topLevel),
    safeSession,
    input.taskId
  );
  if (existsSync(root)) {
    return { ok: false, reason: "worktree_path_exists" };
  }
  try {
    await mkdir(path.dirname(root), { recursive: true });
    // Without this line the checkout works as well: only no command to remove it with others is printed.
    await appendFile(path.join(path.dirname(root), MADE_CHECKOUTS), `${path.basename(root)}\n`).catch(() => undefined);
    await execGit(["-C", topLevel, "worktree", "add", "-b", branch, root, startPoint], {
      cwd: topLevel,
      timeoutMs: input.timeoutMs ?? GIT_WORKTREE_ADD_TIMEOUT_MS
    });
  } catch (error) {
    // A failed or timed-out add can leave a half-made checkout and its branch behind; release both
    // so the lane degrades cleanly and a retry is not refused with `worktree_path_exists`.
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch, baseRef: startPoint } }).catch(() => false);
    return { ok: false, reason: errorSummary(error) };
  }
  const setup = await setupCreatedWorktree({
    sourceRoot: topLevel,
    worktreeRoot: root,
    branch,
    created: true
  });
  if (!setup.ok) {
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch, baseRef: startPoint } }).catch(() => false);
    return { ok: false, reason: formatWorktreeSetupFailure(setup) };
  }
  return {
    ok: true,
    worktree: {
      path: root,
      branch,
      baseRef,
      ...(input.baseRef !== undefined ? { baseCommit: startPoint } : {}),
      createdAt: new Date().toISOString(),
      ...(input.base !== undefined ? { baseFrom: input.base.from } : {})
    }
  };
}

/** Whether any repository has a lane checkout on this machine. Without one there is nothing to sweep, so git is not asked. */
export function hasBackgroundCheckouts(): boolean {
  try {
    return readdirSync(worktreeBucket()).length > 0;
  } catch {
    return false;
  }
}

/** The directory that holds every lane checkout of this repository, or undefined outside a git repository. */
export async function backgroundWorktreeBucket(workspaceRoot: string): Promise<string | undefined> {
  const topLevel = await gitOutput(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  return topLevel === undefined ? undefined : path.join(worktreeBucket(), hashPath(topLevel));
}

/** The directory name a session's checkouts sit under, inside the repository's bucket. */
export function backgroundWorktreeSessionDirName(sessionId: string): string {
  return sanitizeRefPart(sessionId);
}

/**
 * Removes a background worktree checkout + its `omega/chat/*` branch, whole or not at all: the folder
 * gets a name that marks it as leaving in one step, `git worktree prune` drops its registration, and
 * then its files go. False when the folder cannot be renamed; it is then as it was.
 * Every checkout this module creates MUST eventually pass through here (merge, cancel, or the
 * age sweep below) — the missing removal path is exactly what filled a 926GB disk with leaked
 * checkouts before this existed.
 */
export async function removeBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "branch" | "baseRef" | "baseCommit">;
  /** Asked right before the folder goes: true leaves all as it is. */
  readonly keep?: () => boolean;
}): Promise<boolean> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return false;
  }
  // Only a checkout this module made for this repository is ever removed; a path read back from a session
  // record is not trusted to say so.
  if (!(await isInsideBucket(path.join(worktreeBucket(), hashPath(topLevel)), input.worktree.path))) {
    return false;
  }
  if (input.keep?.() === true) return false;
  const leaving = `${path.resolve(input.worktree.path)}${LEAVING_CHECKOUT}`;
  const readings = new Map<string, Promise<unknown>>();
  const git = (args: readonly string[]) => gitOutput(topLevel, args, GIT_METADATA_TIMEOUT_MS, [], true, undefined, readings);
  if (existsSync(input.worktree.path)) {
    try {
      await rename(input.worktree.path, leaving);
    } catch {
      return false; // open in another program (Windows): it stays as it is, and the sweep gets another chance later
    }
  }
  await git(["worktree", "prune"]);
  if (input.worktree.branch.startsWith("omega/chat/")) {
    // A lane can commit its work, and then only its branch holds it.
    const committed = await git(["rev-list", "--count", "--end-of-options", `${input.worktree.baseCommit ?? input.worktree.baseRef}..${input.worktree.branch}`]);
    if (committed === "0") await git(["branch", "-D", input.worktree.branch]);
  }
  // Last, because it takes the longest: when the process ends before this does, the next start finishes it.
  await rm(leaving, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

/**
 * Reclaims ABANDONED background worktrees for this repo (crashed sessions, interrupted tests,
 * never-merged lanes): removes every sibling under this repo's tmpdir bucket older than
 * `maxAgeMs` (default 24h). Runs at background-runtime startup; returns how many were removed.
 */
export async function sweepStaleBackgroundWorktrees(input: {
  readonly workspaceRoot: string;
  readonly maxAgeMs?: number;
}): Promise<number> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) {
    return 0;
  }
  const bucket = path.join(worktreeBucket(), hashPath(topLevel));
  if (!existsSync(bucket)) {
    return 0;
  }
  const cutoff = Date.now() - (input.maxAgeMs ?? 24 * 60 * 60 * 1000);
  let removedCount = 0;
  let entries: readonly string[];
  try {
    entries = await readdir(bucket);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const candidate = path.join(bucket, entry);
    try {
      if ((await stat(candidate)).mtimeMs >= cutoff) {
        continue;
      }
    } catch {
      continue;
    }
    try {
      await execGit(["-C", topLevel, "worktree", "remove", "--force", candidate], {
        cwd: topLevel,
        timeoutMs: GIT_WORKTREE_REMOVE_TIMEOUT_MS
      });
    } catch {
      // Session buckets nest task dirs (not worktree roots themselves) — plain removal handles both.
    }
    try {
      await rm(candidate, { recursive: true, force: true });
      removedCount += 1;
    } catch {
      // Busy — next sweep.
    }
  }
  await gitOutput(topLevel, ["worktree", "prune"]);
  return removedCount;
}

/** Names what git ignores in a checkout: no patch and no branch holds it, and it goes with the checkout. */
export async function ignoredInWorktree(checkout: string, readings?: Map<string, Promise<unknown>>): Promise<string> {
  if (!isBackgroundWorktreePath(checkout)) return "";
  const status = await gitOutput(checkout, ["status", "--porcelain", "--ignored", "--untracked-files=normal"], GIT_DIFF_TIMEOUT_MS, [], true, undefined, readings) ?? "";
  const names = status.split("\n").filter((line) => line.startsWith("!! ")).map((line) => line.slice(3));
  return [...names.slice(0, 5), ...(names.length > 5 ? [`and ${names.length - 5} more`] : [])].join(", ");
}

/**
 * Why a lane's checkout has to stay. Undefined when it may go: it is not there, or all it holds is saved elsewhere.
 * Work counts as saved when another branch, a tag or a remote has it; files that git ignores do not count.
 * `uncommittedSaved` says that a patch or a merge has the uncommitted files, which never includes a repository inside the checkout.
 */
export async function reasonToKeepWorktree(input: {
  readonly worktree: Pick<ChatBackgroundWorktree, "path"> & Partial<Pick<ChatBackgroundWorktree, "branch" | "baseRef" | "baseCommit">>;
  readonly uncommittedSaved?: boolean;
  /** The lane's own branch is there when the checkout is gone, so its commits count as saved. */
  readonly branchStays?: boolean;
  /** Ends each git call after this time: an exit does not wait for git. */
  readonly withinMs?: number;
  readonly readings?: Map<string, Promise<unknown>>;
}): Promise<string | undefined> {
  const { path: checkout, branch } = input.worktree;
  const baseRef = input.worktree.baseCommit ?? input.worktree.baseRef;
  if (!isBackgroundWorktreePath(checkout)) return undefined; // not made here: no git runs in it, and its removal is refused
  const { readings = new Map<string, Promise<unknown>>() } = input;
  const read = (args: readonly string[], timeoutMs = GIT_METADATA_TIMEOUT_MS) => gitOutput(checkout, args, Math.min(timeoutMs, input.withinMs ?? timeoutMs), [], true, undefined, readings);
  try {
    if ((await readdir(checkout)).length === 0) return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  const [gitDir, status, visited, current] = await Promise.all([
    read(["rev-parse", "--show-prefix", "--absolute-git-dir"]), // two lines when git answers for a folder above
    read(["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"], GIT_DIFF_TIMEOUT_MS),
    read(["rev-list", "--walk-reflogs", "HEAD"]), // finds commits made on no branch too
    read(["symbolic-ref", "--short", "-q", "HEAD"])
  ]);
  if (gitDir === undefined || gitDir.includes("\n") || status === undefined || visited === undefined) return "git cannot say what it holds";
  if (/^(?:[12u] \S+ S|\? .*\/"?$)/mu.test(status)) return "it holds a changed submodule or a repository of its own";
  if (status !== "" && input.uncommittedSaved !== true) return "it holds changes that are saved nowhere else";
  if (/^[12] [^.]D /mu.test(status)) return "it holds a staged file that is no longer in the folder"; // no diff against the last commit has its text
  // A rebase or merge that stopped can hold the uncommitted files itself (--autostash) while the status is clean.
  if (["rebase-merge", "rebase-apply", "MERGE_AUTOSTASH"].some((name) => existsSync(path.join(gitDir, name)))) return "a rebase or merge in it has not ended";
  const own = branch ?? current;
  const [unsaved, files] = await Promise.all([read([
    "rev-list", "--ignore-missing", "--max-count=1", ...(visited === "" ? ["HEAD"] : visited.split("\n")), "--not",
    ...(baseRef === undefined || baseRef.startsWith("-") ? [] : [baseRef]),
    ...(own?.startsWith("omega/chat/") === true && input.branchStays !== true ? [`--exclude=${own}`] : []), "--branches", "--tags", "--remotes"
  ]), read(["ls-files", "-v", "-z"])]);
  if (unsaved !== "") return unsaved === undefined ? "git cannot say what it holds" : "it holds commits that are in no other branch";
  if (files === undefined) return "git cannot say what it holds";
  // Files git was told not to look at (assume-unchanged, skip-worktree) never show in a status.
  return files.split("\0").some((file) => /^[a-zS] /u.test(file) && existsSync(path.join(checkout, file.slice(2))))
    ? "it holds files that git was told not to look at"
    : undefined;
}

/** `recordedDiffParts` reads the file names back, whatever prefixes git is set to print. */
const DIFF_FOR_RECORD = ["diff", "--color=never", "--src-prefix=a/", "--dst-prefix=b/"] as const;

/**
 * What the lane changed: its status, stat and diff. The diff goes into a model prompt, so it holds tracked changes
 * only, without the content of chat's protected paths; the status and the stat also name those files and the new ones.
 */
export async function summarizeBackgroundWorktree(worktree: ChatBackgroundWorktree): Promise<ChatBackgroundWorktree> {
  if (!isBackgroundWorktreePath(worktree.path)) {
    return worktree;
  }
  const [everyFile, trackedStat, trackedDiff, commit, changed, untracked] = await Promise.all([
    gitOutput(worktree.path, ["status", "--short", "--untracked-files=all", "--ignore-submodules=none"]),
    gitOutput(worktree.path, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, [...DIFF_FOR_RECORD, "HEAD", "--", ".", ...await chatDiffPathspecs(worktree.path, (matching) => gitOutput(worktree.path, ["diff", "HEAD", ...CHANGED_NAMES_OPTIONS, ...matching], GIT_DIFF_TIMEOUT_MS, [], false))], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["rev-parse", "HEAD"]),
    gitOutput(worktree.path, ["diff", "--name-only", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["ls-files", "--others", "--exclude-standard"])
  ]);
  const listed = everyFile !== undefined && everyFile.length <= MAX_STATUS_CHARS;
  const added = listed && /^\?\? /mu.test(everyFile) ? await statWithNewFiles(worktree.path) : undefined;
  const status = listed ? everyFile : await gitOutput(worktree.path, ["status", "--short", "--untracked-files=normal", "--ignore-submodules=none"]);
  const committed = await gitOutput(worktree.path, ["rev-list", "--oneline", "--max-count=20", "--end-of-options", `${worktree.baseCommit ?? worktree.baseRef}..HEAD`]);
  const changes = status === undefined || committed === undefined
    ? "git could not say what this lane changed, so its checkout is kept"
    : [status, ...(committed === "" ? [] : [`committed in the lane:\n${committed}`])].filter((part) => part !== "").join("\n");
  const kept = changes === "" ? await reasonToKeepWorktree({ worktree }) : undefined;
  return {
    ...worktree,
    // An empty status says that the lane changed nothing, and its checkout is then removed: never on a guess.
    status: kept === undefined ? changes : `its checkout is kept: ${kept}`,
    diffStat: added ?? trackedStat ?? "",
    diffSummary: truncate(trackedDiff ?? "", 6000),
    ...(commit !== undefined ? { commit } : {}),
    changedPaths: uniquePaths([changed, untracked])
  };
}

/**
 * `git diff --stat` leaves untracked files out. A copy of the checkout's index with those files marked as intended to
 * be added names them, and leaves the lane's own index as it is. Undefined when git cannot do it.
 */
async function statWithNewFiles(checkout: string): Promise<string | undefined> {
  const index = await gitOutput(checkout, ["rev-parse", "--git-path", "index"]);
  if (index === undefined) return undefined;
  const scratchIndex = path.join(tmpdir(), `omega-lane-diff-${createIdentifierSuffix()}.index`);
  const env = { GIT_INDEX_FILE: scratchIndex };
  try {
    await copyFile(path.resolve(checkout, index), scratchIndex);
    if (await gitOutput(checkout, ["add", "--intent-to-add", "--", "."], GIT_DIFF_TIMEOUT_MS, [], true, env) === undefined) return undefined;
    return await gitOutput(checkout, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS, [], true, env);
  } catch {
    return undefined;
  } finally {
    await rm(scratchIndex, { force: true }).catch(() => undefined);
  }
}

/**
 * Which files the lane changed since it started, committed or not, and which of them the workspace's repository does
 * not hold yet. A file counts as merged when both sides are the same, when merging the lane's version in would change
 * nothing, or when the two conflict and this or an earlier merge turn settled it by writing the file. `edited` says
 * whether this turn wrote any of the lane's files. Undefined when git cannot tell. Paths are from the repository root.
 */
export async function compareLaneWithWorkspace(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "baseRef">;
  /** The files the merge turn wrote, as this workspace's file tools name them. */
  readonly written: readonly string[];
  /** The receipts of the lane's earlier merge turns. */
  readonly earlier: readonly ChatBackgroundMergeReceipt[];
}): Promise<{ readonly changed: readonly string[]; readonly pending: readonly string[]; readonly edited: boolean } | undefined> {
  const { path: checkout, baseRef } = input.worktree;
  if (!isBackgroundWorktreePath(checkout)) return undefined;
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) return undefined;
  const lines = async (args: readonly string[]): Promise<readonly string[]> =>
    (await execGit(["-C", checkout, ...args], { cwd: checkout, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES })).split("\0").filter((file) => file.length > 0);
  try {
    const [tracked, added] = await Promise.all([
      lines(["diff", "--name-only", "--no-renames", "-z", baseRef]),
      lines(["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    const changed = [...new Set([...tracked, ...added])].sort();
    const written = repositoryPaths(input.workspaceRoot, topLevel, input.written);
    const settled = await settledFiles(input.workspaceRoot, topLevel, input.earlier);
    const pending: string[] = [];
    for (const file of changed) {
      const state = await laneFileInWorkspace(checkout, baseRef, topLevel, file);
      if (state === "missing" || (state === "conflict" && !written.has(file) && !settled.has(file))) pending.push(file);
    }
    return { changed, pending, edited: changed.some((file) => written.has(file)) };
  } catch {
    return undefined;
  }
}

function repositoryPaths(workspaceRoot: string, topLevel: string, files: readonly string[]): ReadonlySet<string> {
  const workspace = realpathSync(workspaceRoot);
  const top = realpathSync(topLevel);
  return new Set(files.map((file) => path.relative(top, path.resolve(workspace, file)).split(path.sep).join("/")));
}

/** The hash a merge receipt keeps of what a file held before the merge turn wrote it. */
export function mergeTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The files that earlier merge turns settled, from the repository root: a turn wrote the file, and its receipt did not
 * name it as left out. A file that is back to what it held before that turn, as after `/undo` or `/rewind`, is not
 * settled any more.
 */
async function settledFiles(workspaceRoot: string, topLevel: string, earlier: readonly ChatBackgroundMergeReceipt[]): Promise<ReadonlySet<string>> {
  const before = new Map<string, string | undefined>();
  for (const receipt of earlier) {
    for (const edit of receipt.edits) {
      const [file] = repositoryPaths(workspaceRoot, topLevel, [edit.path]);
      if (!before.has(file!)) before.set(file!, edit.action === "created" ? "absent" : ownField(edit, "beforeSha256"));
    }
    for (const file of receipt.pending ?? []) before.delete(file);
  }
  const settled = await Promise.all([...before].map(async ([file, hash]) => {
    const now = await readFile(path.join(topLevel, file), "utf8").then(mergeTextHash, () => "absent");
    return hash === undefined || hash === now ? [] : [file];
  }));
  return new Set(settled.flat());
}

/**
 * The same for a lane whose checkout is gone. Only its recorded status and diff are left, so a file counts as merged
 * when a merge turn wrote it and the diff held all of its change, or when the lane deleted it and it is gone here too.
 */
export async function compareRecordWithWorkspace(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "diffSummary">;
  /** The recorded status's paths, from the repository root. */
  readonly changed: readonly string[];
  /** The files this merge turn wrote, and the receipts of the earlier ones. */
  readonly written: readonly string[];
  readonly earlier: readonly ChatBackgroundMergeReceipt[];
}): Promise<{ readonly changed: readonly string[]; readonly pending: readonly string[]; readonly edited: boolean } | undefined> {
  const topLevel = await gitOutput(input.workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if (topLevel === undefined) return undefined;
  const now = repositoryPaths(input.workspaceRoot, topLevel, input.written);
  const settled = await settledFiles(input.workspaceRoot, topLevel, input.earlier);
  const parts = recordedDiffParts(input.worktree.diffSummary);
  const pending = input.changed.filter((file) => {
    const part = parts.get(file);
    if (part === undefined || part.endsWith("\n... truncated ...") || /^Binary files .* differ$/mu.test(part)) return true;
    if (/^deleted file mode /mu.test(part)) return existsSync(path.join(topLevel, file));
    return !now.has(file) && !settled.has(file);
  });
  return { changed: input.changed, pending, edited: input.changed.some((file) => now.has(file)) };
}

async function laneFileInWorkspace(checkout: string, baseRef: string, topLevel: string, file: string): Promise<"merged" | "conflict" | "missing"> {
  const [lane, own] = await Promise.all([fileState(path.join(checkout, file)), fileState(path.join(topLevel, file))]);
  if (lane === undefined || own === undefined) return lane === own ? "merged" : "missing";
  if (lane.mode !== own.mode || lane.content === undefined || own.content === undefined) return "missing";
  if (lane.content.equals(own.content)) return "merged";
  if (lane.mode === "link" || lane.content.includes(0) || own.content.includes(0)) return "conflict";
  const scratch = path.join(tmpdir(), `omega-lane-merge-${createIdentifierSuffix()}`);
  try {
    await writeFile(scratch, await execGit(["-C", checkout, "show", `${baseRef}:${file}`], { cwd: checkout, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES }));
    // It fails on a conflict, and `show` fails on a file that is new in the lane, so the two versions have no base.
    const merged = await execGit(["merge-file", "-p", path.join(topLevel, file), scratch, path.join(checkout, file)], { cwd: topLevel, timeoutMs: GIT_DIFF_TIMEOUT_MS, maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES });
    return merged === own.content.toString("utf8") ? "merged" : "missing";
  } catch {
    return "conflict";
  } finally {
    await rm(scratch, { force: true }).catch(() => undefined);
  }
}

/** Undefined when there is no such file; `content` is undefined for what is neither a file nor a link. */
async function fileState(file: string): Promise<{ readonly mode: "file" | "executable" | "link" | "other"; readonly content: Buffer | undefined } | undefined> {
  const stats = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (stats === undefined) return undefined;
  if (stats.isSymbolicLink()) return { mode: "link", content: Buffer.from(await readlink(file)) };
  if (!stats.isFile()) return { mode: "other", content: undefined };
  return { mode: (stats.mode & 0o100) !== 0 ? "executable" : "file", content: await readFile(file) };
}

/** The real path of a lane's checkout, when it exists and is one of `bucketDir`'s: a stored record can name any path. */
export function laneCheckoutPath(checkout: string, bucketDir: string | undefined): string | undefined {
  if (bucketDir === undefined) return undefined;
  try {
    const real = realpathSync(checkout);
    return real.startsWith(realpathSync(bucketDir) + path.sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

function uniquePaths(values: readonly (string | undefined)[]): readonly string[] {
  return [...new Set(values.flatMap((value) => value === undefined ? [] : value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)))];
}

async function gitOutput(
  cwd: string,
  args: readonly string[],
  timeoutMs: number = GIT_METADATA_TIMEOUT_MS,
  allowedExitCodes: readonly number[] = [],
  trim = true,
  env?: Readonly<Record<string, string>>,
  readings?: Map<string, Promise<unknown>>
): Promise<string | undefined> {
  try {
    const output = await execGit(["-C", cwd, ...args], {
      cwd,
      timeoutMs,
      maxBufferBytes: GIT_DIFF_MAX_BUFFER_BYTES,
      ...(allowedExitCodes.length > 0 ? { allowedExitCodes } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(readings !== undefined ? { readings } : {})
    });
    return trim ? output.trim() : output;
  } catch {
    return undefined;
  }
}

function sanitizeRefPart(value: string): string {
  const safe = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const readable = safe.length > 0 ? safe : "session";
  // Keep a deterministic digest at the end. Truncating only the readable prefix made distinct
  // UUID-backed sessions share one checkout path (and branch) once their ids exceeded 48 chars.
  return boundIdentifier(readable, 48);
}

/** `candidate` is strictly inside `bucket` as spelled and, when it exists, by real path too. */
async function isInsideBucket(bucket: string, candidate: string): Promise<boolean> {
  if (!isBackgroundWorktreePath(candidate) || !isStrictlyInside(bucket, candidate)) return false;
  const real = await realpath(candidate).catch(() => undefined);
  if (real === undefined) return true;
  const realBucket = await realpath(bucket).catch(() => undefined);
  return realBucket !== undefined && isStrictlyInside(realBucket, real);
}

function hashPath(value: string): string {
  return createHash("sha1").update(path.resolve(value)).digest("hex").slice(0, 12);
}

function truncate(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${textStart(value, maxChars)}\n... truncated ...`;
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    return error instanceof GitProgramRefusal ? error.tell() : textStart(error.message, 160);
  }
  return textStart(String(error), 160);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { GitProgramRefusal } from "./git-programs.js";
import { textStart } from "../society/text-start.js";
