/**
 * Working-Tree Hygiene Guard (`WorkingTreeHygieneGuard`).
 *
 * Cross-checks `git status` against the set of paths intentionally edited by the agent
 * (e.g. from a `MutationLedger` or edit-tool tracker) plus any pre-session dirty baseline.
 * Identifies and optionally reverts unintentional side-effect mutations left by test
 * runners or build tools (mutated tracked fixtures, binary/database state files, or
 * CRLF-only line-ending drift) so final git diffs remain surgical and cleanly applicable.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export type DirtyPathCategory =
  | "intentional"
  | "pre_existing"
  | "side_effect_tracked"
  | "side_effect_untracked";

export type SideEffectReason =
  | "binary_or_state_file"
  | "line_ending_only"
  | "unintended_tracked_mutation"
  | "untracked_artifact";

export interface ClassifiedDirtyPath {
  readonly path: string;
  readonly gitStatusCode: string;
  readonly category: DirtyPathCategory;
  readonly reason?: SideEffectReason;
}

export interface WorkingTreeHygieneReport {
  readonly timestampMs: number;
  readonly dryRun: boolean;
  readonly entries: readonly ClassifiedDirtyPath[];
  readonly intentionalPaths: readonly string[];
  readonly preExistingPaths: readonly string[];
  readonly sideEffectTrackedPaths: readonly string[];
  readonly sideEffectUntrackedPaths: readonly string[];
  readonly revertedPaths: readonly string[];
  readonly revertErrors: readonly { readonly path: string; readonly error: string }[];
}

export interface WorkingTreeHygieneEvent {
  readonly type: "hygiene:reconciled";
  readonly timestampMs: number;
  readonly dryRun: boolean;
  readonly sideEffectCount: number;
  readonly revertedPaths: readonly string[];
  readonly remainingIntentionalCount: number;
}

export type WorkingTreeHygieneListener = (event: WorkingTreeHygieneEvent) => void;

export interface WorkingTreeHygieneGuardOptions {
  /** Repository root directory. */
  readonly cwd: string;
  /** Initial set of repository-relative paths intentionally edited by the agent. */
  readonly intentionalPaths?: Iterable<string>;
  /** Initial set of repository-relative paths already dirty before the session started. */
  readonly preExistingDirtyPaths?: Iterable<string>;
  /** Injectable git runner for deterministic testing. */
  readonly execGit?: GitCommandRunner;
  /** Injectable clock returning epoch ms. */
  readonly now?: () => number;
}

const BINARY_OR_STATE_EXTENSIONS = new Set([
  ".sqlite",
  ".sqlite3",
  ".db",
  ".db-journal",
  ".db-wal",
  ".db-shm",
  ".pyc",
  ".pyo",
  ".bin",
  ".dat",
  ".lock",
]);

const BINARY_OR_STATE_BASENAMES = new Set(["serial", "index.txt", "index.txt.old", "serial.old"]);

function normalizeRepoPath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function isLikelyBinaryOrStatePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath).toLowerCase();
  const segments = normalized.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (BINARY_OR_STATE_BASENAMES.has(base)) {
    return true;
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx !== -1) {
    const ext = base.slice(dotIdx);
    if (BINARY_OR_STATE_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  return false;
}

export function parseWorkingTreePorcelainStatus(stdout: string): readonly {
  readonly code: string;
  readonly path: string;
}[] {
  const results: Array<{ readonly code: string; readonly path: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    let pathPart = rawLine.slice(3).trim();
    const renameIdx = pathPart.indexOf(" -> ");
    if (renameIdx !== -1) {
      pathPart = pathPart.slice(renameIdx + 4).trim();
    }
    if (pathPart.startsWith('"') && pathPart.endsWith('"') && pathPart.length >= 2) {
      pathPart = pathPart.slice(1, -1);
    }
    if (pathPart.length > 0) {
      results.push({ code, path: normalizeRepoPath(pathPart) });
    }
  }
  return results;
}

async function defaultExecGit(
  args: readonly string[],
  cwd: string,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

export class WorkingTreeHygieneGuard {
  private readonly cwd: string;
  private readonly execGit: GitCommandRunner;
  private readonly now: () => number;
  private readonly intentional = new Set<string>();
  private readonly preExisting = new Set<string>();
  private readonly listeners = new Set<WorkingTreeHygieneListener>();

  constructor(options: WorkingTreeHygieneGuardOptions) {
    this.cwd = options.cwd;
    this.execGit = options.execGit ?? defaultExecGit;
    this.now = options.now ?? (() => Date.now());
    if (options.intentionalPaths) {
      this.addIntentionalPaths(options.intentionalPaths);
    }
    if (options.preExistingDirtyPaths) {
      for (const p of options.preExistingDirtyPaths) {
        const norm = normalizeRepoPath(p);
        if (norm) this.preExisting.add(norm);
      }
    }
  }

  subscribe(listener: WorkingTreeHygieneListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Record a path intentionally mutated by an agent edit tool. */
  recordIntentionalEdit(filePath: string): void {
    const norm = normalizeRepoPath(filePath);
    if (norm) {
      this.intentional.add(norm);
    }
  }

  /** Add a batch of intentionally mutated paths (e.g. exported from a MutationLedger). */
  addIntentionalPaths(paths: Iterable<string>): void {
    for (const p of paths) {
      this.recordIntentionalEdit(p);
    }
  }

  /** Snapshot currently dirty files as pre-existing so the guard never reverts user work. */
  async captureBaseline(): Promise<readonly string[]> {
    const { stdout } = await this.execGit(["status", "--porcelain=v1"], this.cwd);
    const parsed = parseWorkingTreePorcelainStatus(stdout);
    const captured: string[] = [];
    for (const entry of parsed) {
      this.preExisting.add(entry.path);
      captured.push(entry.path);
    }
    return captured;
  }

  /** Inspect working tree without modifying any files. */
  async inspect(): Promise<WorkingTreeHygieneReport> {
    return this.reconcile({ dryRun: true });
  }

  /**
   * Classify dirty paths and revert unintentional tracked side-effect mutations
   * (unless `dryRun: true`).
   */
  async reconcile(options: { readonly dryRun?: boolean } = {}): Promise<WorkingTreeHygieneReport> {
    const dryRun = options.dryRun ?? false;
    const timestampMs = this.now();
    const { stdout } = await this.execGit(["status", "--porcelain=v1"], this.cwd);
    const parsed = parseWorkingTreePorcelainStatus(stdout);

    const entries: ClassifiedDirtyPath[] = [];
    const intentionalPaths: string[] = [];
    const preExistingPaths: string[] = [];
    const sideEffectTrackedPaths: string[] = [];
    const sideEffectUntrackedPaths: string[] = [];

    for (const item of parsed) {
      if (this.intentional.has(item.path)) {
        entries.push({ path: item.path, gitStatusCode: item.code, category: "intentional" });
        intentionalPaths.push(item.path);
        continue;
      }
      if (this.preExisting.has(item.path)) {
        entries.push({ path: item.path, gitStatusCode: item.code, category: "pre_existing" });
        preExistingPaths.push(item.path);
        continue;
      }
      if (item.code === "??") {
        entries.push({
          path: item.path,
          gitStatusCode: item.code,
          category: "side_effect_untracked",
          reason: "untracked_artifact",
        });
        sideEffectUntrackedPaths.push(item.path);
        continue;
      }

      const reason = await this.classifyTrackedSideEffectReason(item.path);
      entries.push({
        path: item.path,
        gitStatusCode: item.code,
        category: "side_effect_tracked",
        reason,
      });
      sideEffectTrackedPaths.push(item.path);
    }

    const revertedPaths: string[] = [];
    const revertErrors: Array<{ readonly path: string; readonly error: string }> = [];

    if (!dryRun && sideEffectTrackedPaths.length > 0) {
      for (const dirtyPath of sideEffectTrackedPaths) {
        try {
          await this.execGit(["checkout", "--", dirtyPath], this.cwd);
          revertedPaths.push(dirtyPath);
        } catch (err) {
          revertErrors.push({
            path: dirtyPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const report: WorkingTreeHygieneReport = {
      timestampMs,
      dryRun,
      entries,
      intentionalPaths,
      preExistingPaths,
      sideEffectTrackedPaths,
      sideEffectUntrackedPaths,
      revertedPaths,
      revertErrors,
    };

    this.emit({
      type: "hygiene:reconciled",
      timestampMs,
      dryRun,
      sideEffectCount: sideEffectTrackedPaths.length + sideEffectUntrackedPaths.length,
      revertedPaths,
      remainingIntentionalCount: intentionalPaths.length,
    });

    return report;
  }

  private async classifyTrackedSideEffectReason(filePath: string): Promise<SideEffectReason> {
    if (isLikelyBinaryOrStatePath(filePath)) {
      return "binary_or_state_file";
    }
    try {
      const { stdout } = await this.execGit(
        ["diff", "--ignore-cr-at-eol", "--ignore-space-at-eol", "--", filePath],
        this.cwd,
      );
      if (stdout.trim().length === 0) {
        return "line_ending_only";
      }
    } catch {
      // Fall through to generic tracked side-effect classification.
    }
    return "unintended_tracked_mutation";
  }

  private emit(event: WorkingTreeHygieneEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createWorkingTreeHygieneGuard(
  options: WorkingTreeHygieneGuardOptions,
): WorkingTreeHygieneGuard {
  return new WorkingTreeHygieneGuard(options);
}
