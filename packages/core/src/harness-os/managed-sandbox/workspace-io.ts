/**
 * @module harness-os/managed-sandbox/workspace-io
 *
 * The workspace I/O seam (sandbox plan W0-CORE): how a managed sandbox's files are read for a snapshot
 * and written for a resume or a seeded allocate, WITHOUT the managed layer opening a path in the
 * workspace. A host-side walk races the code inside the sandbox (it can swap a file for a symlink
 * between the check and the read), so a deployment can route every file through something that runs
 * as the sandbox's own user instead: an agent inside the sandbox while it runs, or a throwaway
 * container that mounts only that workspace while it is frozen or not yet started.
 *
 * TRUST: the I/O provider relays bytes from inside the sandbox, so nothing it returns is trusted.
 * Core checks every entry's shape and path ({@link isSafeSnapshotPath}), refuses duplicates, bounds
 * the file count and total bytes WHILE it streams (never after buffering everything), copies each
 * buffer, and hashes and stores every file itself. The snapshot it commits is the same
 * content-addressed bundle the provider path makes (`./snapshot.js`), so resume, tamper detection and
 * tenant checks are unchanged.
 *
 * Without a configured {@link ManagedWorkspaceIo} both helpers here are exactly the old provider path:
 * `collectArtifacts` to capture, `createWorkspace({ files })` to restore.
 */
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type { ArtifactRef } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import { ownField } from "../../own-fields.js";
import type { SandboxProvider, SandboxWorkspace, SandboxWorkspaceSpec } from "../../harness-os-sandbox.js";
import { cleanupUncommittedWorkspace, createValidatedWorkspace, providerErrorMessage } from "./provider-support.js";
import { captureSnapshot, commitSnapshotManifest, isSafeSnapshotPath, SNAPSHOT_MAX_FILES, type SnapshotEntry } from "./snapshot.js";
import { ManagedSandboxError } from "./types.js";

/** One regular file of a workspace: its workspace-relative POSIX path and its bytes. */
export interface ManagedWorkspaceFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  /** Optional POSIX permissions (0000-0777); writers apply these after the bytes. */
  readonly mode?: number;
}

/** The workspace a transfer touches; see {@link ManagedWorkspaceIoContext.workspaceState}. */
export type ManagedWorkspaceState = "running" | "frozen" | "fresh";

/** Why a transfer runs: a snapshot, a hibernate's capture, a resume's restore, or an allocate's seed files. */
export type ManagedWorkspaceIoPurpose = "snapshot" | "hibernate" | "restore" | "seed";

/** What Core tells a workspace I/O provider about one transfer. */
export interface ManagedWorkspaceIoContext {
  readonly tenantId: string;
  readonly sandboxId: string;
  readonly purpose: ManagedWorkspaceIoPurpose;
  /**
   * The workspace the transfer touches. `running`: a bound sandbox whose processes run, so an agent
   * inside can answer. `frozen`: bound, but nothing in it can run, so the provider must read another
   * way (for example a throwaway container that mounts only this workspace). `fresh`: a restore or
   * seed into a new workspace no process has run in yet.
   */
  readonly workspaceState: ManagedWorkspaceState;
  /** The bounds Core enforces on a capture; a provider may stop early once it would pass them. */
  readonly limits: Required<ManagedWorkspaceIoLimits>;
}

/** Bounds on one capture. Guard rails against a hostile stream, not a quota: the disk quota is the real limit. */
export interface ManagedWorkspaceIoLimits {
  /** At most this many files. Default and ceiling {@link SNAPSHOT_MAX_FILES}. */
  readonly maxFiles?: number;
  /** At most this many bytes across all files. Default {@link DEFAULT_WORKSPACE_IO_MAX_TOTAL_BYTES}. */
  readonly maxTotalBytes?: number;
}

/** 32 GiB: the default total-bytes guard rail for one capture. */
export const DEFAULT_WORKSPACE_IO_MAX_TOTAL_BYTES = 32 * 1024 ** 3;

/** The workspace I/O interface a deployment supplies through `ManagedSandboxDeps.workspaceIo`. */
export interface ManagedWorkspaceIo {
  /** A stable name for errors and receipts (`sbxd`, `throwaway-container`, ...). */
  readonly kind: string;
  /** Yield every regular file of a bound workspace (no directories, links or devices). */
  readFiles(workspace: SandboxWorkspace, context: ManagedWorkspaceIoContext): AsyncIterable<ManagedWorkspaceFile>;
  /**
   * Write every file into a FRESH, empty workspace before Core binds it. Resolve only once every byte
   * is in the workspace; a rejection makes Core destroy the workspace and refuse the operation.
   */
  writeFiles(
    workspace: SandboxWorkspace,
    files: AsyncIterable<ManagedWorkspaceFile>,
    context: ManagedWorkspaceIoContext
  ): Promise<void>;
}

/** Resolve the bounds, refusing a non-positive, non-integer or too-large file count with `invalid_options`. */
export function resolveWorkspaceIoLimits(limits: ManagedWorkspaceIoLimits | undefined): Required<ManagedWorkspaceIoLimits> {
  const maxFiles = limits?.maxFiles ?? SNAPSHOT_MAX_FILES;
  const maxTotalBytes = limits?.maxTotalBytes ?? DEFAULT_WORKSPACE_IO_MAX_TOTAL_BYTES;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("invalid_options", `workspaceIoLimits.maxFiles must be an integer from 1 to ${SNAPSHOT_MAX_FILES}.`);
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new ManagedSandboxError("invalid_options", "workspaceIoLimits.maxTotalBytes must be a non-negative safe integer.");
  }
  return { maxFiles, maxTotalBytes };
}

/** What a capture needs; `io` absent means the provider's host-side `collectArtifacts`. */
export interface CaptureWorkspaceInput {
  readonly provider: SandboxProvider;
  readonly io: ManagedWorkspaceIo | undefined;
  readonly limits: Required<ManagedWorkspaceIoLimits>;
  readonly artifacts: ArtifactFS;
  readonly workspace: SandboxWorkspace;
  readonly tenantId: string;
  readonly sandboxId: string;
  readonly createdAt: string;
  readonly workspaceState: "running" | "frozen";
  readonly purpose: "snapshot" | "hibernate";
}

/** Capture a bound workspace into a snapshot bundle and return the manifest ref. */
export async function captureWorkspace(input: CaptureWorkspaceInput): Promise<ArtifactRef> {
  const { io, artifacts, workspace, tenantId, sandboxId, createdAt, limits } = input;
  if (io === undefined) {
    return captureSnapshot({ provider: input.provider, artifacts, workspace, tenantId, sandboxId, createdAt });
  }
  const context: ManagedWorkspaceIoContext = { tenantId, sandboxId, purpose: input.purpose, workspaceState: input.workspaceState, limits };
  const stream = openStream(io, workspace, context);
  const entries: SnapshotEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  try {
    for await (const candidate of stream) {
      const file = requireFile(candidate, io.kind);
      if (seen.has(file.path)) {
        throw new ManagedSandboxError("snapshot_corrupt", `Workspace I/O '${io.kind}' returned duplicate path '${shownPath(file.path)}'.`);
      }
      if (entries.length + 1 > limits.maxFiles) {
        throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' has more than ${limits.maxFiles} files.`);
      }
      totalBytes += file.bytes.byteLength;
      if (totalBytes > limits.maxTotalBytes) {
        throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' is larger than ${limits.maxTotalBytes} bytes.`);
      }
      seen.add(file.path);
      entries.push({
        path: file.path,
        ref: await storeFile(artifacts, workspace, file, io.kind),
        ...(file.mode !== undefined ? { mode: file.mode } : {})
      });
    }
  } catch (error) {
    throw asIoError(error, io.kind, `read the files of sandbox '${sandboxId}'`);
  }
  return commitSnapshotManifest({ artifacts, tenantId, sandboxId, sourceWorkspaceId: workspace.id, createdAt, entries });
}

/** What a workspace creation with files needs; `io` absent means the provider writes the files itself. */
export interface CreateWorkspaceWithFilesInput {
  readonly provider: SandboxProvider;
  readonly io: ManagedWorkspaceIo | undefined;
  readonly limits: Required<ManagedWorkspaceIoLimits>;
  readonly spec: SandboxWorkspaceSpec;
  readonly tenantId: string;
  readonly sandboxId: string;
  readonly purpose: "restore" | "seed";
}

/**
 * Create a fresh workspace holding `spec.files`. With workspace I/O the provider creates it EMPTY and
 * the files go through `io.writeFiles`; a refusal destroys the workspace again and throws
 * `workspace_io_failed`, so a half-written workspace is never bound. So does a `writeFiles` that
 * resolves before it took every file from the stream: binding that workspace would lose the files
 * without an error, and the next hibernate would replace the good snapshot with the short one.
 */
export async function createWorkspaceWithFiles(input: CreateWorkspaceWithFilesInput): Promise<SandboxWorkspace> {
  const { provider, io, spec } = input;
  const files = spec.files;
  if (io === undefined || files === undefined || Object.keys(files).length === 0) {
    return createValidatedWorkspace(provider, spec);
  }
  // The I/O interface carries files and their rights only.
  const { files: _files, fileModes, directoryModes: _directoryModes, modifiedTimes: _modifiedTimes, links: _links, ...emptySpec } = spec;
  for (const filePath of Object.keys(files)) {
    if (!isSafeSnapshotPath(filePath)) {
      throw new ManagedSandboxError("invalid_options", `Refusing to write an unsafe workspace path '${shownPath(filePath)}'.`);
    }
    const mode = fileModes !== undefined && Object.hasOwn(fileModes, filePath) ? fileModes[filePath] : undefined;
    if (mode !== undefined && (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)) {
      throw new ManagedSandboxError("invalid_options", `Invalid permission mode for '${shownPath(filePath)}'.`);
    }
  }
  const workspace = await createValidatedWorkspace(provider, emptySpec);
  const context: ManagedWorkspaceIoContext = {
    tenantId: input.tenantId,
    sandboxId: input.sandboxId,
    purpose: input.purpose,
    workspaceState: "fresh",
    limits: input.limits
  };
  const expected = Object.keys(files).length;
  let taken = 0;
  try {
    await io.writeFiles(workspace, filesOf(files, fileModes, () => (taken += 1)), context);
  } catch (error) {
    return cleanupUncommittedWorkspace(provider, workspace, asIoError(error, io.kind, `write the files of sandbox '${input.sandboxId}'`));
  }
  if (taken !== expected) {
    const short = new ManagedSandboxError(
      "workspace_io_failed",
      `Workspace I/O '${io.kind}' finished writing sandbox '${input.sandboxId}' after taking ${taken} of ${expected} files.`
    );
    return cleanupUncommittedWorkspace(provider, workspace, short);
  }
  return workspace;
}

/** Core hashes and stores every file itself; a store failure is a snapshot failure, not an I/O one. */
async function storeFile(artifacts: ArtifactFS, workspace: SandboxWorkspace, file: ManagedWorkspaceFile, kind: string): Promise<ArtifactRef> {
  try {
    return await artifacts.put(file.bytes, {
      kind: "file",
      label: file.path,
      metadata: { workspaceId: workspace.id, relativePath: file.path, sourceLabel: `workspace-io:${kind}` } as JsonObject
    });
  } catch (error) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot file '${shownPath(file.path)}' could not be stored: ${providerErrorMessage(error)}`, {
      cause: error
    });
  }
}

/**
 * Fresh copies, one at a time, so the provider can never alter the bytes Core will use. `onTaken` runs
 * as each file is handed over, so the caller can tell a writer that stopped early from one that took all.
 */
async function* filesOf(
  files: Readonly<Record<string, string | Uint8Array>>,
  fileModes: Readonly<Record<string, number>> | undefined,
  onTaken: () => void
): AsyncIterable<ManagedWorkspaceFile> {
  for (const [filePath, content] of Object.entries(files)) {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
    const mode = fileModes !== undefined && Object.hasOwn(fileModes, filePath) ? fileModes[filePath] : undefined;
    onTaken();
    yield { path: filePath, bytes, ...(mode !== undefined ? { mode } : {}) };
  }
}

function openStream(io: ManagedWorkspaceIo, workspace: SandboxWorkspace, context: ManagedWorkspaceIoContext): AsyncIterable<unknown> {
  let stream: unknown;
  try {
    stream = io.readFiles(workspace, context);
  } catch (error) {
    throw asIoError(error, io.kind, `start reading sandbox '${context.sandboxId}'`);
  }
  if (typeof stream !== "object" || stream === null || typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function") {
    throw new ManagedSandboxError("provider_invalid", `Workspace I/O '${io.kind}' did not return an async iterable of files.`);
  }
  return stream as AsyncIterable<unknown>;
}

/** Shape-check and copy one yielded entry; anything else is hostile and fails the capture closed. */
function requireFile(candidate: unknown, kind: string): ManagedWorkspaceFile {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Workspace I/O '${kind}' returned a malformed file entry.`);
  }
  const { path: filePath, bytes } = candidate as Record<string, unknown>;
  if (!isSafeSnapshotPath(filePath)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Workspace I/O '${kind}' returned an unsafe path${typeof filePath === "string" ? ` '${shownPath(textStart(filePath, 200))}'` : ""}.`);
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Workspace I/O '${kind}' returned non-byte content for '${shownPath(filePath)}'.`);
  }
  const mode = ownField(candidate, "mode");
  if (mode !== undefined && (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Workspace I/O '${kind}' returned an invalid permission mode for '${shownPath(filePath)}'.`);
  }
  return { path: filePath, bytes: new Uint8Array(bytes), ...(mode !== undefined ? { mode } : {}) };
}

/** Keep Core's own typed refusals; wrap anything the I/O provider threw as `workspace_io_failed`. */
function asIoError(error: unknown, kind: string, action: string): ManagedSandboxError {
  if (error instanceof ManagedSandboxError) {
    return error;
  }
  const detail = providerErrorMessage(error);
  return new ManagedSandboxError("workspace_io_failed", `Workspace I/O '${kind}' could not ${action}: ${detail}`, {
    cause: error,
    detail
  });
}
import { textStart } from "../../society-text-cut.js";
import { shownPath } from "./shown-path.js";
