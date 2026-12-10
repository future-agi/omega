/**
 * Configuration of the end-of-turn workspace harvest, with its defaults and its hard ceilings.
 *
 * Every bound is a positive safe integer under a ceiling; an out-of-range value is a configuration error
 * raised when the executor is created, never a silent clamp at run time.
 */

/** The run-artifact refusal reasons. Each one is named in the durable step that reports it. */
export type WorkspaceArtifactRefusalReason =
  | "symlink"
  | "not_regular_file"
  | "hard_link"
  | "empty"
  | "too_large"
  | "run_count_cap"
  | "changed_during_read"
  | "escapes_workspace"
  | "unreadable"
  | "store_failed"
  | "scan_incomplete";

export interface WorkspaceArtifactHarvestOptions {
  /** Largest file kept as a run artifact, in bytes. Default 64 MiB, the Console's serving ceiling. */
  readonly maxFileBytes?: number;
  /** Most files the harvest records over one run (every drive of one task). Default 200. */
  readonly maxArtifactsPerRun?: number;
  /** Most workspace entries one scan visits before it stops and reports an incomplete scan. Default 20,000. */
  readonly maxScanEntries?: number;
  /** Wall time one scan may take before it stops and reports an incomplete scan. Default 5,000 ms. */
  readonly scanDeadlineMs?: number;
  /** Directory names the scan never enters (dependency trees, caches, VCS). Replaces the default list. */
  readonly excludedDirectoryNames?: readonly string[];
  /**
   * Keep hidden entries (any path segment starting with `.`) out of the harvest. Default true: dotfiles
   * are configuration, caches and credentials (`.env`, `.npmrc`), never deliverables, and they hold the
   * executor's own private state (`.omega/`).
   */
  readonly skipHidden?: boolean;
}

export interface ResolvedWorkspaceArtifactHarvestOptions {
  readonly maxFileBytes: number;
  readonly maxArtifactsPerRun: number;
  readonly maxScanEntries: number;
  readonly scanDeadlineMs: number;
  readonly excludedDirectoryNames: ReadonlySet<string>;
  readonly skipHidden: boolean;
}

export const DEFAULT_WORKSPACE_ARTIFACT_MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The content-addressed store's own default ceiling; no harvest bound may exceed it. */
export const WORKSPACE_ARTIFACT_MAX_FILE_BYTES_CEILING = 512 * 1024 * 1024;
export const DEFAULT_WORKSPACE_ARTIFACTS_PER_RUN = 200;
export const WORKSPACE_ARTIFACTS_PER_RUN_CEILING = 10_000;
export const DEFAULT_WORKSPACE_SCAN_ENTRIES = 20_000;
export const WORKSPACE_SCAN_ENTRIES_CEILING = 1_000_000;
export const DEFAULT_WORKSPACE_SCAN_DEADLINE_MS = 5_000;
export const WORKSPACE_SCAN_DEADLINE_CEILING_MS = 120_000;

export const DEFAULT_EXCLUDED_DIRECTORY_NAMES: readonly string[] = Object.freeze([
  "node_modules",
  "__pycache__",
  "site-packages",
  "venv",
  "bower_components",
  "jspm_packages"
]);

function bounded(value: number | undefined, fallback: number, ceiling: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > ceiling) {
    throw new TypeError(`workspaceArtifacts.${name} must be an integer from 1 to ${ceiling}.`);
  }
  return resolved;
}

/** Validate and complete the harvest options. Throws `TypeError` for an out-of-range value. */
export function resolveWorkspaceArtifactHarvestOptions(
  options: WorkspaceArtifactHarvestOptions = {}
): ResolvedWorkspaceArtifactHarvestOptions {
  const names = options.excludedDirectoryNames ?? DEFAULT_EXCLUDED_DIRECTORY_NAMES;
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0 || name.includes("/") || name === "." || name === "..") {
      throw new TypeError("workspaceArtifacts.excludedDirectoryNames must hold plain directory names.");
    }
  }
  return Object.freeze({
    maxFileBytes: bounded(options.maxFileBytes, DEFAULT_WORKSPACE_ARTIFACT_MAX_FILE_BYTES, WORKSPACE_ARTIFACT_MAX_FILE_BYTES_CEILING, "maxFileBytes"),
    maxArtifactsPerRun: bounded(options.maxArtifactsPerRun, DEFAULT_WORKSPACE_ARTIFACTS_PER_RUN, WORKSPACE_ARTIFACTS_PER_RUN_CEILING, "maxArtifactsPerRun"),
    maxScanEntries: bounded(options.maxScanEntries, DEFAULT_WORKSPACE_SCAN_ENTRIES, WORKSPACE_SCAN_ENTRIES_CEILING, "maxScanEntries"),
    scanDeadlineMs: bounded(options.scanDeadlineMs, DEFAULT_WORKSPACE_SCAN_DEADLINE_MS, WORKSPACE_SCAN_DEADLINE_CEILING_MS, "scanDeadlineMs"),
    excludedDirectoryNames: new Set(names),
    skipHidden: options.skipHidden ?? true
  });
}
