import {
  createOmegaWorkerPatchCapture,
  type CreateOmegaWorkerPatchCaptureInput,
  type CreateOmegaWorkerPatchFileChangeInput,
  type JsonObject,
  type OmegaWorkerPatchCapture
} from "@omega/core";
import type {
  TerminalBenchWorkspaceSnapshot,
  TerminalBenchWorkspaceSnapshotFile,
  TerminalBenchWorkspaceSnapshotStore
} from "./types.js";

/**
 * Produce an `omega-worker-patch-capture/v0` artifact from two Terminal-Bench
 * workspace snapshots: a `baseline` taken before the repair worker edited the
 * sandbox and a `post` snapshot taken after. This is the first real producer of
 * the patch-capture protocol — it turns a repair-loop run into a typed,
 * reviewable record of which workspace files the worker actually changed.
 *
 * Terminal-Bench snapshots are hash-only: each {@link TerminalBenchWorkspaceSnapshotFile}
 * records `{path, sha256, bytes}` with no content. Per the protocol's
 * file-snapshot contract we therefore derive change kinds purely from presence
 * and hash equality and leave line counts at zero (no unified diff is emitted,
 * because the raw content needed to compute one was never retained):
 *
 *   - path present only in `post`     -> `added`
 *   - path present only in `baseline` -> `deleted`
 *   - path in both, different sha256  -> `modified`
 *   - path in both, identical sha256  -> unchanged (excluded)
 *
 * Renames are not recoverable from path+hash alone, so they are reported as a
 * deleted/added pair rather than guessed. Binary-ness is not recorded by the
 * snapshot, so every file change is reported as non-binary.
 */
export function createWorkerPatchCaptureFromRepairSnapshots(
  baseline: TerminalBenchWorkspaceSnapshot,
  post: TerminalBenchWorkspaceSnapshot,
  options: CreateWorkerPatchCaptureFromRepairSnapshotsOptions = {}
): OmegaWorkerPatchCapture {
  const baselineByPath = indexSnapshotFiles(baseline.files);
  const postByPath = indexSnapshotFiles(post.files);

  const files: CreateOmegaWorkerPatchFileChangeInput[] = [];
  // Added or modified: walk the post snapshot so the change set reflects the
  // worker's final workspace state.
  for (const [filePath, postFile] of postByPath) {
    const baselineFile = baselineByPath.get(filePath);
    if (baselineFile === undefined) {
      files.push({ path: filePath, changeKind: "added", insertions: 0, deletions: 0, binary: false });
    } else if (baselineFile.sha256 !== postFile.sha256) {
      files.push({ path: filePath, changeKind: "modified", insertions: 0, deletions: 0, binary: false });
    }
  }
  // Deleted: paths present at baseline but gone post-edit.
  for (const [filePath] of baselineByPath) {
    if (!postByPath.has(filePath)) {
      files.push({ path: filePath, changeKind: "deleted", insertions: 0, deletions: 0, binary: false });
    }
  }
  files.sort((left, right) => left.path.localeCompare(right.path));

  const evidenceRefs = uniqueStrings([
    baseline.id,
    post.id,
    ...(options.evidenceRefs ?? [])
  ]);

  // cleanInput strips undefined keys so the call satisfies exactOptionalPropertyTypes,
  // mirroring createOmegaWorkerPatchCaptureFromGit in @omega/core.
  return createOmegaWorkerPatchCapture(cleanInput<CreateOmegaWorkerPatchCaptureInput>({
    captureId: options.captureId,
    createdAt: options.createdAt,
    method: "file-snapshot",
    // Reference the two snapshot ids so a reviewer can re-fetch the endpoints
    // this capture was derived from.
    workspaceRef: options.workspaceRef ?? post.runId ?? baseline.runId,
    baseRef: options.baseRef ?? baseline.id,
    headRef: options.headRef ?? post.id,
    sessionId: options.sessionId,
    planId: options.planId,
    workItemId: options.workItemId,
    worktreeLeaseId: options.worktreeLeaseId,
    files,
    maxFiles: options.maxFiles,
    redactSecrets: options.redactSecrets,
    evidenceRefs,
    summary: options.summary,
    metadata: mergeMetadata(options.metadata, {
      source: "terminal-bench-repair-snapshots",
      baselineSnapshotId: baseline.id,
      postSnapshotId: post.id,
      baselineFingerprint: baseline.fingerprint,
      postFingerprint: post.fingerprint,
      taskId: post.taskId,
      ...(post.runId !== undefined ? { runId: post.runId } : {})
    })
  }));
}

/**
 * Store-aware variant: pull a repair run's workspace snapshots from the
 * {@link TerminalBenchWorkspaceSnapshotStore}, pick the run's first/last
 * snapshot as baseline/post, and emit the capture. Endpoints are selected by
 * `sequence` (the checkpoint counter), not `createdAt`, because rapid
 * checkpoints can share a timestamp and the snapshot sort tie-breaks on a random
 * id — sequence is the only monotonically reliable ordering inside a run.
 *
 * Returns `undefined` when the run produced fewer than two snapshots (nothing to
 * diff) so callers can omit the capture rather than emit an empty one.
 */
export async function createWorkerPatchCaptureFromRepairRun(
  input: CreateWorkerPatchCaptureFromRepairRunInput
): Promise<OmegaWorkerPatchCapture | undefined> {
  const snapshots = await input.snapshotStore.list({ runId: input.runId });
  if (snapshots.length < 2) {
    return undefined;
  }
  const ordered = [...snapshots].sort(compareSnapshotEndpoints);
  const baseline = ordered[0]!;
  const post = ordered[ordered.length - 1]!;
  if (baseline.id === post.id) {
    return undefined;
  }
  return createWorkerPatchCaptureFromRepairSnapshots(baseline, post, {
    ...input,
    workspaceRef: input.workspaceRef ?? input.runId
  });
}

export interface CreateWorkerPatchCaptureFromRepairSnapshotsOptions {
  readonly captureId?: string;
  readonly createdAt?: string;
  readonly workspaceRef?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly sessionId?: string;
  readonly planId?: string;
  readonly workItemId?: string;
  readonly worktreeLeaseId?: string;
  readonly maxFiles?: number;
  readonly redactSecrets?: boolean;
  readonly evidenceRefs?: readonly string[];
  readonly summary?: string;
  readonly metadata?: JsonObject;
}

export interface CreateWorkerPatchCaptureFromRepairRunInput
  extends CreateWorkerPatchCaptureFromRepairSnapshotsOptions {
  readonly snapshotStore: TerminalBenchWorkspaceSnapshotStore;
  readonly runId: string;
}

function indexSnapshotFiles(
  files: readonly TerminalBenchWorkspaceSnapshotFile[]
): Map<string, TerminalBenchWorkspaceSnapshotFile> {
  const byPath = new Map<string, TerminalBenchWorkspaceSnapshotFile>();
  for (const file of files) {
    byPath.set(file.path, file);
  }
  return byPath;
}

function compareSnapshotEndpoints(
  left: TerminalBenchWorkspaceSnapshot,
  right: TerminalBenchWorkspaceSnapshot
): number {
  const leftSequence = left.sequence ?? 0;
  const rightSequence = right.sequence ?? 0;
  return (
    leftSequence - rightSequence ||
    left.createdAt.localeCompare(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

function mergeMetadata(base: JsonObject | undefined, derived: JsonObject): JsonObject {
  return { ...derived, ...(base ?? {}) };
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  return Array.from(
    new Set(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0).map((value) => value.trim()))
  );
}

function cleanInput<T>(value: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}
