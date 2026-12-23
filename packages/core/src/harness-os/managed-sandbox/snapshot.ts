/**
 * @module harness-os/managed-sandbox/snapshot
 *
 * Workspace <-> snapshot-bundle translation, the durability + portability core of
 * the managed runtime (PRD 6C.2). A snapshot is NOT a tarball blob - it is a
 * two-level content-addressed bundle in the {@link ArtifactFS}:
 *
 *   1. Each workspace file is stored as its own immutable artifact (via the
 *      provider's `collectArtifacts`), so identical files across snapshots dedup
 *      to one address for free.
 *   2. A MANIFEST artifact lists `{ path -> file ref }` and is itself stored. Its
 *      ref (the value {@link ManagedSandbox.snapshot} returns and the record keeps)
 *      is the single root of trust for the whole bundle.
 *
 * WHY this is tamper-evident end to end: the store re-hashes on every read, so
 * swapping any file's bytes changes that file's address, which changes the manifest
 * bytes, which changes the manifest ref - a resume from the recorded ref then fails
 * closed. WHY it is host-portable: the manifest and every file live entirely in the
 * artifact store and are addressed by hash, never by a host path. A resume on a
 * host with the same verified store can rebuild byte-identical files because the
 * registry only references hashes. This is format portability; this implementation
 * does not provide distributed artifact replication or remote-provider evidence.
 *
 * The folders of the workspace, empty ones too, are listed in the manifest itself with their rights, so they are
 * covered by the same address. A manifest without them (saved by an older Omega, or by a provider that does not
 * tell) restores the files alone.
 *
 * NOTE (provider coupling): capture reads each file's workspace-relative path from
 * the collected ref's `metadata.relativePath` (falling back to `label`), which is
 * the harvest convention every {@link SandboxProvider} in this OS follows. The
 * manifest then records that path EXPLICITLY, so restore is fully self-describing
 * and depends on no provider metadata.
 */
import { ManagedSandboxError, OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL } from "./types.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import { OMEGA_ARTIFACT_REF_PROTOCOL, type ArtifactRef } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";
import type { SandboxProvider, SandboxWorkspace, SandboxWorkspaceSpec, SandboxWorkspaceTree } from "../../harness-os-sandbox.js";
import { conflictingPath } from "../sandbox/workspace-tree.js";
import {
  DEFAULT_MANAGED_SANDBOX_TENANT_ID,
  isManagedSandboxIdentifier,
  managedSandboxTenantId
} from "./identity.js";
import { isIsoTimestamp } from "./state-validation.js";

/**
 * Glob set that harvests EVERY file in a workspace. `*` -> `^[^/]*$` matches
 * top-level files; `**\/*` -> `^.*\/[^/]*$` matches nested files; their union is
 * the whole tree. The folders come through `onWorkspaceTree`.
 */
const SNAPSHOT_GLOBS = ["*", "**/*"] as const;

/** Generous per-snapshot bound on the files, and as high a one on the folders, for the provider's collection walk (and the workspace I/O default). */
export const SNAPSHOT_MAX_FILES = 100_000;

/** One file in a snapshot manifest: its workspace-relative path and its content-addressed ref. */
export interface SnapshotEntry {
  readonly path: string;
  readonly ref: ArtifactRef;
  /** Optional POSIX permission bits (0000-0777); absent in legacy snapshots. */
  readonly mode?: number;
}

/** One folder in a snapshot manifest. */
export interface SnapshotDirectory {
  readonly path: string;
  /** POSIX permission bits (0000-0777). */
  readonly mode: number;
}

/** The manifest that IS the snapshot bundle: a self-describing, path-keyed set of file refs. */
export interface SnapshotManifest {
  readonly protocol: typeof OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL;
  /** Tenant namespace. Absent only on legacy manifests, which belong to `local`. */
  readonly tenantId?: string;
  readonly sandboxId: string;
  readonly sourceWorkspaceId: string;
  readonly createdAt: string;
  readonly entries: readonly SnapshotEntry[];
  /** Every folder of the workspace, sorted by path. Absent when it has none, and in older snapshots. */
  readonly directories?: readonly SnapshotDirectory[];
}

/** Dependencies for {@link captureSnapshot}. */
export interface CaptureSnapshotInput {
  readonly provider: SandboxProvider;
  readonly artifacts: ArtifactFS;
  readonly workspace: SandboxWorkspace;
  readonly tenantId: string;
  readonly sandboxId: string;
  readonly createdAt: string;
}

/**
 * Capture a live workspace into an immutable snapshot bundle and return the
 * manifest ref (the versioned bundle handle). Files are stored first, then the
 * manifest referencing them - so a mid-capture kill leaves orphan file artifacts
 * (inert, content-addressed) but never a resolvable partial bundle, matching the
 * store's write-once semantics.
 */
export async function captureSnapshot(input: CaptureSnapshotInput): Promise<ArtifactRef> {
  const { provider, artifacts, workspace, sandboxId, createdAt } = input;
  const tenantId = managedSandboxTenantId(declaredManagedSandboxTenantId(input, "The snapshot capture input")); // rule R
  let tree: SandboxWorkspaceTree | undefined;
  const collected: unknown = await provider.collectArtifacts(workspace, SNAPSHOT_GLOBS, artifacts, {
    // Ask for one extra file so a capped provider walk cannot look complete.
    maxFiles: SNAPSHOT_MAX_FILES + 1,
    // The file-only manifest cannot restore symlinks. Refuse before lifecycle cleanup.
    rejectSymlinks: true,
    onWorkspaceTree: (found) => { tree = found; }
  });
  if (!Array.isArray(collected)) {
    throw new ManagedSandboxError("provider_invalid", `Provider '${provider.kind}' returned a malformed snapshot collection.`);
  }
  if (collected.length > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' has more than ${SNAPSHOT_MAX_FILES} files.`);
  }
  const entries: SnapshotEntry[] = [];
  const seenPaths = new Set<string>();
  for (const candidate of collected) {
    if (!isArtifactRef(candidate, "file")) {
      throw new ManagedSandboxError("provider_invalid", `Provider '${provider.kind}' returned a malformed file artifact ref.`);
    }
    const ref = candidate;
    const entryPath = relativePathOf(ref);
    const mode = snapshotMode(ownField(ref.metadata ?? {}, "mode"));
    if (seenPaths.has(entryPath)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Provider returned duplicate snapshot path '${entryPath}'.`);
    }
    try {
      await artifacts.get(ref);
    } catch (error) {
      throw new ManagedSandboxError(
        "snapshot_corrupt",
        `Provider snapshot file '${entryPath}' was not durably readable: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    seenPaths.add(entryPath);
    entries.push({ path: entryPath, ref, ...(mode !== undefined ? { mode } : {}) });
  }
  const directories = capturedDirectories(tree, sandboxId);
  return commitSnapshotManifest({ artifacts, tenantId, sandboxId, sourceWorkspaceId: workspace.id, createdAt, entries, directories });
}

/** The folders the provider told of. One whose name a snapshot cannot hold is left out, as is a link. */
function capturedDirectories(tree: SandboxWorkspaceTree | undefined, sandboxId: string): SnapshotDirectory[] {
  const modes = Object.entries((tree === undefined ? undefined : ownField(tree, "directoryModes")) ?? {});
  if (modes.length > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' has more than ${SNAPSHOT_MAX_FILES} folders.`);
  }
  return modes.filter(([folder]) => isSafeSnapshotPath(folder)).map(([folder, mode]) => ({ path: folder, mode: snapshotMode(mode)! }));
}

/** Input to {@link commitSnapshotManifest}: the already-stored, already-verified file entries. */
export interface CommitSnapshotManifestInput {
  readonly artifacts: ArtifactFS;
  readonly tenantId: string;
  readonly sandboxId: string;
  readonly sourceWorkspaceId: string;
  readonly createdAt: string;
  readonly entries: readonly SnapshotEntry[];
  readonly directories?: readonly SnapshotDirectory[];
}

/**
 * Store the manifest that makes a set of stored file artifacts one snapshot bundle, read it back
 * byte for byte, and return its ref. Shared by the provider capture above and the workspace I/O
 * capture (`./workspace-io.js`), so both produce the same manifest for the same files.
 */
export async function commitSnapshotManifest(input: CommitSnapshotManifestInput): Promise<ArtifactRef> {
  const { artifacts, sandboxId, sourceWorkspaceId, createdAt } = input;
  const tenantId = managedSandboxTenantId(declaredManagedSandboxTenantId(input, "The snapshot manifest input")); // rule R
  // Sort by path so the manifest bytes are order-independent: two snapshots of the
  // same file set produce the same manifest, maximizing bundle-level dedup.
  const entries = [...input.entries].sort(byPath);
  const directories = [...(ownField(input, "directories") ?? [])].sort(byPath);
  const manifest: SnapshotManifest = {
    protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
    tenantId,
    sandboxId,
    sourceWorkspaceId,
    createdAt,
    entries,
    ...(directories.length > 0 ? { directories } : {})
  };
  const serialized = JSON.stringify(manifest);
  const snapshotRef = await artifacts.put(serialized, {
    kind: "snapshot",
    mediaType: "application/json",
    label: `managed-sandbox-snapshot:${sandboxId}`,
    metadata: { tenantId, sandboxId, sourceWorkspaceId, fileCount: entries.length } as JsonObject
  });
  if (!isArtifactRef(snapshotRef, "snapshot")) {
    throw new ManagedSandboxError("snapshot_corrupt", "Artifact store returned a malformed snapshot manifest ref.");
  }
  try {
    if ((await artifacts.getText(snapshotRef)) !== serialized) {
      throw new Error("stored manifest bytes differ from the committed manifest");
    }
  } catch (error) {
    throw new ManagedSandboxError(
      "snapshot_corrupt",
      `Snapshot manifest ${snapshotRef.id} was not durably readable after commit: ${errorMessage(error)}`,
      { cause: error }
    );
  }
  return snapshotRef;
}

function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export interface RestoreSnapshotIdentity {
  readonly tenantId: string;
  readonly sandboxId: string;
}

/**
 * Read a whole snapshot bundle into an in-memory `path -> bytes` map, VERIFYING
 * every artifact (manifest + each file) before returning. WHY verify-all-first:
 * the caller seeds a fresh workspace only from the returned map, so any tamper or
 * missing artifact aborts here with NOTHING created - the fail-closed resume
 * contract (the sandbox stays hibernated, its snapshot ref retained for retry).
 * Every underlying {@link ArtifactFsError} is wrapped as `snapshot_corrupt`.
 * When supplied, `fileModes` receives declared POSIX modes only after the whole
 * bundle verifies. The byte-map return value and legacy manifests are unchanged.
 */
export async function restoreSnapshotFiles(
  artifacts: ArtifactFS,
  snapshotRef: ArtifactRef,
  expected?: RestoreSnapshotIdentity,
  fileModes?: Record<string, number>
): Promise<Record<string, Uint8Array>> {
  const contents = await restoreSnapshotWorkspace(artifacts, snapshotRef, expected);
  if (fileModes !== undefined) {
    for (const [filePath, mode] of Object.entries(contents.fileModes ?? {})) setOwn(fileModes, filePath, mode);
  }
  return contents.files;
}

/** What a snapshot holds, as the fields of the workspace spec that make it again. */
export interface SnapshotWorkspaceContents extends Pick<SandboxWorkspaceSpec, "fileModes" | "directoryModes"> {
  readonly files: Record<string, Uint8Array>;
}

/**
 * Read a whole snapshot bundle as {@link restoreSnapshotFiles} does, with everything else it holds. Spread the result
 * into the `spec` of `allocate` or `createWorkspace` to make the same workspace again, for example for a copy of a
 * sandbox: a field that a later version adds then comes along.
 */
export async function restoreSnapshotWorkspace(
  artifacts: ArtifactFS,
  snapshotRef: ArtifactRef,
  expected?: RestoreSnapshotIdentity
): Promise<SnapshotWorkspaceContents> {
  const manifest = await readManifest(artifacts, snapshotRef);
  if (expected !== undefined) {
    const expectedTenantId = managedSandboxTenantId(declaredManagedSandboxTenantId(expected, "The snapshot restore identity")); // rule R
    const manifestTenantId = declaredManagedSandboxTenantId(manifest, "The snapshot manifest") ?? DEFAULT_MANAGED_SANDBOX_TENANT_ID;
    if (manifestTenantId !== expectedTenantId || manifest.sandboxId !== expected.sandboxId) {
      throw new ManagedSandboxError(
        "snapshot_corrupt",
        `Snapshot ${snapshotRef.id} belongs to tenant/sandbox '${manifestTenantId}/${manifest.sandboxId}', not '${expectedTenantId}/${expected.sandboxId}'.`
      );
    }
  }
  const files = Object.create(null) as Record<string, Uint8Array>;
  const modes = Object.create(null) as Record<string, number>;
  const seenPaths = new Set<string>();
  for (const entry of manifest.entries) {
    if (!isSafeSnapshotPath(entry.path) || !isArtifactRef(entry.ref, "file") || seenPaths.has(entry.path)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest has a malformed entry for ${snapshotRef.id}.`);
    }
    const mode = snapshotMode(ownField(entry, "mode"));
    if (mode !== undefined) modes[entry.path] = mode;
    seenPaths.add(entry.path);
    try {
      files[entry.path] = await artifacts.get(entry.ref);
    } catch (error) {
      throw new ManagedSandboxError(
        "snapshot_corrupt",
        `Snapshot file '${entry.path}' failed integrity for ${snapshotRef.id}: ${errorMessage(error)}`,
        { cause: error }
      );
    }
  }
  const directoryModes = manifestDirectories(manifest, seenPaths, snapshotRef.id);
  return {
    files,
    ...(Object.keys(modes).length > 0 ? { fileModes: modes } : {}),
    ...(Object.keys(directoryModes).length > 0 ? { directoryModes } : {})
  };
}

/** The folders of a manifest, refused unless each has a safe path of its own that no file is in the way of. */
function manifestDirectories(manifest: SnapshotManifest, files: ReadonlySet<string>, snapshotId: string): Record<string, number> {
  const modes = Object.create(null) as Record<string, number>;
  const directories: unknown = ownField(manifest, "directories") ?? [];
  if (!Array.isArray(directories) || directories.length > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotId} has an unexpected shape.`);
  }
  for (const directory of directories as readonly unknown[]) {
    const folder = directory === null ? undefined : ownField(directory, "path");
    const mode = directory === null ? undefined : snapshotMode(ownField(directory, "mode"));
    if (!isSafeSnapshotPath(folder) || mode === undefined || Object.hasOwn(modes, folder)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest has a malformed folder for ${snapshotId}.`);
    }
    modes[folder] = mode;
  }
  const conflict = conflictingPath(files, Object.keys(modes), "/");
  if (conflict !== undefined) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotId} has '${conflict}' as a file and as a folder.`);
  }
  return modes;
}

/** Fetch + parse the manifest artifact, mapping any integrity/shape failure to `snapshot_corrupt`. */
async function readManifest(artifacts: ArtifactFS, snapshotRef: ArtifactRef): Promise<SnapshotManifest> {
  if (!isArtifactRef(snapshotRef, "snapshot")) {
    throw new ManagedSandboxError("snapshot_corrupt", "Snapshot manifest reference is malformed.");
  }
  let text: string;
  try {
    text = await artifacts.getText(snapshotRef);
  } catch (error) {
    throw new ManagedSandboxError(
      "snapshot_corrupt",
      `Snapshot manifest ${snapshotRef.id} is missing or tampered: ${errorMessage(error)}`,
      { cause: error }
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotRef.id} is not valid JSON.`, {
      cause: error
    });
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as SnapshotManifest).protocol !== OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL ||
    (ownField(parsed as SnapshotManifest, "tenantId") !== undefined &&
      !isManagedSandboxIdentifier(ownField(parsed as SnapshotManifest, "tenantId"))) ||
    !isManagedSandboxIdentifier((parsed as SnapshotManifest).sandboxId) ||
    !isManagedSandboxIdentifier((parsed as SnapshotManifest).sourceWorkspaceId) ||
    !isIsoTimestamp((parsed as SnapshotManifest).createdAt) ||
    !Array.isArray((parsed as SnapshotManifest).entries) ||
    (parsed as SnapshotManifest).entries.length > SNAPSHOT_MAX_FILES
  ) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotRef.id} has an unexpected shape.`);
  }
  return parsed as SnapshotManifest;
}

/**
 * The workspace-relative path a collected file ref carries. Prefers the explicit
 * `metadata.relativePath` and falls back to `label` (the collection convention);
 * a ref with neither cannot be placed, so capture fails closed rather than guess.
 */
function relativePathOf(ref: ArtifactRef): string {
  const metaPath = ref.metadata?.["relativePath"];
  if (typeof metaPath === "string" && metaPath.length > 0) {
    return requireSafeSnapshotPath(metaPath, ref.id);
  }
  const label = ref.metadata?.["label"];
  if (typeof label === "string" && label.length > 0) {
    return requireSafeSnapshotPath(label, ref.id);
  }
  throw new ManagedSandboxError(
    "snapshot_corrupt",
    `Collected artifact ${ref.id} has no relative path metadata; cannot place it in a snapshot.`
  );
}

function requireSafeSnapshotPath(value: string, refId: string): string {
  if (!isSafeSnapshotPath(value)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Collected artifact ${refId} has an unsafe relative path '${value}'.`);
  }
  return value;
}

/**
 * A workspace-relative POSIX path a snapshot may hold: non-empty, at most 4,096 characters, no
 * leading `/`, no empty, `.` or `..` segment, no backslash and no control character.
 */
export function isSafeSnapshotPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  return !value.startsWith("/") && segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isArtifactRef(value: unknown, expectedKind: "file" | "snapshot"): value is ArtifactRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const ref = value as Record<string, unknown>;
  return (
    ref.protocol === OMEGA_ARTIFACT_REF_PROTOCOL &&
    typeof ref.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(ref.sha256) &&
    ref.id === `sha256-${ref.sha256}` &&
    ref.kind === expectedKind &&
    (ref.sizeBytes === undefined || (Number.isSafeInteger(ref.sizeBytes) && (ref.sizeBytes as number) >= 0))
  );
}

/** Restore ordinary permissions only, never file-type or set-id bits. */
function snapshotMode(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0o777) {
    throw new ManagedSandboxError("snapshot_corrupt", "Snapshot file has an invalid permission mode.");
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import { ownField, setOwn } from "../../own-fields.js";
import { declaredManagedSandboxTenantId } from "./declared-tenant.js";
