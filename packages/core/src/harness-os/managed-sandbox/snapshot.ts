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
 * The folders of the workspace, empty ones too, its links and the times of files and folders are in the manifest
 * itself, so they are covered by the same address. What a snapshot cannot keep, such as a link that leaves the
 * workspace, is named in it. A manifest without them (saved by an older Omega, or by a provider that does not tell)
 * restores the files alone.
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
import type { SandboxProvider, SandboxWorkspace, SandboxWorkspaceLeftOut, SandboxWorkspaceSpec, SandboxWorkspaceTree } from "../../harness-os-sandbox.js";
import { linksThatLeave } from "../sandbox/workspace-links.js";
import { conflictingPath, isModifiedTime } from "../sandbox/workspace-tree.js";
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
  /** Optional time of the last change, in milliseconds since 1970; absent in older snapshots. */
  readonly mtimeMs?: number;
}

/** One folder in a snapshot manifest. */
export interface SnapshotDirectory {
  readonly path: string;
  /** POSIX permission bits (0000-0777). */
  readonly mode: number;
  /** Optional time of the last change, in milliseconds since 1970. */
  readonly mtimeMs?: number;
}

/** One symbolic link in a snapshot manifest. */
export interface SnapshotLink {
  readonly path: string;
  /**
   * Relative, or absolute below `/workspace`, which stands for the root of the workspace. In the snapshot of a
   * container it may also be a Python interpreter of the image, such as `/usr/bin/python3`.
   */
  readonly target: string;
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
  /** Every link that stays inside the workspace, sorted by path. Absent when it has none, and in older snapshots. */
  readonly links?: readonly SnapshotLink[];
  /** What the workspace had besides all this and the snapshot does not hold, sorted by path. Absent when nothing. */
  readonly leftOut?: readonly SandboxWorkspaceLeftOut[];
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
    // A provider that does not tell the links through `onWorkspaceTree` must refuse them before lifecycle cleanup.
    rejectSymlinks: true,
    onWorkspaceTree: (found) => { tree = found; }
  });
  if (!Array.isArray(collected)) {
    throw new ManagedSandboxError("provider_invalid", `Provider '${provider.kind}' returned a malformed snapshot collection.`);
  }
  if (collected.length > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' has more than ${SNAPSHOT_MAX_FILES} files.`);
  }
  const contents = capturedTree(tree, provider.kind, sandboxId);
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
      throw new ManagedSandboxError("snapshot_corrupt", `Provider returned duplicate snapshot path '${shownPath(entryPath)}'.`);
    }
    try {
      await artifacts.get(ref);
    } catch (error) {
      throw new ManagedSandboxError(
        "snapshot_corrupt",
        `Provider snapshot file '${shownPath(entryPath)}' was not durably readable: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    seenPaths.add(entryPath);
    entries.push({ path: entryPath, ref, ...(mode !== undefined ? { mode } : {}), ...contents.modified(entryPath) });
  }
  const { directories, links, leftOut } = contents;
  return commitSnapshotManifest({
    artifacts, tenantId, sandboxId, sourceWorkspaceId: workspace.id, createdAt, entries, directories, links, leftOut
  });
}

/** What the provider told besides the files. Names a snapshot cannot hold are left out, and named. */
function capturedTree(tree: SandboxWorkspaceTree | undefined, kind: string, sandboxId: string):
  Required<Pick<SnapshotManifest, "directories" | "links" | "leftOut">> & { readonly modified: (path: string) => { readonly mtimeMs?: number } } {
  const told = <K extends keyof SandboxWorkspaceTree>(field: K): SandboxWorkspaceTree[K] | undefined =>
    tree === undefined ? undefined : ownField(tree, field);
  const leftOut = [...(told("leftOut") ?? [])];
  const safe = <T>(entries: Array<[string, T]>, leave: (path: string, value: T) => SandboxWorkspaceLeftOut): Array<[string, T]> =>
    entries.filter(([entryPath, value]) => isSafeSnapshotPath(entryPath) || void leftOut.push(leave(entryPath, value)));
  const times = told("modifiedTimes") ?? {};
  const modified = (entryPath: string): { readonly mtimeMs?: number } => {
    const mtimeMs = ownField(times, entryPath);
    return isModifiedTime(mtimeMs) ? { mtimeMs } : {};
  };
  const directories = safe(Object.entries(told("directoryModes") ?? {}), (folder) => ({ path: folder }))
    .map(([folder, mode]) => ({ path: folder, mode: snapshotMode(mode)!, ...modified(folder) }));
  const links = safe(Object.entries(told("links") ?? {}), (link, target) => ({ path: link, target }))
    .map(([link, target]) => ({ path: link, target }));
  for (const [what, count] of [["folders", directories.length], ["links and unreadable files", links.length + leftOut.length]] as const) {
    if (count > SNAPSHOT_MAX_FILES) {
      throw new ManagedSandboxError("snapshot_too_large", `Snapshot of '${sandboxId}' has more than ${SNAPSHOT_MAX_FILES} ${what}.`);
    }
  }
  if (linksThatLeave(Object.fromEntries(links.map(({ path: link, target }) => [link, target])), true).size > 0) {
    throw new ManagedSandboxError("provider_invalid", `Provider '${kind}' returned a link that leaves the workspace.`);
  }
  return { directories, links, leftOut, modified };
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
  readonly links?: readonly SnapshotLink[];
  readonly leftOut?: readonly SandboxWorkspaceLeftOut[];
}

/** The names of at most so many left-out things go into the metadata of the snapshot ref; the manifest has all. */
const LEFT_OUT_NAMED = 20;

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
  const sorted = <T extends { readonly path: string }>(field: "directories" | "links" | "leftOut"): T[] =>
    ([...(ownField(input, field) ?? [])] as unknown as T[]).sort(byPath);
  const directories = sorted<SnapshotDirectory>("directories");
  const links = sorted<SnapshotLink>("links");
  const leftOut = sorted<SandboxWorkspaceLeftOut>("leftOut");
  const manifest: SnapshotManifest = {
    protocol: OMEGA_MANAGED_SANDBOX_SNAPSHOT_PROTOCOL,
    tenantId,
    sandboxId,
    sourceWorkspaceId,
    createdAt,
    entries,
    ...(directories.length > 0 ? { directories } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(leftOut.length > 0 ? { leftOut } : {})
  };
  const serialized = JSON.stringify(manifest);
  const snapshotRef = await artifacts.put(serialized, {
    kind: "snapshot",
    mediaType: "application/json",
    label: `managed-sandbox-snapshot:${sandboxId}`,
    metadata: {
      tenantId, sandboxId, sourceWorkspaceId, fileCount: entries.length,
      ...(leftOut.length > 0 ? {
        leftOutCount: leftOut.length,
        leftOut: leftOut.slice(0, LEFT_OUT_NAMED)
          .map(({ path: name, target }) => target === undefined ? shownPath(name) : `${shownPath(name)} -> ${shownPath(target)}`)
      } : {})
    } as JsonObject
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
export interface SnapshotWorkspaceContents extends Pick<SandboxWorkspaceSpec, "fileModes" | "directoryModes" | "modifiedTimes" | "links"> {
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
  const modifiedTimes = Object.create(null) as Record<string, number>;
  const seenPaths = new Set<string>();
  for (const entry of manifest.entries) {
    if (!isSafeSnapshotPath(entry.path) || !isArtifactRef(entry.ref, "file") || seenPaths.has(entry.path)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest has a malformed entry for ${snapshotRef.id}.`);
    }
    const mode = snapshotMode(ownField(entry, "mode"));
    if (mode !== undefined) modes[entry.path] = mode;
    const mtimeMs = snapshotTime(ownField(entry, "mtimeMs"));
    if (mtimeMs !== undefined) modifiedTimes[entry.path] = mtimeMs;
    seenPaths.add(entry.path);
    try {
      files[entry.path] = await artifacts.get(entry.ref);
    } catch (error) {
      throw new ManagedSandboxError(
        "snapshot_corrupt",
        `Snapshot file '${shownPath(entry.path)}' failed integrity for ${snapshotRef.id}: ${errorMessage(error)}`,
        { cause: error }
      );
    }
  }
  const links = manifestLinks(manifest, snapshotRef.id);
  const directoryModes = manifestDirectories(manifest, modifiedTimes, snapshotRef.id);
  const conflict = conflictingPath(seenPaths, Object.keys(links), Object.keys(directoryModes), "/");
  if (conflict !== undefined) {
    throw new ManagedSandboxError(
      "snapshot_corrupt",
      `Snapshot manifest ${snapshotRef.id} has '${conflict}' as more than one of a file, a folder and a link.`
    );
  }
  return {
    files,
    ...(Object.keys(modes).length > 0 ? { fileModes: modes } : {}),
    ...(Object.keys(directoryModes).length > 0 ? { directoryModes } : {}),
    ...(Object.keys(modifiedTimes).length > 0 ? { modifiedTimes } : {}),
    ...(Object.keys(links).length > 0 ? { links } : {})
  };
}

/** The modes of the folders of a manifest, refused unless each has a safe path. Their times go into `modifiedTimes`. */
function manifestDirectories(manifest: SnapshotManifest, modifiedTimes: Record<string, number>, snapshotId: string): Record<string, number> {
  const modes = Object.create(null) as Record<string, number>;
  for (const directory of manifestList(manifest, "directories", snapshotId)) {
    const folder = directory["path"];
    const mode = snapshotMode(directory["mode"]);
    if (!isSafeSnapshotPath(folder) || mode === undefined || Object.hasOwn(modes, folder)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest has a malformed folder for ${snapshotId}.`);
    }
    modes[folder] = mode;
    const mtimeMs = snapshotTime(directory["mtimeMs"]);
    if (mtimeMs !== undefined) modifiedTimes[folder] = mtimeMs;
  }
  return modes;
}

/** The links of a manifest, refused when one leaves the workspace: a snapshot can come from somebody else. */
function manifestLinks(manifest: SnapshotManifest, snapshotId: string): Record<string, string> {
  const links = Object.create(null) as Record<string, string>;
  for (const { path: link, target } of manifestList(manifest, "links", snapshotId)) {
    if (!isSafeSnapshotPath(link) || typeof target !== "string" || Object.hasOwn(links, link)) {
      throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest has a malformed link for ${snapshotId}.`);
    }
    links[link] = target;
  }
  for (const link of linksThatLeave(links, true)) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotId} has a link that leaves the workspace: '${shownPath(link)}'.`);
  }
  return links;
}

/** An optional list of a manifest, each element with its own fields only. */
function manifestList(manifest: SnapshotManifest, field: "directories" | "links", snapshotId: string): Array<Record<string, unknown>> {
  const list: unknown = ownField(manifest, field) ?? [];
  if (!Array.isArray(list) || list.length > SNAPSHOT_MAX_FILES) {
    throw new ManagedSandboxError("snapshot_corrupt", `Snapshot manifest ${snapshotId} has an unexpected shape.`);
  }
  return list.map((element: unknown) => Object.assign(Object.create(null) as Record<string, unknown>, element));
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
    throw new ManagedSandboxError("snapshot_corrupt", `Collected artifact ${refId} has an unsafe relative path '${shownPath(value)}'.`);
  }
  return value;
}

/**
 * A workspace-relative POSIX path a snapshot may hold: non-empty, at most 4,096 characters, no
 * leading `/`, no empty, `.` or `..` segment, no NUL and, on Windows, where it separates folders, no backslash.
 */
export function isSafeSnapshotPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    (process.platform === "win32" && value.includes("\\")) ||
    value.includes("\0")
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

function snapshotTime(value: unknown): number | undefined {
  if (value === undefined || isModifiedTime(value)) return value;
  throw new ManagedSandboxError("snapshot_corrupt", "Snapshot file has an invalid modification time.");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
import { ownField, setOwn } from "../../own-fields.js";
import { declaredManagedSandboxTenantId } from "./declared-tenant.js";
import { shownPath } from "./shown-path.js";
