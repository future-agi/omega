import { spawn } from "../own-programs.js";
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statfsSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os"; import { lstat, readdir, readFile } from "node:fs/promises"; import { gitInFolder } from "../own-programs.js";
import path from "node:path";
import type { OmegaApp, RuntimeMiddleware, ToolCall, ToolDefinition, ToolResult } from "@omega/core";
import { ownField, regExpReplace, regExpTest, splitLiteral } from "../own-fields.js";
import { approvalToolSource, countsAsReadOnlyTool } from "./approval-tool-source.js";
import { execGit, GitExecError } from "./git-exec.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js"; import { whileToolWaits } from "./tool-wait.js";

/** Protocol version stamped onto structured rewind checkpoint & diff receipts. */
export const REWIND_CHECKPOINT_PROTOCOL = "omega-chat-rewind-checkpoint/v1";

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CHECKPOINTS = 50;
/**
 * A file is read again when it changed this short before the last save: a clock tick (2 s on FAT) can hide a second
 * change, and a program that maps the file into memory can write on for some time without a new date.
 */
const SETTLED_AFTER_MS = 60_000;
/**
 * Where a file can change and keep its dates, as this machine sees them: a memory disk (through a mapped file), and NFS,
 * SMB and 9P (from another system). These are the numbers `statfs` gives on Linux.
 */
const UNSURE_FILE_SYSTEMS: ReadonlySet<number> = new Set([0x01021994, 0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997]);
/** Git may delete an object that nothing refers to after two weeks, counted from when it was last stored. */
const STORE_AGAIN_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_MANIFEST_FILES = 5_000;
const MAX_MANIFEST_FILE_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_TOTAL_BYTES = 64 * 1024 * 1024;
/** Aggregate in-memory manifest buffer ceiling across all retained non-git turn checkpoints. */
const MAX_STORE_MANIFEST_BYTES = 16 * 1024 * 1024;
const detachCheckpointString = (value: string): string =>
  value.length === 0 ? "" : Buffer.from(value, "utf16le").toString("utf16le");
/** A home folder can hold a million files that have nothing to do with the chat. A project on a slow disk needs its time. */
const WAIT_BEFORE_COMMAND_IN_HOME_MS = 600;
const WAIT_BEFORE_COMMAND_MS = 5_000;
/** The clock of a file system can be some milliseconds behind: a file made just now is then not taken for an older one. */
const FILE_CLOCK_LAG_MS = 20;
const MAX_UNIFIED_DIFF_CHARS = 32_000;
const MAX_LCS_LINES = 1_500;
const MAX_BLOB_BUFFER_BYTES = 32 * 1024 * 1024;
const STDERR_CAP_BYTES = 16 * 1024;

const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/u;
const BACKSLASH_PATTERN = /\\/gu;
const TRAILING_SLASH_PATTERN = /\/+$/u;

/** Directories excluded from non-git manifest snapshots and untracked deletion sweeps. */
const IGNORED_WORKSPACE_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".omega",
  ".cache",
  ".next",
  ".nuxt",
  ".pnpm-store",
  ".svelte-kit",
  ".turbo",
  ".venv",
  ".yarn",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "target",
  "vendor",
  "venv"
]);

/** Reserved top-level or nested path segments that rewind checkpoints never touch. */
const RESERVED_SEGMENTS = new Set([".git", ".omega"]);

export type RewindConfinementReason =
  | "invalid-path"
  | "absolute-path"
  | "path-traversal"
  | "reserved-path"
  | "symlink-escape";

export class RewindWorkspaceConfinementError extends Error {
  readonly targetPath: string;
  readonly reason: RewindConfinementReason;

  constructor(
    targetPath: string,
    reason: RewindConfinementReason,
    message: string
  ) {
    super(message);
    this.name = "RewindWorkspaceConfinementError";
    this.targetPath = targetPath;
    this.reason = reason;
  }
}

export interface WorkspaceConfinedPath {
  readonly canonicalRoot: string;
  readonly relativePath: string;
  readonly absolutePath: string;
}

export interface AssertWorkspaceConfinedOptions {
  readonly rejectSymlinkLeaf?: boolean;
}

export interface RewindCheckpointRecord {
  readonly id: string;
  readonly backend: "git" | "manifest";
  readonly treeOid?: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly fileCount: number;
  readonly baselineUntrackedCount: number;
}

/** Calls whose effect a restore of files cannot take back: a command, a tool of an MCP server, another service. */
export interface RewindUnrevertedCall {
  readonly name: string;
  readonly kind: "shell" | "mcp" | "external";
  readonly count: number;
}

export interface RewindFileDiffEntry {
  readonly path: string;
  /**
   * Effect of restoring the checkpoint onto the current workspace:
   * - "added": file existed in checkpoint and was deleted later (will be recreated)
   * - "modified": file content differs from checkpoint (will be restored)
   * - "deleted": file was created after checkpoint outside baseline untracked files (will be removed)
   */
  readonly change: "added" | "modified" | "deleted";
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly binary: boolean;
  readonly unifiedDiff: string;
}

export interface RewindDiffSummary {
  readonly protocol: typeof REWIND_CHECKPOINT_PROTOCOL;
  readonly checkpointId: string;
  readonly backend: "git" | "manifest";
  readonly treeOid?: string;
  readonly turnIndex: number;
  readonly added: readonly string[];
  readonly modified: readonly string[];
  readonly deleted: readonly string[];
  readonly preservedUntracked: readonly string[];
  /**
   * Changed since the checkpoint, but not by a path the agent named, so left alone without `includeUnscoped`. One that
   * `movesNotUndone` or `keptAtMovedPaths` covers is left alone with it too.
   */
  readonly notRestoredByDefault: readonly string[];
  /** The shell, MCP and external calls since the checkpoint. What they did beside files stays done. */
  readonly unrevertedCalls?: readonly RewindUnrevertedCall[];
  /** What `file_move` moved or copied since the checkpoint. A restore leaves it at the new path, with any option. A folder ends with "/". */
  readonly movesNotUndone?: ReadonlyArray<{ readonly from: string; readonly to: string; readonly copy: boolean }>;
  /** What was at the new path of such a move or copy at the checkpoint or just before it, and this restore does not bring back. */
  readonly overwrittenByMoves?: readonly string[];
  /** Other files at a path a move used, and new or changed files in a moved folder. A restore leaves them as they are, with any option. */
  readonly keptAtMovedPaths?: readonly string[];
  /** Files that were on disk, but not in the checkpoint, when a file tool first named them. A restore never deletes them. */
  readonly keptNotInCheckpoint?: readonly string[];
  /** Files that stay because no file would have their text after this restore: a move kept a path from getting it back, or no checkpoint holds it. */
  readonly keptOnlyCopies?: readonly string[];
  /** Files the checkpoint does not hold, though they were there or may have been. A restore leaves them as they are. */
  readonly keptNotHeld?: readonly string[];
  /** Files that were too large for the checkpoint and are gone from their path now. A restore cannot bring them back. */
  readonly goneNotHeld?: readonly string[];
  readonly totalFilesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly entries: readonly RewindFileDiffEntry[];
  readonly unifiedDiff: string;
}

export interface RewindRestoreResult {
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly checkpoint?: RewindCheckpointRecord;
  readonly diff?: RewindDiffSummary;
  readonly reason?: "no-checkpoints" | "no-file-changes" | "invalid-turns" | "confinement-error" | "error";
  readonly error?: string;
}

export interface CaptureCheckpointOptions {
  readonly turnNumber?: number;
  readonly label?: string;
  readonly managedPaths?: readonly string[];
}

export interface RestoreRewindOptions {
  readonly dryRun?: boolean;
  readonly trimTurns?: boolean;
  /** After a mutation with unknown paths, also restore every change outside the paths the agent named. */
  readonly includeUnscoped?: boolean;
}

export interface RewindCheckpointStoreOptions {
  readonly workspaceRoot: string;
  readonly maxCheckpoints?: number;
  readonly timeoutMs?: number;
  /** How long a command waits for its checkpoint outside git. */
  readonly waitBeforeCommandMs?: number;
  readonly now?: () => Date;
}

export interface RewindCheckpointStore {
  readonly workspaceRoot: string;
  beginTurn(turnNumber?: number): void;
  /** `named`: the files that the call names. The checkpoint holds them even where the time was too short to find them. */
  ensureCheckpointForActiveTurn(options?: { readonly label?: string; readonly named?: readonly string[] }): Promise<RewindCheckpointRecord | undefined>;
  captureCheckpoint(options?: CaptureCheckpointOptions): Promise<RewindCheckpointRecord>;
  trackManagedPath(candidatePath: string): void;
  /**
   * Call this before `file_move` moves or copies a file or folder, and the returned function once it did. A restore
   * then names it, and never deletes or overwrites what is at either path.
   */
  prepareFileMove?(fromPath: string, toPath: string, copy: boolean): () => void;
  /** A mutating tool ran whose written paths are unknown (a shell command, a tool without a path argument). */
  noteUntrackedMutation?(): void;
  /** A call runs whose effect no restore of files takes back. It does not change which files a restore writes. */
  noteUnrevertedCall?(call: Pick<RewindUnrevertedCall, "name" | "kind">): void;
  previewRewind(turnsAgo: number, options?: Pick<RestoreRewindOptions, "includeUnscoped">): Promise<RewindRestoreResult>;
  restoreRewind(turnsAgo: number, options?: RestoreRewindOptions): Promise<RewindRestoreResult>;
  redoLastRestore?(): Promise<RewindRestoreResult>;
  /** True while there is a restore that `redoLastRestore` can take back. */
  hasRestoreToRedo?(): boolean;
  dropRecentTurns(count: number): void;
  listCheckpoints(): readonly RewindCheckpointRecord[];
  clear(): void;
}

interface GitBlobEntry {
  readonly oid: string;
  readonly mode: "100644" | "100755";
}

/** What a save stored of a file, and how the file looked just before it was read. */
interface StoredFile {
  readonly oid: string;
  readonly look: string;
  readonly storedAt: number;
}

/** What changes with every change of a file: no program can set the time of the last change of its data or its name (`ctime`) back. */
function lookOf(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(" ");
}

/** Whether a later change of a file with this `stat` is sure to show in its look. */
function isSettled(stat: BigIntStats, now: number): boolean {
  const last = stat.mtimeMs > stat.ctimeMs ? stat.mtimeMs : stat.ctimeMs;
  return stat.ctimeMs > 0n && Number(last) < now - SETTLED_AFTER_MS;
}

/**
 * The device that holds `folder`, when a file there gets a new `ctime` with every change. Tried with a file of its own: some
 * file systems only repeat the date there, and any program can set that back.
 */
async function deviceWithChangeTimes(folder: string): Promise<bigint | undefined> {
  const probe = path.join(folder, `omega-rewind-${randomUUID()}`);
  const write = (text: string): BigIntStats => {
    writeFileSync(probe, text, { mode: 0o600 });
    utimesSync(probe, 1, 1);
    return lstatSync(probe, { bigint: true });
  };
  try {
    if (UNSURE_FILE_SYSTEMS.has(statfsSync(folder).type)) return undefined;
    try {
      const before = write("a");
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      const after = write("b");
      return after.ctimeNs > before.ctimeNs ? after.dev : undefined;
    } finally {
      rmSync(probe, { force: true });
    }
  } catch {
    return undefined;
  }
}

interface ManifestFileEntry {
  readonly content: Buffer;
  readonly mode: "100644" | "100755";
}

interface InternalGitSnapshot {
  readonly kind: "git";
  readonly id: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly treeOid: string;
  readonly gitTopLevel: string;
  readonly entries: ReadonlyMap<string, GitBlobEntry>;
  readonly baselineUntracked: ReadonlySet<string>;
}

/** The files outside git that a checkpoint leaves out, so a restore can tell them from files made since. */
interface LeftOut {
  /** The paths of files that are too large, or over the total. */
  readonly tooLarge: Set<string>;
  /** Their file numbers. */
  readonly largeFiles: ReadonlySet<bigint>;
  /** Files and folders that could not be looked at; "" stands for all, when there are more files than a checkpoint takes. */
  readonly notSeen: readonly string[];
  /** Every path that was looked at, also where no file was. */
  readonly lookedAt: ReadonlySet<string>;
  /** Which files the checkpoint holds, and when it began: an older file that is none of these was left out, wherever it is now. */
  readonly heldFiles: Set<string>;
  readonly startedAt: number;
}

interface InternalManifestSnapshot {
  readonly kind: "manifest";
  readonly id: string;
  readonly turnIndex: number;
  readonly createdAt: string;
  readonly label?: string;
  readonly entries: Map<string, ManifestFileEntry>;
  readonly baselineUntracked: ReadonlySet<string>;
  readonly explicitScopeOnly: boolean;
  readonly leftOut: LeftOut;
}

type InternalSnapshot = InternalGitSnapshot | InternalManifestSnapshot;

/** One finished `file_move`, with full paths. */
interface FileMove {
  readonly from: string;
  readonly to: string;
  readonly copy: boolean;
  /** Something else was at the new path. */
  readonly replaced: boolean;
  readonly turnIndex: number;
}

/** The part of `file` after `folder`: "" for the folder itself, `undefined` outside it. */
function pathBelow(file: string, folder: string): string | undefined {
  if (file === folder) return "";
  return file.startsWith(folder + path.sep) ? file.slice(folder.length) : undefined;
}

/** Where moved files are after these moves, each with its path before the first of them. A file that is back is left out. */
function joinFileMoves(moves: readonly FileMove[]): FileMove[] {
  const placed = new Map<string, FileMove>();
  for (const move of moves) {
    // Moved before, by itself or with a folder around it: the closest one tells where it was at first.
    const [around] = [...placed.values()].filter((earlier) => pathBelow(move.from, earlier.to) !== undefined)
      .sort((left, right) => right.to.length - left.to.length);
    const first = around === undefined ? move.from : around.from + (pathBelow(move.from, around.to) ?? "");
    const inside = move.copy ? [] : [...placed.values()].filter((earlier) => pathBelow(earlier.to, move.from) !== undefined);
    for (const earlier of inside) placed.delete(earlier.to);
    placed.delete(move.to);
    if (first !== move.to) placed.set(move.to, { ...move, from: first, copy: move.copy || around?.copy === true });
    for (const earlier of inside) {
      const to = move.to + (pathBelow(earlier.to, move.from) ?? "");
      if (to !== move.to && to !== earlier.from) placed.set(to, { ...earlier, to });
    }
  }
  return [...placed.values()];
}

/** Asked for every entry before the first write: a file cannot come back where a folder is now. */
function assertNoFolderInPlace(entry: RewindFileDiffEntry, file: string): void {
  if (entry.change !== "deleted" && statAt(file)?.isDirectory() === true) {
    throw new Error(`${entry.path} is a folder now, so the file of that name cannot be put back. No file was changed. Move the folder away, then try again.`);
  }
}

/** What is at this path. Nothing is there either when a folder of the path is a file by now. */
function statAt(file: string): BigIntStats | undefined {
  try {
    return lstatSync(file, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** The same for every name of one file: a disk may ignore letter case. */
function fileIdentity(file: string): string | undefined {
  const stat = statAt(file);
  return stat === undefined ? undefined : `${stat.dev}:${stat.ino}`;
}

/** What tells whether two files have the same text. An empty file has none. */
function textKey(bytes: Buffer): string | undefined {
  return bytes.length === 0 ? undefined : createHash("sha256").update(bytes).digest("hex");
}

function textAt(file: string): string | undefined {
  return statAt(file)?.isFile() === true ? textKey(readFileSync(file)) : undefined;
}

/** For the notes on a file a tool names: a file that cannot be read now is still noted as there. */
function textIfReadable(file: string): string | undefined {
  try {
    return textAt(file);
  } catch {
    return undefined;
  }
}

interface PresentText { readonly rel: string; readonly identity: string | undefined; readonly text: string | undefined }

function readTexts(root: string, paths: readonly string[]): PresentText[] {
  return paths.filter((rel) => statAt(path.join(root, rel))?.isFile() === true).map((rel) => {
    const file = path.join(root, rel);
    return { rel, identity: fileIdentity(file), text: textAt(file) };
  });
}

/** One file can have two names here, so what goes is told by the file, not by the name. */
function textsThatStay(present: readonly PresentText[], going: ReadonlySet<string>): Array<string | undefined> {
  const goingFiles = new Set(present.filter(({ rel }) => going.has(rel)).map(({ identity }) => identity));
  return present.filter(({ identity }) => !goingFiles.has(identity)).map(({ text }) => text);
}

interface TurnSlot {
  readonly turnIndex: number;
  snapshot?: InternalSnapshot;
  /**
   * The capture in progress, or the one that failed. Calls that run together share it, and none after them tries again: the
   * files are no longer as they were before the turn.
   */
  capturing?: Promise<InternalSnapshot>;
}

interface GitRepoContext {
  readonly gitTopLevel: string;
  readonly workspacePrefix: string;
  readonly gitDir: string;
}

const appCheckpointStores = new WeakMap<object, RewindCheckpointStore>();

/** Bind a rewind checkpoint store to an OmegaApp instance so slash composition shares it. */
export function bindRewindCheckpointStoreToApp(app: OmegaApp, store: RewindCheckpointStore): void {
  appCheckpointStores.set(app, store);
}

/** Look up the rewind checkpoint store bound to an OmegaApp, if any. */
export function rewindCheckpointStoreForApp(app: OmegaApp | undefined): RewindCheckpointStore | undefined {
  return app === undefined ? undefined : appCheckpointStores.get(app);
}

function canonicalWorkspaceRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideRoot(canonicalRoot: string, candidateAbs: string): boolean {
  if (candidateAbs === canonicalRoot) {
    return true;
  }
  const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
  if (!candidateAbs.startsWith(prefix)) {
    return false;
  }
  const rel = path.relative(canonicalRoot, candidateAbs);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveDeepestRealpath(absPath: string): string {
  const missingTail: string[] = [];
  let cursor = path.resolve(absPath);
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return missingTail.length === 0 ? real : path.resolve(real, ...missingTail.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.resolve(absPath);
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function normalizeRelativeWorkspacePath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.includes("\u0000")) {
    throw new RewindWorkspaceConfinementError(String(rawPath), "invalid-path", "Checkpoint path must be a non-empty relative path without NUL bytes.");
  }
  if (regExpTest(PLAIN_PATH, rawPath)) return rawPath; if (path.isAbsolute(rawPath) || rawPath.startsWith("/") || rawPath.startsWith("\\") || regExpTest(WINDOWS_DRIVE_PATTERN, rawPath)) {
    throw new RewindWorkspaceConfinementError(rawPath, "absolute-path", `Checkpoint path must stay relative to workspace root: ${rawPath}`);
  }
  const slashNormalized = regExpReplace(regExpReplace(rawPath, BACKSLASH_PATTERN, "/"), TRAILING_SLASH_PATTERN, "");
  if (slashNormalized.length === 0) {
    throw new RewindWorkspaceConfinementError(rawPath, "invalid-path", "Checkpoint path must name a file inside the workspace root.");
  }
  const segments = splitLiteral(slashNormalized, "/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === ".") {
      throw new RewindWorkspaceConfinementError(rawPath, "invalid-path", `Checkpoint path contains invalid segment: ${rawPath}`);
    }
    if (segment === "..") {
      throw new RewindWorkspaceConfinementError(rawPath, "path-traversal", `Checkpoint path escapes workspace root: ${rawPath}`);
    }
    if (RESERVED_SEGMENTS.has(segment)) {
      throw new RewindWorkspaceConfinementError(rawPath, "reserved-path", `Checkpoint path targets reserved directory: ${rawPath}`);
    }
  }
  return segments.join("/");
}

/**
 * Validate that `candidatePath` is a safe workspace-relative path with no traversal,
 * no reserved `.git`/`.omega` segments, and no symlink escaping `workspaceRoot`.
 */
export function assertWorkspaceConfinedPath(
  workspaceRoot: string,
  candidatePath: string,
  options?: AssertWorkspaceConfinedOptions
): WorkspaceConfinedPath {
  const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
  const relativePath = normalizeRelativeWorkspacePath(candidatePath);
  const segments = splitLiteral(relativePath, "/");
  const rejectSymlinkLeaf = options !== undefined && ownField(options, "rejectSymlinkLeaf") === true;

  let cursor = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    cursor = path.join(cursor, segment);
    const isLeaf = index === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        break;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      let resolvedTarget: string;
      try {
        resolvedTarget = realpathSync(cursor);
      } catch {
        const rawTarget = readlinkSync(cursor);
        resolvedTarget = resolveDeepestRealpath(path.resolve(path.dirname(cursor), rawTarget));
      }
      if (!isPathInsideRoot(canonicalRoot, resolvedTarget)) {
        throw new RewindWorkspaceConfinementError(
          relativePath,
          "symlink-escape",
          `Refused symlink escaping workspace root: ${relativePath}`
        );
      }
      if (rejectSymlinkLeaf && isLeaf) {
        throw new RewindWorkspaceConfinementError(
          relativePath,
          "symlink-escape",
          `Refused to modify through symlink target: ${relativePath}`
        );
      }
      if (!isLeaf) {
        // Also reject symlinked parent directories on write so restore cannot redirect writes.
        if (rejectSymlinkLeaf) {
          throw new RewindWorkspaceConfinementError(
            relativePath,
            "symlink-escape",
            `Refused to traverse symlinked directory during restore: ${relativePath}`
          );
        }
      }
    } else if (!isLeaf && !stat.isDirectory()) {
      // Windows would call the path below missing.
      throw new Error(`${segments.slice(0, index + 1).join("/")} is a file now, so ${relativePath} cannot be in it. Move that file away, then try again.`);
    }
  }

  const absolutePath = path.resolve(canonicalRoot, ...segments);
  if (!isPathInsideRoot(canonicalRoot, absolutePath)) {
    throw new RewindWorkspaceConfinementError(relativePath, "path-traversal", `Resolved path escapes workspace root: ${relativePath}`);
  }
  return { canonicalRoot, relativePath, absolutePath };
}

function tryConfineWorkspacePath(
  canonicalRoot: string,
  candidatePath: string,
  rejectSymlinkLeaf: boolean
): WorkspaceConfinedPath | undefined {
  try {
    return assertWorkspaceConfinedPath(canonicalRoot, candidatePath, { rejectSymlinkLeaf });
  } catch {
    return undefined;
  }
}

/** Gives the place of a file in the workspace. Each folder is looked at once: whether it lies in the workspace, with no link on the way. */
function fileFinder(canonicalRoot: string): (candidate: string) => { readonly relPath: string; readonly absPath: string } | undefined {
  const folders = new Map<string, string | undefined>([["", canonicalRoot]]);
  return (candidate) => {
    let relPath;
    try {
      relPath = normalizeRelativeWorkspacePath(candidate);
    } catch {
      return undefined;
    }
    const end = relPath.lastIndexOf("/");
    const parent = relPath.slice(0, Math.max(end, 0));
    const folder = folderAt(canonicalRoot, folders, parent);
    // Each file of the project comes through here, so nothing is asked twice.
    return folder === undefined ? undefined : { relPath, absPath: path.join(folder, relPath.slice(end + 1)) };
  };
}

function execGitBuffer(args: readonly string[], options: { readonly cwd: string; readonly timeoutMs: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn("git", [...NO_GIT_PROGRAMS, ...args], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      env: { ...process.env, ...NO_GIT_FETCH, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" }
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    let settled = false;

    const killGroup = (): void => {
      try {
        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    };
    const settle = (error: Error | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      settle(new Error(`git ${args[0] ?? ""} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BLOB_BUFFER_BYTES) {
        killGroup();
        settle(new Error(`git output exceeded ${MAX_BLOB_BUFFER_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_CAP_BYTES) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => settle(error));
    child.on("close", (code) => {
      if (code === 0) {
        settle(undefined);
        return;
      }
      settle(new Error(stderr.trim() || `git ${args[0] ?? ""} exited with code ${code ?? "unknown"}`));
    });
  });
}

async function detectGitRepo(canonicalRoot: string, timeoutMs: number): Promise<GitRepoContext | undefined> {
  try {
    const [inside, gitDir = ""] = (await execGit(["--no-optional-locks", "rev-parse", "--is-inside-work-tree", "--absolute-git-dir"], {
      cwd: canonicalRoot,
      timeoutMs
    })).trim().split("\n");
    if (inside !== "true") {
      return undefined;
    }
    const topRaw = (await execGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], {
      cwd: canonicalRoot,
      timeoutMs
    })).trim();
    if (topRaw.length === 0) {
      return undefined;
    }
    const gitTopLevel = canonicalWorkspaceRoot(topRaw);
    if (!isPathInsideRoot(gitTopLevel, canonicalRoot)) {
      return undefined;
    }
    const rel = path.relative(gitTopLevel, canonicalRoot);
    const workspacePrefix = rel.length === 0 ? "" : regExpReplace(rel, BACKSLASH_PATTERN, "/");
    return { gitTopLevel, workspacePrefix, gitDir };
  } catch {
    return undefined;
  }
}

async function listGitFiles(canonicalRoot: string, extraArgs: readonly string[], timeoutMs: number): Promise<string[]> {
  const raw = await execGit(["--no-optional-locks", "-c", "core.quotepath=off", "ls-files", ...extraArgs, "-z"], {
    cwd: canonicalRoot,
    timeoutMs
  });
  if (raw.length === 0) {
    return [];
  }
  const results: string[] = [];
  for (const entry of splitLiteral(raw, "\u0000")) {
    if (entry.length === 0) continue; if (regExpTest(PLAIN_PATH, entry)) { results.push(entry); continue; }
    const normalized = regExpReplace(entry, BACKSLASH_PATTERN, "/");
    const segments = splitLiteral(normalized, "/");
    if (segments.some((segment) => RESERVED_SEGMENTS.has(segment))) continue;
    results.push(normalized);
  }
  return results;
}

/** Tells a file from another one at its path, and from a later one with the same number. */
function sameFileKeys(rel: string, stat: BigIntStats): readonly string[] {
  // Linux uses the number of a removed file again. Windows gives a file the date of the last one at its path, also a
  // file that was moved there, and so do some Mac programs.
  return process.platform === "linux" ? [`${stat.ino}:${stat.birthtimeNs}`] : [`${stat.ino}`, `${rel}:${stat.birthtimeNs}`];
}

/** Whether a file is the one that had these keys at the checkpoint, or was written in its place since. */
function isSameFile(keys: { has(key: string): boolean }, rel: string, stat: BigIntStats, startedAt: number): boolean {
  const [file = "", date] = sameFileKeys(rel, stat);
  // Nobody wrote a file since that was only moved there.
  return keys.has(file) || date !== undefined && keys.has(date) && Number(stat.mtimeMs) >= startedAt - FILE_CLOCK_LAG_MS;
}

/** Whether this file was there at the checkpoint, or may have been, and the checkpoint does not hold it. */
function isLeftOut(leftOut: LeftOut, rel: string, stat: BigIntStats, isNewPath: boolean): boolean {
  const { tooLarge, largeFiles, notSeen, lookedAt, heldFiles, startedAt } = leftOut;
  if (tooLarge.size === 0 && notSeen.length === 0) return false;
  // Linux uses the number of a removed file again, and there the dates are enough.
  if (process.platform !== "linux" && largeFiles.has(stat.ino)) return true;
  // It can have moved since, also over one that the checkpoint holds.
  if (Number(stat.birthtimeMs) < startedAt - FILE_CLOCK_LAG_MS && !isSameFile(heldFiles, rel, stat, startedAt)) return true;
  if (!isNewPath) return false;
  return tooLarge.has(rel) || !lookedAt.has(rel) && notSeen.some((place) => place === "" || rel === place || rel.startsWith(`${place}/`));
}

function fileModeForStat(mode: number): "100644" | "100755" {
  return (mode & 0o111) !== 0 ? "100755" : "100644";
}

/** How long a checkpoint may take. `within` gives `undefined` for a look that is not finished by then: a cloud folder can hold one up for minutes. */
interface TimeLimit {
  passed(): boolean;
  within<T>(look: Promise<T>): Promise<T | undefined>;
}

const NO_LIMIT: TimeLimit = { passed: () => false, within: (look) => look };

function timeLimit(ms: number): TimeLimit {
  const until = Date.now() + ms;
  const late = new Promise<undefined>((resolve) => { setTimeout(() => resolve(undefined), ms).unref(); });
  return { passed: () => Date.now() >= until, within: (look) => Promise.race([late, look]) };
}

/** Files that are looked at or read together. Few, as those that do not answer hold up all other file work of the chat. */
const FILES_TOGETHER = 8;

async function walkWorkspaceRegularFiles(canonicalRoot: string, limit = NO_LIMIT): Promise<{ readonly files: readonly string[]; readonly notSeen: readonly string[] }> {
  const collected: string[] = [];
  const notSeen: string[] = [];
  let full = false;
  const visit = async (dirAbs: string, relPrefix: string): Promise<void> => {
    let entries;
    try {
      entries = await limit.within(readdir(dirAbs, { withFileTypes: true }));
    } catch {
      notSeen.push(relPrefix);
      return;
    }
    entries?.sort((left, right) => left.name.localeCompare(right.name));
    for (let at = 0; entries !== undefined && at < entries.length && !full; at += FILES_TOGETHER) {
      const part = entries.slice(at, at + FILES_TOGETHER).filter((entry) => !IGNORED_WORKSPACE_DIRS.has(entry.name));
      const stats = await limit.within(Promise.all(part.map((entry) => lstat(path.join(dirAbs, entry.name)).catch(() => undefined))));
      for (const [index, entry] of part.entries()) {
        full ||= stats === undefined || collected.length >= MAX_MANIFEST_FILES;
        if (full) return;
        const rel = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
        const stat = stats?.[index];
        // Never traverse symlinks during non-git workspace walk.
        if (stat === undefined) notSeen.push(rel);
        else if (stat.isDirectory()) await visit(path.join(dirAbs, entry.name), rel);
        else if (stat.isFile()) collected.push(rel);
      }
    }
    full ||= entries === undefined;
  };
  await visit(canonicalRoot, "");
  return { files: collected, notSeen: full || collected.length >= MAX_MANIFEST_FILES ? [""] : notSeen };
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let index = 0; index < sampleLen; index += 1) {
    if (buffer[index] === 0) {
      return true;
    }
  }
  return false;
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) return [];
  const lines = splitLiteral(text, "\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

interface DiffOp {
  readonly kind: "equal" | "remove" | "add";
  readonly line: string;
}

function computeLineDiffOps(beforeLines: readonly string[], afterLines: readonly string[]): DiffOp[] {
  const n = beforeLines.length;
  const m = afterLines.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return afterLines.map((line) => ({ kind: "add", line }));
  if (m === 0) return beforeLines.map((line) => ({ kind: "remove", line }));

  // Trim identical prefix and suffix to keep DP matrix tiny on typical edits.
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[n - 1 - suffix] === afterLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midBefore = beforeLines.slice(prefix, n - suffix);
  const midAfter = afterLines.slice(prefix, m - suffix);
  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index]! });
  }

  if (midBefore.length * midAfter.length > MAX_LCS_LINES * MAX_LCS_LINES) {
    for (const line of midBefore) ops.push({ kind: "remove", line });
    for (const line of midAfter) ops.push({ kind: "add", line });
  } else {
    const rows = midBefore.length;
    const cols = midAfter.length;
    const width = cols + 1;
    const dp = new Int32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i -= 1) {
      const a = midBefore[i]!;
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = cols - 1; j >= 0; j -= 1) {
        if (a === midAfter[j]!) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: "equal", line: midBefore[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "remove", line: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ kind: "add", line: midAfter[j]! });
        j += 1;
      }
    }
    while (i < rows) {
      ops.push({ kind: "remove", line: midBefore[i]! });
      i += 1;
    }
    while (j < cols) {
      ops.push({ kind: "add", line: midAfter[j]! });
      j += 1;
    }
  }

  for (let index = n - suffix; index < n; index += 1) {
    ops.push({ kind: "equal", line: beforeLines[index]! });
  }
  return ops;
}

function buildUnifiedFileDiff(
  relPath: string,
  change: "added" | "modified" | "deleted",
  currentBytes: Buffer | undefined,
  targetBytes: Buffer | undefined
): RewindFileDiffEntry {
  const binary =
    (currentBytes !== undefined && isBinaryBuffer(currentBytes)) ||
    (targetBytes !== undefined && isBinaryBuffer(targetBytes));
  const fromHeader = change === "added" ? "/dev/null" : `a/${relPath}`;
  const toHeader = change === "deleted" ? "/dev/null" : `b/${relPath}`;

  if (binary) {
    return {
      path: relPath,
      change,
      linesAdded: 0,
      linesRemoved: 0,
      binary: true,
      unifiedDiff: `--- ${fromHeader}\n+++ ${toHeader}\nBinary files differ`
    };
  }

  const beforeLines = currentBytes === undefined ? [] : splitLinesForDiff(currentBytes.toString("utf8"));
  const afterLines = targetBytes === undefined ? [] : splitLinesForDiff(targetBytes.toString("utf8"));
  const ops = computeLineDiffOps(beforeLines, afterLines);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const op of ops) {
    if (op.kind === "add") linesAdded += 1;
    else if (op.kind === "remove") linesRemoved += 1;
  }

  const contextLines = 3;
  const changedIndexes: number[] = [];
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index]!.kind !== "equal") changedIndexes.push(index);
  }

  if (changedIndexes.length === 0) {
    return {
      path: relPath,
      change,
      linesAdded: 0,
      linesRemoved: 0,
      binary: false,
      unifiedDiff: ""
    };
  }

  // Group changed indices into unified hunks with 3 lines of surrounding context.
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const previous = ranges[ranges.length - 1];
    if (previous !== undefined && start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out: string[] = [`--- ${fromHeader}`, `+++ ${toHeader}`];
  for (const [start, end] of ranges) {
    let oldLine = 1;
    let newLine = 1;
    for (let index = 0; index < start; index += 1) {
      const kind = ops[index]!.kind;
      if (kind !== "add") oldLine += 1;
      if (kind !== "remove") newLine += 1;
    }
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let index = start; index <= end; index += 1) {
      const op = ops[index]!;
      if (op.kind === "equal") {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.kind === "remove") {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : oldLine;
    const newStart = newCount === 0 ? 0 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }

  return {
    path: relPath,
    change,
    linesAdded,
    linesRemoved,
    binary: false,
    unifiedDiff: out.join("\n")
  };
}

function toPublicRecord(snapshot: InternalSnapshot): RewindCheckpointRecord {
  return {
    id: snapshot.id,
    backend: snapshot.kind,
    ...(snapshot.kind === "git" ? { treeOid: snapshot.treeOid } : {}),
    turnIndex: snapshot.turnIndex,
    createdAt: snapshot.createdAt,
    ...(snapshot.label !== undefined ? { label: snapshot.label } : {}),
    fileCount: snapshot.entries.size,
    baselineUntrackedCount: snapshot.baselineUntracked.size
  };
}

function removeEmptyParentDirectories(canonicalRoot: string, fileAbsPath: string): void {
  let cursor = path.dirname(fileAbsPath);
  while (cursor !== canonicalRoot && isPathInsideRoot(canonicalRoot, cursor)) {
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) break;
      const children = readdirSync(cursor);
      if (children.length > 0) break;
      rmdirSync(cursor);
    } catch {
      break;
    }
    cursor = path.dirname(cursor);
  }
}

function normalizeManagedCandidateToRelative(canonicalRoot: string, candidatePath: string): string | undefined {
  if (typeof candidatePath !== "string" || candidatePath.length === 0 || candidatePath.includes("\u0000")) {
    return undefined;
  }
  if (path.isAbsolute(candidatePath)) {
    const resolved = path.resolve(candidatePath);
    if (!isPathInsideRoot(canonicalRoot, resolved) || resolved === canonicalRoot) {
      return undefined;
    }
    const rel = regExpReplace(path.relative(canonicalRoot, resolved), BACKSLASH_PATTERN, "/");
    return tryConfineWorkspacePath(canonicalRoot, rel, false)?.relativePath;
  }
  return tryConfineWorkspacePath(canonicalRoot, candidatePath, false)?.relativePath;
}

/**
 * Create a workspace-confined file checkpoint store for `/rewind`.
 * Uses git object storage + a temporary `GIT_INDEX_FILE` (`git write-tree`) inside git repositories,
 * and falls back to an in-memory file manifest snapshot outside git repositories.
 */
export function createRewindCheckpointStore(options: RewindCheckpointStoreOptions): RewindCheckpointStore {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const maxCheckpoints = Math.max(1, Math.trunc(options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS));
  const timeoutMs = Math.max(1_000, Math.trunc(options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS));
  const now = options.now ?? (() => new Date());

  const turnSlots: TurnSlot[] = [];
  const sessionManagedPaths = new Set<string>();
  const explicitlyTrackedPaths = new Set<string>();
  // Set once a mutating tool ran whose written paths are unknown (shell redirects, heredocs, scripts, cp/mv, sed -i).
  // Its writes cannot be told apart from the user's own edits, so a restore reports them and leaves them alone
  // unless the caller asks for `includeUnscoped`.
  let untrackedMutationSeen = false;
  const unrevertedCalls: Array<RewindUnrevertedCall & { readonly turnIndex: number }> = [];
  // Set once a tool named a path no checkpoint holds: outside the workspace, or untracked before the session.
  // Its write is known, so it does not widen the scope of the paths the agent named; on its own it names nothing to restore.
  let unheldWriteSeen = false;
  const fileMoves: FileMove[] = [];
  // For each path a tool named: whether something was there just before the first call of each turn, and its text.
  const firstNamed = new Map<string, Array<{ readonly turnIndex: number; readonly wasOnDisk: boolean; readonly text: string | undefined }>>();
  // Files the last restore brought back though no tool named them, so /redo takes them away again.
  let lastBroughtBack: ReadonlySet<string> = new Set();
  // All that /redo may write: what else its backup holds can have changed since, and the snapshot after the restore may not hold it.
  let lastTouched: ReadonlySet<string> = new Set();
  const initialBaselineUntracked = new Set<string>();
  // What the last save stored, by the file's absolute path: a file that looks the same is not read again.
  let storedFiles: ReadonlyMap<string, StoredFile> = new Map();
  // Files on any other device are read at each save.
  let sureDevice: Promise<bigint | undefined> | undefined;
  let baselineInitialized = false;
  let nextTurnIndex = 0;

  const manifestSlotBytes = (slot: TurnSlot): number => {
    const snap = slot.snapshot;
    if (snap === undefined || snap.kind !== "manifest") return 0;
    let total = 0;
    for (const entry of snap.entries.values()) total += entry.content.byteLength;
    return total;
  };

  const pruneOldSlots = (): void => {
    let pruned = false;
    if (turnSlots.length > maxCheckpoints) {
      turnSlots.splice(0, turnSlots.length - maxCheckpoints);
      pruned = true;
    }
    // Bound aggregate in-memory manifest buffers across non-git turn checkpoints while keeping the newest slot.
    let manifestBytes = 0;
    for (const slot of turnSlots) manifestBytes += manifestSlotBytes(slot);
    while (turnSlots.length > 1 && manifestBytes > MAX_STORE_MANIFEST_BYTES) {
      const removed = turnSlots.shift()!;
      manifestBytes -= manifestSlotBytes(removed);
      pruned = true;
    }
    if (pruned) {
      // No checkpoint is left that these calls, moves, or pre-edit text snapshots came after.
      const oldest = turnSlots[0]?.turnIndex ?? 0;
      unrevertedCalls.splice(0, unrevertedCalls.length, ...unrevertedCalls.filter((call) => call.turnIndex >= oldest));
      if (fileMoves.length > 0) {
        const keptMoves = fileMoves.filter((move) => move.turnIndex >= oldest);
        fileMoves.splice(0, fileMoves.length, ...keptMoves);
      }
      for (const [rel, entries] of firstNamed) {
        const kept = entries.filter((entry) => entry.turnIndex >= oldest);
        if (kept.length === 0) firstNamed.delete(rel);
        else if (kept.length !== entries.length) firstNamed.set(rel, kept);
      }
    }
  };

  const readSnapshotBytes = async (snapshot: InternalSnapshot, relPath: string): Promise<{ readonly bytes: Buffer; readonly mode: "100644" | "100755" } | undefined> => {
    if (snapshot.kind === "manifest") {
      const entry = snapshot.entries.get(relPath);
      return entry === undefined ? undefined : { bytes: entry.content, mode: entry.mode };
    }
    const entry = snapshot.entries.get(relPath);
    if (entry === undefined) return undefined;
    const bytes = await execGitBuffer(["--no-optional-locks", "cat-file", "blob", entry.oid], {
      cwd: snapshot.gitTopLevel,
      timeoutMs
    });
    return { bytes, mode: entry.mode };
  };

  let lastPreRestoreSnapshot: InternalSnapshot | undefined;
  // The scope of that restore, so /redo checks and re-applies the same paths.
  let lastRestoreIncludedUnscoped = false;
  // The workspace right after the restore. /redo refuses when the workspace drifted from it, so
  // re-applying the backup never overwrites or deletes work done after the rewind.
  let lastPostRestoreSnapshot: InternalSnapshot | undefined;

  const captureSnapshotInternal = async (
    turnIndex: number,
    captureOptions?: CaptureCheckpointOptions,
    // Held in this snapshot only. A person's file named here does not become one that later turns manage.
    alsoHeld: readonly string[] = [],
    beforeCommand = false
  ): Promise<InternalSnapshot> => {
    const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
    const id = `cp-${randomUUID()}`;
    const createdAt = now().toISOString();
    const label = captureOptions?.label;
    const explicitManaged = captureOptions?.managedPaths;

    // Validate all explicitly supplied managed paths up front (throws on traversal / symlink escape).
    const validatedExplicitManaged: string[] = [];
    if (explicitManaged !== undefined) {
      for (const candidate of explicitManaged) {
        const confined = assertWorkspaceConfinedPath(canonicalRoot, candidate, { rejectSymlinkLeaf: true });
        validatedExplicitManaged.push(confined.relativePath);
        sessionManagedPaths.add(confined.relativePath);
      }
    }

    // A home folder kept in git (dotfiles) is one with very many files that git does not track, and git would list them all.
    const isHome = canonicalRoot === canonicalWorkspaceRoot(homedir());
    const gitRepo = isHome || gitInFolder(canonicalRoot) !== "open" ? undefined : await detectGitRepo(canonicalRoot, timeoutMs);
    if (gitRepo !== undefined) {
      sureDevice ??= deviceWithChangeTimes(gitRepo.gitDir);
      const [trackedFiles, untrackedFiles] = await Promise.all(
        [[], ["--others", "--exclude-standard"]].map((which) => listGitFiles(canonicalRoot, which, timeoutMs))) as [string[], string[]];
      const explicitSet = new Set(validatedExplicitManaged);

      if (!baselineInitialized) {
        for (const rel of untrackedFiles) {
          if (!explicitSet.has(rel) && !sessionManagedPaths.has(rel)) {
            initialBaselineUntracked.add(rel);
          }
        }
        baselineInitialized = true;
      }

      // Any untracked file that was NOT pre-existing at session start (or was explicitly managed)
      // becomes part of session-managed scope for this and subsequent checkpoints.
      const baselineUntracked = new Set<string>();
      for (const rel of untrackedFiles) {
        if (initialBaselineUntracked.has(rel) && !explicitSet.has(rel) && !sessionManagedPaths.has(rel)) {
          if (!alsoHeld.includes(rel)) baselineUntracked.add(rel);
        } else {
          sessionManagedPaths.add(rel);
        }
      }

      const candidatePaths = new Set<string>([
        ...trackedFiles,
        ...sessionManagedPaths,
        ...validatedExplicitManaged,
        ...alsoHeld
      ]);
      const sortedCandidates = [...candidatePaths].sort();

      const files: Array<{ readonly relPath: string; readonly absPath: string; readonly repoRelPath: string; readonly mode: "100644" | "100755"; readonly look?: string }> = [];
      const device = await sureDevice;
      const startedAt = Date.now();
      const find = fileFinder(canonicalRoot);
      for (const candidate of sortedCandidates) {
        const found = find(candidate);
        if (found === undefined) {
          continue;
        }
        const { relPath, absPath } = found;
        let stat;
        try {
          stat = lstatSync(absPath, { bigint: true });
        } catch {
          continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
          continue;
        }
        const repoRelPath = gitRepo.workspacePrefix.length === 0
          ? relPath
          : `${gitRepo.workspacePrefix}/${relPath}`;
        files.push({
          relPath,
          absPath,
          repoRelPath,
          mode: fileModeForStat(Number(stat.mode)),
          ...(stat.dev === device && isSettled(stat, startedAt) ? { look: lookOf(stat) } : {})
        });
      }

      /** Stores the files that git does not have yet, as they are on disk, and the list of all of them as a tree. */
      const store = async (known: ReadonlyMap<string, StoredFile>) => {
        const stored = new Map<string, StoredFile>();
        const oids = new Map<string, string>();
        for (const file of files) {
          const before = known.get(file.absPath);
          if (before === undefined || before.look !== file.look || startedAt - before.storedAt > STORE_AGAIN_AFTER_MS) continue;
          oids.set(file.absPath, before.oid);
          stored.set(file.absPath, before);
        }
        const unknown = files.filter((file) => !oids.has(file.absPath));
        // Git reads one name per line.
        const listed = unknown.filter((file) => !/[\r\n]/u.test(file.absPath));
        const others = unknown.filter((file) => /[\r\n]/u.test(file.absPath));
        for (const [batch, how] of [[listed, ["--stdin-paths"]], ...others.map((file) => [[file], ["--", file.absPath]] as const)] as const) {
          if (batch.length === 0) continue;
          const output = await execGit(["--no-optional-locks", "hash-object", "-w", "--no-filters", ...how], {
            cwd: gitRepo.gitTopLevel,
            timeoutMs,
            idleTimeout: true,
            maxBufferBytes: 1024 + batch.length * 66,
            ...(how.length === 1 ? { input: batch.map((file) => `${file.absPath}\n`).join("") } : {})
          });
          const lines = splitLiteral(output, "\n").filter((line) => line.length > 0);
          if (lines.length !== batch.length) {
            throw new Error(`git hash-object returned ${lines.length} OIDs for ${batch.length} files.`);
          }
          for (const [at, file] of batch.entries()) {
            const oid = lines[at]!.trim();
            oids.set(file.absPath, oid);
            if (file.look !== undefined) stored.set(file.absPath, { oid, look: file.look, storedAt: startedAt });
          }
        }
        const tempIndexPath = path.join(tmpdir(), `omega-rewind-index-${randomUUID()}`);
        const index = {
          cwd: gitRepo.gitTopLevel,
          timeoutMs,
          env: { GIT_INDEX_FILE: tempIndexPath }
        };
        try {
          await execGit(["--no-optional-locks", "update-index", "-z", "--index-info"], {
            ...index,
            input: files.map((file) => `${file.mode} ${oids.get(file.absPath)}\t${file.repoRelPath}\0`).join("")
          });
          // Git refuses this when it does not have one of the objects.
          const treeOid = (await execGit(["--no-optional-locks", "write-tree"], index)).trim();
          return { treeOid, oids, stored };
        } finally {
          try {
            rmSync(tempIndexPath, { force: true });
          } catch {
            // Best-effort cleanup of temp index.
          }
        }
      };
      // Someone can have deleted the objects of the last save (`git gc --prune=now`): then every file is stored again.
      const known = storedFiles;
      const { treeOid, oids, stored } = await store(known).catch((error: unknown) => {
        if (known.size === 0 || (error instanceof GitExecError && error.timedOut)) throw error;
        return store(new Map());
      });
      storedFiles = stored;
      return {
        kind: "git",
        id,
        turnIndex,
        createdAt,
        ...(label !== undefined ? { label } : {}),
        treeOid,
        gitTopLevel: gitRepo.gitTopLevel,
        entries: new Map(files.map((file) => [file.relPath, { oid: oids.get(file.absPath)!, mode: file.mode }])),
        baselineUntracked
      };
    }

    // Non-git fallback: capture bounded in-memory file manifest of workspace-confined files.
    const explicitScopeOnly = explicitManaged !== undefined && explicitManaged.length > 0;
    const startedAt = Date.now();
    // Half of the time to find the files, and half to read those that were found.
    const waitMs = options.waitBeforeCommandMs ?? (isHome ? WAIT_BEFORE_COMMAND_IN_HOME_MS : WAIT_BEFORE_COMMAND_MS);
    const halfLimit = (): TimeLimit => beforeCommand ? timeLimit(waitMs / 2) : NO_LIMIT;
    const { files: allWalkedFiles, notSeen } = await walkWorkspaceRegularFiles(canonicalRoot, halfLimit());
    const scopePaths = explicitScopeOnly
      ? [...new Set([...validatedExplicitManaged, ...sessionManagedPaths])].sort()
      : [...new Set([...allWalkedFiles, ...sessionManagedPaths, ...alsoHeld])].sort();
    const scopeSet = new Set(scopePaths);
    const baselineUntracked = new Set<string>();
    if (explicitScopeOnly) {
      for (const rel of allWalkedFiles) {
        if (!scopeSet.has(rel)) {
          baselineUntracked.add(rel);
        }
      }
    }
    const entries = new Map<string, ManifestFileEntry>();
    const tooLarge = new Set<string>();
    const largeFiles = new Set<bigint>();
    const heldFiles = new Set<string>();
    const held = new Set(alsoHeld);
    let totalBytes = 0;
    let allRead = true;
    const limit = halfLimit();
    const find = fileFinder(canonicalRoot);
    const notRead = (relPath: string): void => {
      tooLarge.add(relPath);
      allRead = false;
    };
    // The files that the agent wrote in this session are read however long it takes.
    const inTime = <T>(relPath: string, look: Promise<T>): Promise<T | undefined> => sessionManagedPaths.has(relPath) ? look : limit.within(look);
    for (let at = 0; at < scopePaths.length; at += FILES_TOGETHER) {
      const together = await Promise.all(scopePaths.slice(at, at + FILES_TOGETHER).map(async (relPath) => {
        if (limit.passed() && !sessionManagedPaths.has(relPath)) return notRead(relPath);
        const found = find(relPath);
        if (found === undefined) return;
        const stat = await inTime(relPath, lstat(found.absPath, { bigint: true }).catch(() => null));
        if (stat === undefined) return notRead(found.relPath);
        return stat?.isFile() === true ? { relPath, found, stat } : undefined;
      }));
      // Which files still fit is decided in the order of the list and not in the order in which the disk answers. So a folder that did
      // not change has the same files left out of each checkpoint.
      const fitting = together.filter((file) => file !== undefined).filter(({ relPath, found, stat }) => {
        const size = Number(stat.size);
        // What a restore is about to change is held at any size, as /redo has it only from here.
        const fits = held.has(relPath) || (size <= MAX_MANIFEST_FILE_BYTES && totalBytes + size <= MAX_MANIFEST_TOTAL_BYTES);
        if (fits) totalBytes += size;
        else {
          tooLarge.add(found.relPath);
          largeFiles.add(stat.ino);
        }
        return fits;
      });
      await Promise.all(fitting.map(async ({ relPath, found, stat }) => {
        const content = await inTime(relPath, readFile(found.absPath));
        if (content === undefined) return notRead(found.relPath);
        for (const key of sameFileKeys(found.relPath, stat)) heldFiles.add(key);
        entries.set(found.relPath, { content, mode: fileModeForStat(Number(stat.mode)) });
      }));
    }

    return {
      kind: "manifest",
      id,
      turnIndex,
      createdAt,
      ...(label !== undefined ? { label } : {}),
      entries,
      baselineUntracked,
      explicitScopeOnly,
      leftOut: { tooLarge, largeFiles, notSeen: allRead ? notSeen : [""], lookedAt: scopeSet, heldFiles, startedAt }
    };
  };

  /**
   * Puts the files that a call names into a checkpoint that did not get to them, however long it takes. One that changed since the
   * checkpoint began is no longer the file from before the turn: it stays out. So does one that a tool made since. That is known from
   * its first call and not from the dates: the clock of a disk can be behind, by milliseconds or by whole seconds.
   */
  const holdNamedFiles = async (snapshot: InternalSnapshot, named: readonly string[]): Promise<void> => {
    if (snapshot.kind !== "manifest") return;
    const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
    const { entries, leftOut: { tooLarge, heldFiles, startedAt } } = snapshot;
    await Promise.all(named.map(async (candidate) => {
      const rel = normalizeManagedCandidateToRelative(canonicalRoot, candidate);
      const found = rel === undefined || entries.has(rel) ? undefined : fileFinder(canonicalRoot)(rel);
      const stat = found === undefined ? undefined : await lstat(found.absPath, { bigint: true }).catch(() => undefined);
      if (found === undefined || stat?.isFile() !== true || Number(stat.size) > MAX_MANIFEST_FILE_BYTES || Number(stat.ctimeMs) >= startedAt || isMadeNew(snapshot, rel!)) return;
      const content = await readFile(found.absPath).catch(() => undefined);
      if (content === undefined) return;
      for (const key of sameFileKeys(found.relPath, stat)) heldFiles.add(key);
      entries.set(found.relPath, { content, mode: fileModeForStat(Number(stat.mode)) });
      tooLarge.delete(found.relPath);
    }));
  };

  const resolveCurrentWorkspacePaths = async (
    canonicalRoot: string,
    snapshot: InternalSnapshot
  ): Promise<{ readonly currentPaths: ReadonlySet<string>; readonly preservedUntracked: readonly string[] }> => {
    const preserved = new Set<string>();
    const currentPaths = new Set<string>();

    if (snapshot.kind === "git") {
      const tracked = await listGitFiles(canonicalRoot, [], timeoutMs);
      const untracked = await listGitFiles(canonicalRoot, ["--others", "--exclude-standard"], timeoutMs);
      for (const rel of tracked) {
        currentPaths.add(rel);
      }
      for (const rel of untracked) {
        if (snapshot.baselineUntracked.has(rel) && !snapshot.entries.has(rel)) {
          preserved.add(rel);
          continue;
        }
        currentPaths.add(rel);
      }
      for (const rel of snapshot.entries.keys()) {
        const confined = tryConfineWorkspacePath(canonicalRoot, rel, false);
        if (confined !== undefined && existsSync(confined.absolutePath)) {
          currentPaths.add(rel);
        }
      }
    } else {
      const { files: walked } = await walkWorkspaceRegularFiles(canonicalRoot);
      for (const rel of walked) {
        if (snapshot.baselineUntracked.has(rel) && !snapshot.entries.has(rel)) {
          preserved.add(rel);
          continue;
        }
        if (snapshot.explicitScopeOnly && !snapshot.entries.has(rel) && !sessionManagedPaths.has(rel)) {
          preserved.add(rel);
          continue;
        }
        currentPaths.add(rel);
      }
    }

    return {
      currentPaths,
      preservedUntracked: [...preserved].sort()
    };
  };

  const nameOf = (canonicalRoot: string, file: string): string => {
    const below = pathBelow(file, canonicalRoot);
    return below === undefined ? file : splitLiteral(below.slice(1), path.sep).join("/");
  };

  const nameMove = (canonicalRoot: string, move: FileMove): { readonly from: string; readonly to: string; readonly copy: boolean } => {
    const end = lstatSync(move.to).isDirectory() ? "/" : "";
    return { from: nameOf(canonicalRoot, move.from) + end, to: nameOf(canonicalRoot, move.to) + end, copy: move.copy };
  };

  const isMadeNew = (snapshot: InternalSnapshot, rel: string): boolean =>
    firstNamed.get(rel)?.find((entry) => entry.turnIndex >= snapshot.turnIndex)?.wasOnDisk === false;

  /**
   * After a move was left in place, not every checkpoint text comes back, so a file that this restore would delete or
   * write over may be the only one with its text. Judged on the whole list, and again until no more files stay.
   */
  const findOnlyCopies = async (
    canonicalRoot: string,
    snapshot: InternalSnapshot,
    plan: {
      readonly paths: readonly string[];
      readonly deleted: readonly string[];
      readonly modified: readonly string[];
      readonly targets: ReadonlyMap<string, { readonly bytes: Buffer }>;
      readonly isAtMovedPath: (rel: string) => boolean;
      /** Paths where a file stays that the checkpoint does not hold. */
      readonly notHeld: readonly string[];
      readonly hasMoves: boolean;
    }
  ): Promise<Set<string>> => {
    const kept = new Set<string>();
    if (plan.deleted.length + plan.modified.length === 0) return kept;
    // The files that stay can be very large, and their texts are not needed.
    const present = readTexts(canonicalRoot, plan.paths.filter((rel) => !plan.notHeld.includes(rel)));
    const targets = [...plan.targets].map(([rel, { bytes }]) => ({ rel, text: textKey(bytes) }));
    // Checkpoint texts that do not come back to their own path.
    const oldTexts = new Set<string | undefined>();
    for (const rel of [...present.map((file) => file.rel).filter(plan.isAtMovedPath), ...plan.notHeld]) oldTexts.add(textKey((await readSnapshotBytes(snapshot, rel))?.bytes ?? Buffer.alloc(0)));
    for (let seen = -1; seen < kept.size;) {
      seen = kept.size;
      const going = new Set([...plan.deleted, ...plan.modified].filter((rel) => !kept.has(rel)));
      const after = new Set([...textsThatStay(present, going), ...targets.filter(({ rel }) => !kept.has(rel)).map(({ text }) => text)]);
      for (const { rel, text } of present) {
        if (!going.has(rel) || text === undefined || after.has(text)) continue;
        if (oldTexts.has(text) || (plan.hasMoves && plan.deleted.includes(rel) && !isMadeNew(snapshot, rel))) {
          kept.add(rel);
          oldTexts.add(targets.find((target) => target.rel === rel)?.text);
        }
      }
    }
    return kept;
  };

  const computeDiff = async (
    canonicalRoot: string,
    snapshot: InternalSnapshot,
    includeUnscoped: boolean,
    // Not for `/redo`: it first checks that nothing changed since the restore, and takes back only that.
    leavesMovedPaths = true,
    only?: ReadonlySet<string>
  ): Promise<{
    readonly diff: RewindDiffSummary;
    readonly targetContents: ReadonlyMap<string, { readonly bytes: Buffer; readonly mode: "100644" | "100755" }>;
    readonly broughtBack: readonly string[];
  }> => {
    const { currentPaths, preservedUntracked } = await resolveCurrentWorkspacePaths(canonicalRoot, snapshot);
    const leftOut = snapshot.kind === "manifest" ? snapshot.leftOut : undefined;
    // Where a walk does not see every file, then or now, it also misses some that a tool or a restore put there.
    const seesAll = leftOut?.notSeen.length === 0 && currentPaths.size < MAX_MANIFEST_FILES;
    const alsoLookAt = leftOut === undefined ? [] : seesAll ? leftOut.tooLarge : [...leftOut.lookedAt, ...sessionManagedPaths];
    const isFileInWorkspace = (rel: string): boolean => {
      const confined = tryConfineWorkspacePath(canonicalRoot, rel, true);
      return confined !== undefined && statAt(confined.absolutePath)?.isFile() === true;
    };
    const knownPaths = new Set([...snapshot.entries.keys(), ...currentPaths]);
    // A link or a file can be in the place of one of these, or of its folder, by now: that is no reason to stop.
    const unionPaths = [...new Set([...knownPaths, ...[...alsoLookAt].filter((rel) => !knownPaths.has(rel) && isFileInWorkspace(rel))])]
      .filter((rel) => only?.has(rel) !== false).sort();
    const undoneMoves = leavesMovedPaths ? fileMoves.filter((move) => move.turnIndex >= snapshot.turnIndex) : [];
    const moves = joinFileMoves(undoneMoves).filter((move) => fileIdentity(move.to) !== undefined);
    const identities = (files: readonly string[]): ReadonlySet<string | undefined> => new Set(files.map(fileIdentity));
    const newPaths = identities(moves.map((move) => move.to));
    // What is at such a path may be the only copy, whatever tool named the path before or since.
    const movedPaths = identities(undoneMoves.flatMap((move) => move.copy ? [move.to] : [move.from, move.to]));
    const isAtOrBelow = (file: string, places: ReadonlySet<string | undefined>): boolean => {
      for (let at = file; places.size > 0 && at.length > canonicalRoot.length; at = path.dirname(at)) {
        if (places.has(fileIdentity(at))) return true;
      }
      return false;
    };
    const keptAtMovedPaths: string[] = [];
    const keptNotInCheckpoint: string[] = [];
    /** Whether a changed file stays because a move used its path. It is named here unless a move above names it. */
    const staysAtMovedPath = async (relPath: string, file: string): Promise<boolean> => {
      if (!isAtOrBelow(file, movedPaths)) return false;
      if (newPaths.has(fileIdentity(file))) return true;
      // In a moved folder the folder's name says enough for a file that came with it as the checkpoint holds it.
      const folder = moves.find((move) => pathBelow(file, move.to) !== undefined);
      const held = folder === undefined ? undefined
        : await readSnapshotBytes(snapshot, nameOf(canonicalRoot, folder.from + (pathBelow(file, folder.to) ?? "")));
      if (held === undefined || !readFileSync(file).equals(held.bytes)) keptAtMovedPaths.push(relPath);
      return true;
    };

    const added: string[] = [];
    let modified: string[] = [];
    let deleted: string[] = [];
    let notRestoredByDefault: string[] = [];
    let entries: RewindFileDiffEntry[] = [];
    const keptNotHeld: string[] = [];
    const targetContents = new Map<string, { readonly bytes: Buffer; readonly mode: "100644" | "100755" }>();

    let totalLinesAdded = 0;
    let totalLinesRemoved = 0;

    const isNamed = (rel: string): boolean => explicitlyTrackedPaths.has(rel) || (!leavesMovedPaths && lastBroughtBack.has(rel));
    // Never touch or delete user-edited/user-created files outside agent-managed paths when
    // explicit agent-managed paths have been tracked during the session.
    const isOutOfScope = (rel: string): boolean => explicitlyTrackedPaths.size > 0 && !untrackedMutationSeen && !isNamed(rel);
    const goneNotHeld = [...leftOut?.tooLarge ?? []].filter((rel) => !isOutOfScope(rel) && !isFileInWorkspace(rel));
    for (const relPath of unionPaths) {
      if (isOutOfScope(relPath)) continue;
      const inSnapshot = snapshot.entries.has(relPath);
      const confined = assertWorkspaceConfinedPath(canonicalRoot, relPath, { rejectSymlinkLeaf: true });

      let existsNow = false;
      let currentBytes: Buffer | undefined;
      try {
        const stat = lstatSync(confined.absolutePath, { bigint: true });
        if (stat.isSymbolicLink()) {
          throw new RewindWorkspaceConfinementError(relPath, "symlink-escape", `Refused symlink target during diff: ${relPath}`);
        }
        if (stat.isFile()) {
          if (only === undefined && leftOut !== undefined && isLeftOut(leftOut, relPath, stat, !inSnapshot && !(leavesMovedPaths && isMadeNew(snapshot, relPath)))) {
            keptNotHeld.push(relPath);
            continue;
          }
          existsNow = true;
          currentBytes = readFileSync(confined.absolutePath);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
          throw error;
        }
      }

      if ((untrackedMutationSeen || unheldWriteSeen) && !includeUnscoped && !isNamed(relPath)) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        const changed = snapFile === undefined
          ? existsNow && !snapshot.baselineUntracked.has(relPath)
          : currentBytes === undefined || !currentBytes.equals(snapFile.bytes);
        if (changed) {
          notRestoredByDefault.push(relPath);
          if (existsNow) await staysAtMovedPath(relPath, confined.absolutePath);
        }
        continue;
      }

      if (inSnapshot && !existsNow) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        if (snapFile === undefined) continue;
        targetContents.set(relPath, snapFile);
        const fileDiff = buildUnifiedFileDiff(relPath, "added", undefined, snapFile.bytes);
        added.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      } else if (!inSnapshot && existsNow) {
        // Extra defense: never delete a file present in the snapshot's baseline untracked set.
        if (snapshot.baselineUntracked.has(relPath)) {
          continue;
        }
        if (await staysAtMovedPath(relPath, confined.absolutePath)) continue;
        // Something else made it, for example `mv` in a shell: it may be the only copy. A file a tool made new goes.
        const named = leavesMovedPaths ? firstNamed.get(relPath)?.find((entry) => entry.turnIndex >= snapshot.turnIndex) : undefined;
        if (named?.wasOnDisk === true) {
          keptNotInCheckpoint.push(relPath);
          continue;
        }
        const fileDiff = buildUnifiedFileDiff(relPath, "deleted", currentBytes, undefined);
        deleted.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      } else if (inSnapshot && existsNow && currentBytes !== undefined) {
        const snapFile = await readSnapshotBytes(snapshot, relPath);
        if (snapFile === undefined) continue;
        if (Buffer.compare(currentBytes, snapFile.bytes) === 0 || await staysAtMovedPath(relPath, confined.absolutePath)) {
          continue;
        }
        targetContents.set(relPath, snapFile);
        const fileDiff = buildUnifiedFileDiff(relPath, "modified", currentBytes, snapFile.bytes);
        modified.push(relPath);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
      }
    }

    const broughtBack: string[] = [];
    // A file that the checkpoint does not hold can keep a path from getting its text back, as a moved one can.
    const onlyCopies = undoneMoves.length === 0 && !keptNotHeld.some((rel) => snapshot.entries.has(rel)) ? new Set<string>() : await findOnlyCopies(canonicalRoot, snapshot, {
      paths: unionPaths,
      deleted,
      modified,
      targets: targetContents,
      isAtMovedPath: (rel) => isAtOrBelow(path.join(canonicalRoot, rel), movedPaths),
      notHeld: keptNotHeld,
      hasMoves: undoneMoves.length > 0
    });
    if (onlyCopies.size > 0) {
      const goes = (rel: string): boolean => !onlyCopies.has(rel);
      deleted = deleted.filter(goes);
      modified = modified.filter(goes);
      entries = entries.filter((entry) => goes(entry.path));
      totalLinesAdded = entries.reduce((sum, entry) => sum + entry.linesAdded, 0);
      totalLinesRemoved = entries.reduce((sum, entry) => sum + entry.linesRemoved, 0);
      for (const rel of onlyCopies) targetContents.delete(rel);
    }

    // A command moved a file over one that this restore takes back: the last text of the first goes with it, so that one comes back too.
    const missing = notRestoredByDefault.filter((rel) => snapshot.entries.has(rel) && statAt(path.join(canonicalRoot, rel)) === undefined);
    if (leavesMovedPaths && missing.length > 0 && deleted.length + modified.length > 0) {
      const going = new Set([...deleted, ...modified]);
      const present = readTexts(canonicalRoot, unionPaths);
      const taken = new Set([
        ...present.filter(({ rel }) => going.has(rel)).map(({ text }) => text),
        ...[...going].flatMap((rel) => (firstNamed.get(rel) ?? []).filter((entry) => entry.turnIndex >= snapshot.turnIndex).map(({ text }) => text))
      ]);
      const after = new Set([...textsThatStay(present, going), ...[...targetContents.values()].map(({ bytes }) => textKey(bytes))]);
      for (const rel of missing) {
        const held = await readSnapshotBytes(snapshot, rel);
        const text = held === undefined ? undefined : textKey(held.bytes);
        if (held === undefined || text === undefined || !taken.has(text) || after.has(text)) continue;
        targetContents.set(rel, held);
        const fileDiff = buildUnifiedFileDiff(rel, "added", undefined, held.bytes);
        added.push(rel);
        entries.push(fileDiff);
        totalLinesAdded += fileDiff.linesAdded;
        totalLinesRemoved += fileDiff.linesRemoved;
        notRestoredByDefault = notRestoredByDefault.filter((other) => other !== rel);
        broughtBack.push(rel);
      }
    }

    let combinedDiff = entries
      .map((entry) => entry.unifiedDiff)
      .filter((chunk) => chunk.length > 0)
      .join("\n");
    if (combinedDiff.length > MAX_UNIFIED_DIFF_CHARS) {
      const omitted = combinedDiff.length - MAX_UNIFIED_DIFF_CHARS;
      combinedDiff = `${combinedDiff.slice(0, MAX_UNIFIED_DIFF_CHARS)}\n[... ${omitted} chars omitted ...]`;
    }

    const isBack = async (rel: string): Promise<boolean> => {
      const file = path.join(canonicalRoot, rel);
      const held = await readSnapshotBytes(snapshot, rel);
      return held !== undefined && statAt(file)?.isFile() === true && readFileSync(file).equals(held.bytes);
    };
    const overwritten = new Set(undoneMoves.filter((move) => move.replaced).map((move) => nameOf(canonicalRoot, move.to)));
    // Also a file that was deleted first, so that nothing was at the path when the move came. One that moved on itself is named there.
    const takenPaths = identities(undoneMoves.map((move) => move.to));
    for (const rel of undoneMoves.length === 0 ? [] : snapshot.entries.keys()) {
      const file = path.join(canonicalRoot, rel);
      if (fileIdentity(file) !== undefined && isAtOrBelow(file, takenPaths)
        && !moves.some((move) => !move.copy && pathBelow(file, move.from) !== undefined)) overwritten.add(rel);
    }
    for (const rel of overwritten) if (added.includes(rel) || await isBack(rel)) overwritten.delete(rel);

    const calls = new Map<string, RewindUnrevertedCall>();
    for (const { name, kind, count, turnIndex } of unrevertedCalls) {
      if (turnIndex < snapshot.turnIndex) continue;
      const key = `${kind} ${name}`;
      calls.set(key, { name, kind, count: count + (calls.get(key)?.count ?? 0) });
    }
    const diff: RewindDiffSummary = {
      protocol: REWIND_CHECKPOINT_PROTOCOL,
      checkpointId: snapshot.id,
      backend: snapshot.kind,
      ...(snapshot.kind === "git" ? { treeOid: snapshot.treeOid } : {}),
      turnIndex: snapshot.turnIndex,
      added,
      modified,
      deleted,
      preservedUntracked,
      notRestoredByDefault,
      ...(calls.size > 0 ? { unrevertedCalls: [...calls.values()] } : {}),
      ...(moves.length > 0 ? { movesNotUndone: moves.map((move) => nameMove(canonicalRoot, move)) } : {}),
      ...(overwritten.size > 0 ? { overwrittenByMoves: [...overwritten].sort() } : {}),
      ...(keptAtMovedPaths.length > 0 ? { keptAtMovedPaths } : {}),
      ...(keptNotInCheckpoint.length > 0 ? { keptNotInCheckpoint } : {}),
      ...(keptNotHeld.length > 0 ? { keptNotHeld } : {}),
      ...(goneNotHeld.length > 0 ? { goneNotHeld } : {}),
      ...(onlyCopies.size > 0 ? { keptOnlyCopies: [...onlyCopies].sort() } : {}),
      totalFilesChanged: entries.length,
      linesAdded: totalLinesAdded,
      linesRemoved: totalLinesRemoved,
      entries,
      unifiedDiff: combinedDiff
    };
    return { diff, targetContents, broughtBack };
  };

  const resolveTargetSlot = (turnsAgo: number): { readonly targetIndex: number; readonly snapshot?: InternalSnapshot } | undefined => {
    if (!Number.isSafeInteger(turnsAgo) || turnsAgo < 1) {
      return undefined;
    }
    if (turnSlots.length === 0) {
      return undefined;
    }
    const targetIndex = Math.max(0, turnSlots.length - turnsAgo);
    for (let index = targetIndex; index < turnSlots.length; index += 1) {
      const candidate = turnSlots[index]?.snapshot;
      if (candidate !== undefined) {
        return { targetIndex, snapshot: candidate };
      }
    }
    return { targetIndex };
  };

  const runRestoreOrPreview = async (
    turnsAgo: number,
    restoreOptions?: RestoreRewindOptions
  ): Promise<RewindRestoreResult> => {
    const dryRun = restoreOptions !== undefined && ownField(restoreOptions, "dryRun") === true;
    const trimTurns = restoreOptions !== undefined && ownField(restoreOptions, "trimTurns") === true;
    const includeUnscoped = restoreOptions !== undefined && ownField(restoreOptions, "includeUnscoped") === true;

    if (!Number.isSafeInteger(turnsAgo) || turnsAgo < 1) {
      return { applied: false, dryRun, reason: "invalid-turns" };
    }
    if (turnSlots.length === 0) {
      return { applied: false, dryRun, reason: "no-checkpoints" };
    }
    const resolved = resolveTargetSlot(turnsAgo);
    if (resolved === undefined) {
      return { applied: false, dryRun, reason: "no-checkpoints" };
    }
    if (resolved.snapshot === undefined) {
      return { applied: false, dryRun, reason: "no-file-changes" };
    }

    const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
    const written = new WrittenFiles(canonicalRoot);
    const namedAtFirst = new Map(firstNamed);
    try {
      const { diff, targetContents, broughtBack } = await computeDiff(canonicalRoot, resolved.snapshot, includeUnscoped);
      const checkpoint = toPublicRecord(resolved.snapshot);

      if (dryRun) {
        return {
          applied: false,
          dryRun: true,
          checkpoint,
          diff
        };
      }
      // Nothing to write: keep the backup of an earlier restore, so /redo can still re-apply it.
      if (diff.entries.length === 0) {
        return { applied: false, dryRun: false, checkpoint, diff, reason: "no-file-changes" };
      }

      // Preflight confinement verification on every path before mutating a single byte.
      const resolvedMutations: Array<{ readonly entry: RewindFileDiffEntry; readonly confined: WorkspaceConfinedPath }> = [];
      for (const entry of diff.entries) {
        const confined = assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
        assertNoFolderInPlace(entry, confined.absolutePath);
        resolvedMutations.push({ entry, confined });
      }

      // Capture a pre-restore backup snapshot before mutating files so the restore can be redone.
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      const touched = diff.entries.map((entry) => entry.path);
      lastTouched = new Set(touched);
      lastPreRestoreSnapshot = await captureSnapshotInternal(resolved.snapshot.turnIndex, {
        label: `pre-rewind-backup-${resolved.snapshot.id}`
      }, touched);
      lastRestoreIncludedUnscoped = includeUnscoped;
      lastBroughtBack = new Set(broughtBack);

      for (const { entry, confined } of resolvedMutations) {
        if (entry.change === "deleted") {
          if (resolved.snapshot.baselineUntracked.has(entry.path)) {
            continue;
          }
          try {
            const stat = lstatSync(confined.absolutePath);
            if (stat.isSymbolicLink()) {
              throw new RewindWorkspaceConfinementError(entry.path, "symlink-escape", `Refused to unlink symlink: ${entry.path}`);
            }
            written.willChange(confined);
            unlinkSync(confined.absolutePath);
            firstNamed.delete(entry.path); // what comes to this path next is another file
            removeEmptyParentDirectories(canonicalRoot, confined.absolutePath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
              throw error;
            }
          }
        } else {
          const snapFile = targetContents.get(entry.path);
          if (snapFile === undefined) continue;
          // Ensure parent directories exist and remain strictly confined.
          written.willChange(confined);
          written.makeFolderOf(confined.absolutePath);
          // Re-verify confinement right before writing.
          assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
          writeFileSync(confined.absolutePath, snapFile.bytes);
          if (process.platform !== "win32" && snapFile.mode === "100755") {
            try {
              chmodSync(confined.absolutePath, 0o755);
            } catch {
              // Best-effort executable bit restore.
            }
          }
        }
      }

      lastPostRestoreSnapshot = await captureSnapshotInternal(resolved.snapshot.turnIndex, {
        label: `post-rewind-${resolved.snapshot.id}`
      }, touched);

      if (trimTurns) {
        turnSlots.splice(resolved.targetIndex);
      }

      return {
        applied: true,
        dryRun: false,
        checkpoint,
        diff
      };
    } catch (error) {
      const failed = written.putBack();
      if (failed !== undefined) {
        firstNamed.clear();
        for (const [rel, named] of namedAtFirst) firstNamed.set(rel, named);
        lastPostRestoreSnapshot = undefined;
        // Nothing is left to bring back, except files that could not be put back: /redo tries those again.
        if (failed.length === 0) lastPreRestoreSnapshot = undefined;
      }
      return {
        applied: false,
        dryRun,
        reason: error instanceof RewindWorkspaceConfinementError ? "confinement-error" : "error",
        error: withRollback(error, failed, "/redo tries again")
      };
    }
  };

  return {
    workspaceRoot,
    beginTurn(turnNumber?: number): void {
      const turnIndex = turnNumber !== undefined && Number.isSafeInteger(turnNumber) && turnNumber >= 0
        ? turnNumber
        : nextTurnIndex;
      nextTurnIndex = Math.max(nextTurnIndex + 1, turnIndex + 1);
      // A new turn may write files; re-applying a pre-rewind backup afterwards would clobber that work.
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      turnSlots.push({ turnIndex });
      pruneOldSlots();
    },
    async ensureCheckpointForActiveTurn(ensureOptions?: { readonly label?: string; readonly named?: readonly string[] }): Promise<RewindCheckpointRecord | undefined> {
      if (turnSlots.length === 0) {
        this.beginTurn();
      }
      const active = turnSlots[turnSlots.length - 1]!;
      if (active.snapshot === undefined) {
        const label = ensureOptions?.label;
        active.capturing ??= captureSnapshotInternal(active.turnIndex, label !== undefined ? { label } : undefined, [], true);
        try {
          active.snapshot = await active.capturing;
        } finally {
          // Clear the settled Promise so its AsyncLocalStorage context cannot retain settled turn closures.
          delete active.capturing;
        }
        pruneOldSlots();
      }
      await holdNamedFiles(active.snapshot, ensureOptions?.named ?? []);
      return toPublicRecord(active.snapshot);
    },
    async captureCheckpoint(captureOptions?: CaptureCheckpointOptions): Promise<RewindCheckpointRecord> {
      const explicitTurn = captureOptions?.turnNumber;
      const turnIndex = explicitTurn !== undefined && Number.isSafeInteger(explicitTurn) && explicitTurn >= 0
        ? explicitTurn
        : nextTurnIndex;
      nextTurnIndex = Math.max(nextTurnIndex + 1, turnIndex + 1);
      const snapshot = await captureSnapshotInternal(turnIndex, captureOptions);
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      turnSlots.push({ turnIndex, snapshot });
      pruneOldSlots();
      return toPublicRecord(snapshot);
    },
    trackManagedPath(candidatePath: string): void {
      const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
      const rel = normalizeManagedCandidateToRelative(canonicalRoot, candidatePath);
      if (rel !== undefined && !initialBaselineUntracked.has(rel)) {
        const ownedRel = detachCheckpointString(rel);
        sessionManagedPaths.add(ownedRel);
        explicitlyTrackedPaths.add(ownedRel);
        const turnIndex = turnSlots[turnSlots.length - 1]?.turnIndex ?? nextTurnIndex;
        const earlier = firstNamed.get(ownedRel) ?? [];
        if (earlier.at(-1)?.turnIndex !== turnIndex) {
          const file = path.join(canonicalRoot, ownedRel);
          firstNamed.set(ownedRel, [...earlier, { turnIndex, wasOnDisk: fileIdentity(file) !== undefined, text: textIfReadable(file) }]);
        }
      } else {
        unheldWriteSeen = true;
      }
    },
    prepareFileMove(fromPath: string, toPath: string, copy: boolean): () => void {
      const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
      const full = (candidate: string): string =>
        path.resolve(canonicalRoot, normalizeManagedCandidateToRelative(canonicalRoot, candidate) ?? candidate);
      const [from, to] = [full(fromPath), full(toPath)];
      const there = fileIdentity(to);
      const replaced = there !== undefined && there !== fileIdentity(from);
      return () => {
        const turnIndex = turnSlots[turnSlots.length - 1]?.turnIndex ?? nextTurnIndex;
        fileMoves.push({ from, to, copy, replaced, turnIndex });
      };
    },
    noteUntrackedMutation(): void {
      untrackedMutationSeen = true;
    },
    noteUnrevertedCall({ name, kind }): void {
      const turnIndex = turnSlots[turnSlots.length - 1]?.turnIndex ?? nextTurnIndex;
      const at = unrevertedCalls.findIndex((call) => call.turnIndex === turnIndex && call.name === name && call.kind === kind);
      if (at < 0) unrevertedCalls.push({ name, kind, count: 1, turnIndex });
      else unrevertedCalls[at] = { ...unrevertedCalls[at]!, count: unrevertedCalls[at]!.count + 1 };
    },
    async previewRewind(turnsAgo: number, previewOptions?: Pick<RestoreRewindOptions, "includeUnscoped">): Promise<RewindRestoreResult> {
      return await runRestoreOrPreview(turnsAgo, { ...previewOptions, dryRun: true });
    },
    async restoreRewind(turnsAgo: number, restoreOptions?: RestoreRewindOptions): Promise<RewindRestoreResult> {
      return await runRestoreOrPreview(turnsAgo, restoreOptions);
    },
    hasRestoreToRedo(): boolean {
      return lastPreRestoreSnapshot !== undefined;
    },
    async redoLastRestore(): Promise<RewindRestoreResult> {
      if (lastPreRestoreSnapshot === undefined) {
        return { applied: false, dryRun: false, reason: "no-checkpoints" };
      }
      const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot);
      const snapshot = lastPreRestoreSnapshot;
      const written = new WrittenFiles(canonicalRoot);
      try {
        if (lastPostRestoreSnapshot !== undefined) {
          const drift = await computeDiff(canonicalRoot, lastPostRestoreSnapshot, lastRestoreIncludedUnscoped, false);
          // That snapshot holds every file /rewind touched, so one that it does not hold came to such a path since.
          const changed = [...drift.diff.entries.map((entry) => entry.path), ...(drift.diff.keptNotHeld ?? []).filter((rel) => lastTouched.has(rel))];
          if (changed.length > 0) {
            return {
              applied: false,
              dryRun: false,
              reason: "error",
              error: `files changed since /rewind (${changed.join(", ")}); redo refused so that work is kept`
            };
          }
        }
        const { diff, targetContents } = await computeDiff(canonicalRoot, snapshot, lastRestoreIncludedUnscoped, false, lastTouched);
        const checkpoint = toPublicRecord(snapshot);
        for (const entry of diff.entries) {
          assertNoFolderInPlace(entry, assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true }).absolutePath);
        }
        for (const entry of diff.entries) {
          const confined = assertWorkspaceConfinedPath(canonicalRoot, entry.path, { rejectSymlinkLeaf: true });
          if (entry.change === "deleted") {
            try {
              written.willChange(confined);
              unlinkSync(confined.absolutePath);
              removeEmptyParentDirectories(canonicalRoot, confined.absolutePath);
            } catch (error) {
              if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
            }
          } else {
            const snapFile = targetContents.get(entry.path);
            if (snapFile === undefined) continue;
            written.willChange(confined);
            written.makeFolderOf(confined.absolutePath);
            writeFileSync(confined.absolutePath, snapFile.bytes);
            if (process.platform !== "win32" && snapFile.mode === "100755") {
              try { chmodSync(confined.absolutePath, 0o755); } catch { /* best effort */ }
            }
          }
        }
        lastPreRestoreSnapshot = undefined;
        lastPostRestoreSnapshot = undefined;
        return { applied: true, dryRun: false, checkpoint, diff };
      } catch (error) {
        const failed = written.putBack();
        // The files are not as /rewind left them then, and that must not keep the next /redo from bringing them back.
        if (failed !== undefined && failed.length > 0) lastPostRestoreSnapshot = undefined;
        return {
          applied: false,
          dryRun: false,
          reason: error instanceof RewindWorkspaceConfinementError ? "confinement-error" : "error",
          error: withRollback(error, failed, "/redo tries again")
        };
      }
    },
    dropRecentTurns(count: number): void {
      if (!Number.isSafeInteger(count) || count <= 0) return;
      const remove = Math.min(count, turnSlots.length);
      turnSlots.splice(turnSlots.length - remove, remove);
    },
    listCheckpoints(): readonly RewindCheckpointRecord[] {
      const records: RewindCheckpointRecord[] = [];
      for (const slot of turnSlots) {
        if (slot.snapshot !== undefined) {
          records.push(toPublicRecord(slot.snapshot));
        }
      }
      return records;
    },
    clear(): void {
      turnSlots.length = 0;
      sessionManagedPaths.clear();
      explicitlyTrackedPaths.clear();
      fileMoves.length = 0;
      firstNamed.clear();
      unrevertedCalls.length = 0;
      untrackedMutationSeen = false;
      unheldWriteSeen = false;
      initialBaselineUntracked.clear();
      baselineInitialized = false;
      lastPreRestoreSnapshot = undefined;
      lastPostRestoreSnapshot = undefined;
      nextTurnIndex = 0;
    }
  };
}

export interface RewindCheckpointMiddlewareOptions {
  readonly store: RewindCheckpointStore;
  readonly tools: readonly ToolDefinition[];
  readonly excludedAgentIds?: ReadonlySet<string>;
}

const PATH_ARGUMENT_KEYS = ["path", "filePath", "file_path", "targetPath"] as const;

function pathArguments(call: ToolCall): string[] {
  const args: unknown = ownField(call, "arguments");
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
  return PATH_ARGUMENT_KEYS.map((key) => ownField(args as Record<string, unknown>, key)).filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** A line with one program that only prints, and nothing that could write a file or start another program. It needs no checkpoint. */
const ONLY_PRINTS = /^\s*(?:cat|date|echo|head|id|ls|printf|pwd|tail|true|uname|wc|whoami)(?:[ \t][^<>|&;$`()\r\n]*)?$/u;

function onlyPrints(call: ToolCall): boolean {
  const args: unknown = ownField(call, "arguments");
  const command: unknown = call.name === "shell" && args !== null && typeof args === "object" ? ownField(args as { readonly command?: unknown }, "command") : undefined;
  return typeof command === "string" && regExpTest(ONLY_PRINTS, command);
}

/** Notes a `file_move` call with the store: the returned function tells it that the call moved or copied something. */
function prepareMove(store: RewindCheckpointStore, call: ToolCall): ((result: ToolResult) => void) | undefined {
  const args: unknown = call.arguments;
  if (call.name !== "file_move" || args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const { from, to, copy } = { from: ownField(args, "from"), to: ownField(args, "to"), copy: ownField(args, "copy") === true };
  if (typeof from !== "string" || typeof to !== "string") return undefined;
  const settle = store.prepareFileMove?.(from, to, copy);
  return (result) => {
    const content: unknown = result.content;
    if (!result.ok || content === null || typeof content !== "object" || Array.isArray(content)) return;
    if (ownField(content, copy ? "copied" : "moved") === true) settle?.();
  };
}

/**
 * Runtime middleware that opens a turn slot before each chat agent run and captures a
 * pre-mutation workspace checkpoint right before the first non-read-only tool call executes.
 */
export function createRewindCheckpointMiddleware(options: RewindCheckpointMiddlewareOptions): RuntimeMiddleware {
  const toolsByName = new Map<string, ToolDefinition>();
  for (const tool of options.tools) {
    toolsByName.set(tool.name, tool);
  }
  const excluded = options.excludedAgentIds;

  return {
    name: "rewind-file-checkpoints",
    editsArguments: false,
    beforeAgent(invocation) {
      if (excluded?.has(invocation.agentId) === true) {
        return undefined;
      }
      try {
        options.store.beginTurn();
      } catch {
        // Checkpoint bookkeeping must never abort a turn.
      }
      return undefined;
    },
    async beforeTool(call, context) {
      if (excluded?.has(context.agent.id) === true) {
        return undefined;
      }
      const tool = toolsByName.get(call.name);
      if ((tool !== undefined && countsAsReadOnlyTool(tool)) || onlyPrints(call)) {
        return undefined;
      }
      try {
        const named = pathArguments(call);
        await whileToolWaits("not started yet: saving the files here for /rewind", () => options.store.ensureCheckpointForActiveTurn({ label: call.name, named }));
        for (const candidate of named) options.store.trackManagedPath(candidate);
        // A mutating call with no path argument (shell, terminal_exec, most MCP tools) may write anywhere.
        if (named.length === 0) options.store.noteUntrackedMutation?.();
      } catch {
        // Best-effort checkpoint capture never crashes tool execution.
      }
      return undefined;
    },
    async wrapToolCall(call, next, context) {
      let settle: ((result: ToolResult) => void) | undefined;
      try {
        if (excluded?.has(context.agent.id) !== true) settle = prepareMove(options.store, call);
      } catch {
        // Best-effort bookkeeping never keeps a tool from running.
      }
      try {
        // Here and not before the call: one that was refused did nothing.
        const kind = excluded?.has(context.agent.id) === true ? undefined : unrevertedKind(toolsByName.get(call.name), call);
        if (kind !== undefined) options.store.noteUnrevertedCall?.({ name: call.name, kind });
      } catch {
        // Best-effort bookkeeping never keeps a tool from running.
      }
      const result = await next();
      try {
        settle?.(result);
      } catch {
        // Best-effort bookkeeping never changes a tool's result.
      }
      return result;
    }
  };
}

/** A path as git writes nearly all of them: relative, `/` between the names, no empty, `.`, `..`, `.git` or `.omega` among them. It stays as it is. */
const PLAIN_PATH = /^(?!\/|[a-zA-Z]:)(?!.*(?:^|\/)(?:\.{0,2}|\.git|\.omega)(?:\/|$))[^\\\0]+$/su;

/**
 * The place of a folder of the workspace, or undefined when it does not count as one. Below a folder that is known to be real
 * only its own name is looked at. A link, a file or nothing at that name is judged by the whole rule.
 */
function folderAt(canonicalRoot: string, known: Map<string, string | undefined>, folder: string): string | undefined {
  if (known.has(folder)) return known.get(folder);
  const end = Math.max(folder.lastIndexOf("/"), 0), above = folderAt(canonicalRoot, known, folder.slice(0, end));
  let place = above === undefined ? undefined : path.join(above, folder.slice(end));
  try {
    if (place !== undefined && !lstatSync(place).isDirectory()) place = undefined;
  } catch {
    place = undefined;
  }
  place ??= tryConfineWorkspacePath(canonicalRoot, folder, true)?.absolutePath;
  known.set(folder, place);
  return place;
}

/** What kind of call it is whose effect a restore of files cannot take back; undefined for one that only reads or only writes files here. */
function unrevertedKind(tool: ToolDefinition | undefined, call: ToolCall): RewindUnrevertedCall["kind"] | undefined {
  if (call.name === "shell" || call.name === "terminal_exec") return onlyPrints(call) ? undefined : "shell";
  // A tool that came after the list was made, such as one of an MCP server that was connected later.
  if (tool === undefined) return regExpTest(/mcp/iu, call.name) ? "mcp" : "external";
  if (countsAsReadOnlyTool(tool)) return undefined;
  const annotations = ownField(tool, "annotations");
  const source = approvalToolSource(annotations === undefined ? { toolName: tool.name } : { toolName: tool.name, annotations });
  if (source === "mcp") return "mcp";
  const isElsewhere = source === "openapi" || source === "a2a" || source === "remote";
  return isElsewhere || (annotations !== undefined && ownField(annotations, "openWorld") === true) ? "external" : undefined;
}

/** The files that a restore writes or deletes, as they were before. When a later one fails, all of them are put back. */
class WrittenFiles {
  private readonly before: Array<{ readonly at: WorkspaceConfinedPath; readonly file?: { readonly bytes: Buffer; readonly mode: number } }> = [];
  private readonly madeFolders: string[] = [];

  constructor(private readonly canonicalRoot: string) {}

  /** To be called right before the file is written or deleted. */
  willChange(at: WorkspaceConfinedPath): void {
    try {
      const { mode } = lstatSync(at.absolutePath);
      this.before.push({ at, file: { bytes: readFileSync(at.absolutePath), mode: mode & 0o7777 } });
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException | undefined)?.code))) throw error;
      this.before.push({ at });
    }
  }

  makeFolderOf(file: string): void {
    const folder = path.dirname(file);
    const first = mkdirSync(folder, { recursive: true });
    if (first === undefined) return;
    for (let made = folder; made.length >= first.length; made = path.dirname(made)) this.madeFolders.push(made);
  }

  /** Puts everything back, and names the files where that failed. Undefined when nothing was changed yet. */
  putBack(): readonly string[] | undefined {
    if (this.before.length === 0) return undefined;
    const failed: string[] = [];
    for (const { at, file } of [...this.before].reverse()) {
      try {
        if (file === undefined) {
          rmSync(at.absolutePath, { force: true });
          continue;
        }
        mkdirSync(path.dirname(at.absolutePath), { recursive: true });
        assertWorkspaceConfinedPath(this.canonicalRoot, at.relativePath, { rejectSymlinkLeaf: true });
        writeFileSync(at.absolutePath, file.bytes, { mode: file.mode });
        if (process.platform !== "win32") chmodSync(at.absolutePath, file.mode);
      } catch {
        failed.push(at.relativePath);
      }
    }
    for (const folder of this.madeFolders.sort((a, b) => b.length - a.length)) {
      try {
        rmdirSync(folder);
      } catch {
        // Something else is in it by now.
      }
    }
    return failed;
  }
}

/** Why a restore failed and, when it had changed files by then, what became of them. */
function withRollback(error: unknown, failed: readonly string[] | undefined, next: string): string {
  const why = error instanceof Error ? error.message : String(error);
  if (failed === undefined) return why;
  return failed.length === 0
    ? `${why}. Automatic rollback: every file is as it was before.`
    : `${why}. Automatic rollback could not put back ${failed.join(", ")}; ${next}.`;
}
