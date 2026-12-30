/**
 * Minimal-Diff Scope Guard (`DiffScopeGuard`).
 *
 * Evaluates working-tree diff size, file count, and edit scope against configurable
 * cleanliness thresholds. Flags over-scoped churn, unsolicited documentation/changelog
 * edits, or test-only diffs, and derives targeted module verification paths so agents
 * can run fast regression checks before completing a task.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitCommandRunner } from "./working-tree-hygiene.js";

const execFileAsync = promisify(execFile);

export type DiffScopeStatus = "clean" | "warning" | "excessive";

export type DiffScopeFindingCode =
  | "excessive_file_count"
  | "excessive_line_churn"
  | "excessive_diff_bytes"
  | "unsolicited_doc_or_changelog_edit"
  | "test_only_diff";

export interface DiffScopeFinding {
  readonly code: DiffScopeFindingCode;
  readonly severity: "warning" | "error";
  readonly message: string;
  readonly files: readonly string[];
}

export interface DiffFileStat {
  readonly path: string;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly isBinary: boolean;
}

export interface DiffScopeReport {
  readonly timestampMs: number;
  readonly status: DiffScopeStatus;
  readonly totalFiles: number;
  readonly totalAddedLines: number;
  readonly totalDeletedLines: number;
  readonly totalChangedLines: number;
  readonly diffBytes: number;
  readonly files: readonly DiffFileStat[];
  readonly findings: readonly DiffScopeFinding[];
  readonly recommendedVerificationTargets: readonly string[];
}

export interface DiffScopeEvent {
  readonly type: "diff_scope:evaluated";
  readonly timestampMs: number;
  readonly status: DiffScopeStatus;
  readonly totalFiles: number;
  readonly totalChangedLines: number;
  readonly diffBytes: number;
  readonly findingCodes: readonly DiffScopeFindingCode[];
}

export type DiffScopeListener = (event: DiffScopeEvent) => void;

export interface DiffScopeGuardOptions {
  /** Repository root directory (required when calling `evaluateWorkingTree`). */
  readonly cwd?: string;
  /** Maximum changed files before warning. Defaults to 5. */
  readonly maxChangedFiles?: number;
  /** Maximum total added + deleted lines before warning. Defaults to 300. */
  readonly maxChangedLines?: number;
  /** Maximum unified diff byte size before warning. Defaults to 15_000. */
  readonly maxDiffBytes?: number;
  /** Flag edits to changelog or docs files when not explicitly requested. Defaults to true. */
  readonly warnOnDocOrChangelogDrift?: boolean;
  /** Flag diffs that only touch test files with zero source changes. Defaults to true. */
  readonly warnOnTestOnlyDiff?: boolean;
  /** Injectable git command runner for deterministic tests. */
  readonly execGit?: GitCommandRunner;
  /** Injectable clock returning epoch ms. */
  readonly now?: () => number;
}

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function isTestFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.startsWith("test/") ||
    lower.startsWith("tests/") ||
    lower.includes("/test/") ||
    lower.includes("/tests/") ||
    lower.includes("/__tests__/") ||
    /\.test\.[cm]?[jt]sx?$/.test(lower) ||
    /\.spec\.[cm]?[jt]sx?$/.test(lower) ||
    /(?:^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.py$/.test(lower) ||
    /_test\.go$/.test(lower)
  );
}

function isDocOrChangelogPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const base = lower.split("/").pop() ?? "";
  return (
    base.startsWith("changelog") ||
    base.startsWith("changes.") ||
    base === "changes" ||
    lower.startsWith("doc/") ||
    lower.startsWith("docs/")
  );
}

export function parseGitDiffNumstat(stdout: string): readonly DiffFileStat[] {
  const stats: DiffFileStat[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const addedRaw = parts[0] ?? "0";
    const deletedRaw = parts[1] ?? "0";
    const filePath = normalizePath(parts.slice(2).join("\t"));
    if (!filePath) continue;
    const isBinary = addedRaw === "-" || deletedRaw === "-";
    const addedLines = isBinary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deletedLines = isBinary ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    stats.push({ path: filePath, addedLines, deletedLines, isBinary });
  }
  return stats;
}

/**
 * Derive concise module-level verification targets from modified source & test files
 * so agents can run targeted regression tests without triggering full-repo suites.
 */
export function deriveVerificationTargets(files: readonly DiffFileStat[]): readonly string[] {
  const targets = new Set<string>();
  for (const file of files) {
    if (isDocOrChangelogPath(file.path)) continue;
    if (isTestFilePath(file.path)) {
      targets.add(file.path);
      continue;
    }
    const parts = file.path.split("/");
    const fileName = parts[parts.length - 1] ?? "";
    const stem = fileName.replace(/\.[^.]+$/, "");
    if (stem && stem !== "index" && stem !== "__init__") {
      targets.add(stem);
    } else if (parts.length >= 2) {
      const parent = parts[parts.length - 2];
      if (parent) targets.add(parent);
    }
  }
  return [...targets];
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

export class DiffScopeGuard {
  private readonly cwd: string | undefined;
  private readonly maxChangedFiles: number;
  private readonly maxChangedLines: number;
  private readonly maxDiffBytes: number;
  private readonly warnOnDocOrChangelogDrift: boolean;
  private readonly warnOnTestOnlyDiff: boolean;
  private readonly execGit: GitCommandRunner;
  private readonly now: () => number;
  private readonly listeners = new Set<DiffScopeListener>();

  constructor(options: DiffScopeGuardOptions = {}) {
    this.cwd = options.cwd;
    this.maxChangedFiles = options.maxChangedFiles ?? 5;
    this.maxChangedLines = options.maxChangedLines ?? 300;
    this.maxDiffBytes = options.maxDiffBytes ?? 15_000;
    this.warnOnDocOrChangelogDrift = options.warnOnDocOrChangelogDrift ?? true;
    this.warnOnTestOnlyDiff = options.warnOnTestOnlyDiff ?? true;
    this.execGit = options.execGit ?? defaultExecGit;
    this.now = options.now ?? (() => Date.now());
  }

  subscribe(listener: DiffScopeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Evaluate already-parsed diff statistics and byte length (pure, synchronous). */
  evaluateStats(
    files: readonly DiffFileStat[],
    diffBytes: number,
  ): DiffScopeReport {
    const timestampMs = this.now();
    const totalFiles = files.length;
    let totalAddedLines = 0;
    let totalDeletedLines = 0;
    for (const f of files) {
      totalAddedLines += f.addedLines;
      totalDeletedLines += f.deletedLines;
    }
    const totalChangedLines = totalAddedLines + totalDeletedLines;
    const findings: DiffScopeFinding[] = [];

    if (totalFiles > this.maxChangedFiles) {
      findings.push({
        code: "excessive_file_count",
        severity: totalFiles > this.maxChangedFiles * 2 ? "error" : "warning",
        message: `Diff modifies ${totalFiles} files (threshold: ${this.maxChangedFiles}). Review whether all files are strictly necessary.`,
        files: files.map((f) => f.path),
      });
    }

    if (totalChangedLines > this.maxChangedLines) {
      findings.push({
        code: "excessive_line_churn",
        severity: totalChangedLines > this.maxChangedLines * 2 ? "error" : "warning",
        message: `Diff changes ${totalChangedLines} lines (+${totalAddedLines}/-${totalDeletedLines}, threshold: ${this.maxChangedLines}).`,
        files: files.map((f) => f.path),
      });
    }

    if (diffBytes > this.maxDiffBytes) {
      findings.push({
        code: "excessive_diff_bytes",
        severity: diffBytes > this.maxDiffBytes * 2 ? "error" : "warning",
        message: `Diff size is ${diffBytes} bytes (threshold: ${this.maxDiffBytes} bytes).`,
        files: files.map((f) => f.path),
      });
    }

    if (this.warnOnDocOrChangelogDrift) {
      const docFiles = files.filter((f) => isDocOrChangelogPath(f.path)).map((f) => f.path);
      if (docFiles.length > 0) {
        findings.push({
          code: "unsolicited_doc_or_changelog_edit",
          severity: "warning",
          message: `Diff includes documentation/changelog files (${docFiles.join(", ")}). Confirm these edits were requested.`,
          files: docFiles,
        });
      }
    }

    if (this.warnOnTestOnlyDiff && files.length > 0) {
      const allTests = files.every((f) => isTestFilePath(f.path));
      if (allTests) {
        findings.push({
          code: "test_only_diff",
          severity: "warning",
          message: "Diff modifies only test files with no production source changes.",
          files: files.map((f) => f.path),
        });
      }
    }

    let status: DiffScopeStatus = "clean";
    if (findings.some((f) => f.severity === "error")) {
      status = "excessive";
    } else if (findings.length > 0) {
      status = "warning";
    }

    const recommendedVerificationTargets = deriveVerificationTargets(files);
    const report: DiffScopeReport = {
      timestampMs,
      status,
      totalFiles,
      totalAddedLines,
      totalDeletedLines,
      totalChangedLines,
      diffBytes,
      files,
      findings,
      recommendedVerificationTargets,
    };

    this.emit({
      type: "diff_scope:evaluated",
      timestampMs,
      status,
      totalFiles,
      totalChangedLines,
      diffBytes,
      findingCodes: findings.map((f) => f.code),
    });

    return report;
  }

  /** Inspect the live git working tree via `git diff --numstat` and `git diff`. */
  async evaluateWorkingTree(cwdOverride?: string): Promise<DiffScopeReport> {
    const targetCwd = cwdOverride ?? this.cwd;
    if (!targetCwd) {
      throw new Error("DiffScopeGuard.evaluateWorkingTree requires cwd in options or argument");
    }
    const [numstatRes, diffRes] = await Promise.all([
      this.execGit(["diff", "--numstat"], targetCwd),
      this.execGit(["diff"], targetCwd),
    ]);
    const files = parseGitDiffNumstat(numstatRes.stdout);
    const diffBytes = Buffer.byteLength(diffRes.stdout, "utf8");
    return this.evaluateStats(files, diffBytes);
  }

  /** Format a concise review directive when findings exist, or `null` if clean. */
  buildReviewDirective(report: DiffScopeReport): string | null {
    if (report.status === "clean") {
      return null;
    }
    const bullets = report.findings.map((f) => `- [${f.code}] ${f.message}`).join("\n");
    const targets =
      report.recommendedVerificationTargets.length > 0
        ? `\nTargeted regression checks to run before exiting: ${report.recommendedVerificationTargets.join(", ")}`
        : "";
    return `[DiffScopeGuard: ${report.status.toUpperCase()}]\n${bullets}${targets}`;
  }

  private emit(event: DiffScopeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createDiffScopeGuard(options?: DiffScopeGuardOptions): DiffScopeGuard {
  return new DiffScopeGuard(options);
}
