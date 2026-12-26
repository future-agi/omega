import { createHash } from "node:crypto";
import { constants, existsSync, rmSync, statSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execGit } from "./git-exec.js";
import { resolveGitStartPoint } from "./chat-worktree.js";
import { boundIdentifier, createIdentifierSuffix } from "../identifiers.js"; import { CHANGED_NAMES_OPTIONS, chatDiffPathspecs } from "./diff-exclusions.js";
import { containedWorkspaceDir } from "./contained-workspace-dir.js";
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
    const filename = `${sanitizeRefPart(input.taskId)}-${createIdentifierSuffix()}-${hashPath(checkout).slice(0, 8)}.patch`;
    const patchPath = path.join(recoveryDir, filename);
    await writeFile(patchPath, content, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW });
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
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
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
  await mkdir(path.dirname(root), { recursive: true }).catch(() => undefined); // git says why, when it cannot
  if (!(await mkdir(root).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "EEXIST"))) { // another chat can be making it now
    return { ok: false, reason: "worktree_path_exists" };
  }
  try {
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
    let committed = "";
    const onBranchKept = (): void => { committed = `; a commit made in its checkout is on the branch ${branch}`; };
    await removeBackgroundWorktree({ workspaceRoot: topLevel, worktree: { path: root, branch, baseRef: startPoint }, onBranchKept }).catch(() => false);
    return { ok: false, reason: `${formatWorktreeSetupFailure(setup)}${committed}` };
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

/**
 * Removes a background worktree checkout + its `omega/chat/*` branch. Best-effort and fail-soft:
 * `git worktree remove --force` first (unregisters it), then a plain `rm -rf` fallback so a broken
 * registration can't strand 136MB on disk, then `git worktree prune` to drop stale metadata.
 * Every checkout this module creates MUST eventually pass through here (merge, cancel, or the
 * age sweep below) — the missing removal path is exactly what filled a 926GB disk with leaked
 * checkouts before this existed.
 */
export async function removeBackgroundWorktree(input: {
  readonly workspaceRoot: string;
  readonly worktree: Pick<ChatBackgroundWorktree, "path" | "branch" | "baseRef" | "baseCommit">;
  /** Told when the branch stays because it has commits that no other branch, tag or remote has. */
  readonly onBranchKept?: () => void;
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
  let removed = false;
  const readings = new Map<string, Promise<unknown>>();
  const git = (args: readonly string[]) => gitOutput(topLevel, args, GIT_METADATA_TIMEOUT_MS, [], true, undefined, readings);
  try {
    await execGit(["-C", topLevel, "worktree", "remove", "--force", input.worktree.path], {
      cwd: topLevel,
      timeoutMs: GIT_WORKTREE_REMOVE_TIMEOUT_MS,
      readings
    });
    removed = true;
  } catch {
    // Unregistered or half-deleted → fall through to the filesystem removal.
  }
  if (existsSync(input.worktree.path)) {
    try {
      await rm(input.worktree.path, { recursive: true, force: true });
      removed = true;
    } catch {
      // Still in use (e.g. a live process cwd) — the sweep gets another chance later.
    }
  }
  await git(["worktree", "prune"]);
  if (input.worktree.branch.startsWith("omega/chat/")) {
    // A lane can commit its work, and then only its branch holds it. So can a person, up to the moment the checkout goes.
    const { branch, baseCommit, baseRef: base } = input.worktree;
    const committed = await git(["rev-list", "--count", "--end-of-options", `${baseCommit ?? base}..${branch}`]);
    if (committed === "0") await git(["branch", "-D", branch]);
    else if (input.onBranchKept !== undefined && await git(["rev-list", "--max-count=1", branch, "--not", baseCommit ?? base, `--exclude=${branch}`, "--branches", "--tags", "--remotes"])) input.onBranchKept();
  }
  return removed;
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
  if (/^(?:[12u] \S+ S|\? .*\/"?$)/mu.test(status)) return HOLDS_REPOSITORY;
  if (status !== "" && input.uncommittedSaved !== true) return "it holds changes that are saved nowhere else";
  if (/^[12] [^.]D /mu.test(status)) return "it holds a staged file that is no longer in the folder"; // no diff against the last commit has its text
  // A rebase or merge that stopped can hold the uncommitted files itself (--autostash) while the status is clean.
  if (["rebase-merge", "rebase-apply", "MERGE_AUTOSTASH"].some((name) => existsSync(path.join(gitDir, name)))) return "a rebase or merge in it has not ended";
  const own = branch ?? current;
  const [unsaved, files] = await Promise.all([read([
    "rev-list", "--ignore-missing", "--max-count=1", ...(visited === "" ? ["HEAD"] : visited.split("\n")), "--not",
    ...(baseRef === undefined || baseRef.startsWith("-") ? [] : [baseRef]),
    ...(own?.startsWith("omega/chat/") === true ? [`--exclude=${own}`] : []), "--branches", "--tags", "--remotes"
  ]), read(["ls-files", "-v", "--stage", "-z"])]);
  if (unsaved !== "") return unsaved === undefined ? "git cannot say what it holds" : "it holds commits that are in no other branch";
  if (files === undefined) return "git cannot say what it holds";
  // Files git was told not to look at (assume-unchanged, skip-worktree) never show in a status.
  for (const entry of files.split("\0")) {
    const [, tag = "", mode, file = ""] = /^(.) (\d+) [^\t]+\t(.+)$/su.exec(entry) ?? [];
    if (/[a-zS]/u.test(tag) && existsSync(path.join(checkout, file))) return "it holds files that git was told not to look at";
    // A repository that was added from here has its commits in its own folder only. The one of a submodule is a file.
    if (mode === "160000" && statSync(path.join(checkout, file, ".git"), { throwIfNoEntry: false })?.isDirectory() === true) return HOLDS_REPOSITORY;
  }
  return undefined;
}

const HOLDS_REPOSITORY = "it holds a changed submodule or a repository of its own";

export async function summarizeBackgroundWorktree(worktree: ChatBackgroundWorktree): Promise<ChatBackgroundWorktree> {
  if (!isBackgroundWorktreePath(worktree.path)) {
    return worktree;
  }
  const [status, diffStat, diff, commit, changed, untracked] = await Promise.all([
    gitOutput(worktree.path, ["status", "--short", "--untracked-files=normal", "--ignore-submodules=none"]),
    gitOutput(worktree.path, ["diff", "--stat", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["diff", "--color=never", "HEAD", "--", ".", ...await chatDiffPathspecs(worktree.path, (matching) => gitOutput(worktree.path, ["diff", "HEAD", ...CHANGED_NAMES_OPTIONS, ...matching], GIT_DIFF_TIMEOUT_MS, [], false))], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["rev-parse", "HEAD"]),
    gitOutput(worktree.path, ["diff", "--name-only", "HEAD"], GIT_DIFF_TIMEOUT_MS),
    gitOutput(worktree.path, ["ls-files", "--others", "--exclude-standard"])
  ]);
  const committed = await gitOutput(worktree.path, ["rev-list", "--oneline", "--max-count=20", "--end-of-options", `${worktree.baseCommit ?? worktree.baseRef}..HEAD`]);
  const changes = status === undefined || committed === undefined
    ? "git could not say what this lane changed, so its checkout is kept"
    : [status, ...(committed === "" ? [] : [`committed in the lane:\n${committed}`])].filter((part) => part !== "").join("\n");
  const kept = changes === "" ? await reasonToKeepWorktree({ worktree }) : undefined;
  return {
    ...worktree,
    // An empty status says that the lane changed nothing, and its checkout is then removed: never on a guess.
    status: kept === undefined ? changes : `its checkout is kept: ${kept}`,
    diffStat: diffStat ?? "",
    diffSummary: truncate(diff ?? "", 6000),
    ...(commit !== undefined ? { commit } : {}),
    changedPaths: uniquePaths([changed, untracked])
  };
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

export function sanitizeRefPart(value: string): string {
  const safe = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const readable = safe.length > 0 ? safe : "session";
  // Keep a deterministic digest at the end. Truncating only the readable prefix made distinct
  // UUID-backed sessions share one checkout path (and branch) once their ids exceeded 48 chars.
  return boundIdentifier(readable, 48);
}

function worktreeBucket(): string {
  return path.join(tmpdir(), "omega-chat-worktrees");
}

/**
 * Whether `candidate` could be a checkout this module made: an absolute path, spelled without `.` or
 * `..` segments, strictly inside the worktree area. A path read back from a session record can say
 * anything, so it must pass this before git runs in it or a removal reaches it.
 */
function isBackgroundWorktreePath(candidate: string): boolean {
  return path.isAbsolute(candidate) && path.resolve(candidate) === candidate && isStrictlyInside(worktreeBucket(), candidate);
}

function isStrictlyInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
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
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}\n... truncated ...`;
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    return error instanceof GitProgramRefusal ? error.tell() : error.message.slice(0, 160);
  }
  return String(error).slice(0, 160);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { GitProgramRefusal } from "./git-programs.js";
