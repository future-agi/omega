/**
 * Tenant-Scoped Content-Addressed Media Artifact Vault (`mmv1`).
 *
 * Stores raw multimodal blobs keyed by SHA-256 under strict tenant partitions
 * (`orgId/workspaceId/ownerId/agentId/sessionId`) so cross-tenant reads ALWAYS
 * fail closed with HTTP 403 (`MM_TENANT_FORBIDDEN`), even when an attacker knows
 * the exact `artifactRef` or `sha256` from another tenant.
 *
 * Ships two complete implementations:
 *  - {@link InMemoryMediaVault}: fast, isolated, zero-filled on erasure.
 *  - {@link FileSystemMediaVault}: atomic `openSync(0o600) + writeSync + fsyncSync + renameSync`,
 *    per-tenant directory partitioning (`0o700`), reference-counted record linkage, and
 *    cryptographic overwrite + fsync + unlink cascading GDPR erasure with zero orphan blobs.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from "node:fs";
import path from "node:path";
import type { MemorySourceModality } from "../ingest/connector-types.js";
import type { MemoryDocumentBinding } from "../ingest/types.js";
import { ownField, regExpTester } from "../internal/own-fields.js";
import { verifiablyDeleteMemory, type MemoryDeletionReceipt, type VerifiableDeleteOptions } from "../memory-deletion.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryScope } from "../types.js";
import {
  MultimodalMediaError,
  verifyMediaBytes,
  type MediaFormat
} from "./magic-bytes.js";

/** Protocol version prefix for all content-addressed vault artifact references. */
export const MEDIA_VAULT_REF_PREFIX = "mmv1" as const;

/** Tenant partition identity required for every vault operation. */
export interface MediaVaultTenant {
  readonly scope: MemoryScope;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly ownerId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
}

/** Input to {@link MediaVault.put}. */
export interface MediaVaultPutInput {
  readonly tenant: MediaVaultTenant;
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly claimedMediaType?: string;
  readonly maxBytes?: number;
  readonly strictClaimMatch?: boolean;
  /** Optional memory record IDs to immediately bind for reference counting. */
  readonly recordIds?: readonly string[];
  /** Optional ISO-8601 timestamp for deterministic tests. */
  readonly now?: () => string;
}

/** Metadata stored alongside each tenant-scoped content-addressed artifact. */
export interface MediaArtifactMeta {
  readonly artifactRef: string;
  readonly sha256: string;
  readonly tenantKey: string;
  readonly format: MediaFormat;
  readonly mediaType: string;
  readonly modality: MemorySourceModality;
  readonly byteLength: number;
  readonly filename?: string;
  readonly createdAt: string;
  readonly recordIds: readonly string[];
  readonly refCount: number;
}

/** Result returned by {@link MediaVault.get}. */
export interface MediaVaultReadResult {
  readonly meta: MediaArtifactMeta;
  readonly bytes: Uint8Array;
}

/** Result returned by {@link MediaVault.eraseForRecords}. */
export interface MediaVaultCascadeEraseResult {
  readonly detachedRecordIds: readonly string[];
  readonly erasedArtifactRefs: readonly string[];
  readonly retainedArtifactRefs: readonly string[];
}

/** Unified tenant-scoped content-addressed media artifact vault contract. */
export interface MediaVault {
  put(input: MediaVaultPutInput): Promise<MediaArtifactMeta>;
  get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult>;
  head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined>;
  attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta>;
  detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }>;
  eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult>;
  eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean>;
  list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]>;
}

const isSafeTenantSegment = regExpTester(/^[A-Za-z0-9._:@-]+$/);
const isSha256Hex = regExpTester(/^[a-f0-9]{64}$/);
const isTenantHashHex = regExpTester(/^[a-f0-9]{24}$/);

function cleanTenantId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" must not be blank.`);
  }
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0") || !isSafeTenantSegment(trimmed)) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Tenant field "${label}" contains forbidden characters.`);
  }
  return trimmed;
}

/** Normalize a `MemoryDocumentBinding` or `MediaVaultTenant` into a strict canonical tenant partition key & hash. */
export function normalizeMediaVaultTenant(tenant: MediaVaultTenant | MemoryDocumentBinding): {
  readonly tenantKey: string;
  readonly tenantHash: string;
  readonly orgPartition: string;
  readonly workspacePartition: string;
} {
  if (tenant === null || typeof tenant !== "object") {
    throw new MultimodalMediaError("MM_INVALID_TENANT", "MediaVault operation requires an explicit tenant binding.");
  }
  const scope = ownField(tenant, "scope");
  if (
    scope !== "global" &&
    scope !== "org" &&
    scope !== "workspace" &&
    scope !== "agent" &&
    scope !== "user" &&
    scope !== "session"
  ) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", `Invalid media vault tenant scope "${String(scope)}".`);
  }

  const orgId = cleanTenantId(ownField(tenant, "orgId"), "orgId");
  const workspaceId = cleanTenantId(ownField(tenant, "workspaceId"), "workspaceId");
  const ownerId = cleanTenantId(ownField(tenant, "ownerId"), "ownerId");
  const agentId = cleanTenantId(ownField(tenant, "agentId"), "agentId");
  const sessionId = cleanTenantId(ownField(tenant, "sessionId"), "sessionId");

  if (scope === "org" && orgId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "org" requires `orgId`.');
  }
  if (scope === "workspace" && workspaceId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "workspace" requires `workspaceId`.');
  }
  if (scope === "user" && ownerId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "user" requires `ownerId`.');
  }
  if (scope === "agent" && agentId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "agent" requires `agentId`.');
  }
  if (scope === "session" && sessionId === undefined) {
    throw new MultimodalMediaError("MM_INVALID_TENANT", 'Tenant scope "session" requires `sessionId`.');
  }

  const orgPartition = orgId ?? "_no_org";
  const workspacePartition = workspaceId ?? "_no_ws";
  const tenantKey = [
    `scope=${scope}`,
    `org=${orgPartition}`,
    `ws=${workspacePartition}`,
    `owner=${ownerId ?? "_"}`,
    `agent=${agentId ?? "_"}`,
    `session=${sessionId ?? "_"}`
  ].join("/");
  const tenantHash = createHash("sha256").update(tenantKey, "utf8").digest("hex").slice(0, 24);
  return { tenantKey, tenantHash, orgPartition, workspacePartition };
}

/** Parse and validate a `mmv1:<tenantHash>:<sha256>` artifact reference. */
export function parseMediaArtifactRef(artifactRef: string): { readonly tenantHash: string; readonly sha256: string } {
  if (typeof artifactRef !== "string") {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", "Artifact reference must be a string.");
  }
  const parts = artifactRef.split(":");
  if (parts.length !== 3 || parts[0] !== MEDIA_VAULT_REF_PREFIX) {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", `Malformed artifactRef "${artifactRef}".`);
  }
  const tenantHash = parts[1] ?? "";
  const sha256 = parts[2] ?? "";
  if (!isTenantHashHex(tenantHash) || !isSha256Hex(sha256)) {
    throw new MultimodalMediaError("MM_INVALID_REFERENCE", `Invalid hash segments in artifactRef "${artifactRef}".`);
  }
  return { tenantHash, sha256 };
}

function buildArtifactRef(tenantHash: string, sha256: string): string {
  return `${MEDIA_VAULT_REF_PREFIX}:${tenantHash}:${sha256}`;
}

function assertRefMatchesTenant(artifactRef: string, tenant: MediaVaultTenant): {
  readonly tenantKey: string;
  readonly tenantHash: string;
  readonly orgPartition: string;
  readonly workspacePartition: string;
  readonly sha256: string;
} {
  const normalized = normalizeMediaVaultTenant(tenant);
  const parsed = parseMediaArtifactRef(artifactRef);
  if (parsed.tenantHash !== normalized.tenantHash) {
    throw new MultimodalMediaError(
      "MM_TENANT_FORBIDDEN",
      `Cross-tenant media artifact access denied for "${artifactRef}" (403 Forbidden).`,
      { httpStatus: 403, details: { artifactRef } }
    );
  }
  return { ...normalized, sha256: parsed.sha256 };
}

function uniqueNonEmptyStrings(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      seen.add(v.trim());
    }
  }
  return [...seen].sort();
}

function mergeRecordIds(existing: readonly string[], added: readonly string[] | undefined): string[] {
  const merged = new Set<string>(existing);
  for (const id of uniqueNonEmptyStrings(added)) {
    merged.add(id);
  }
  return [...merged].sort();
}

function cloneMeta(info: MediaArtifactMeta): MediaArtifactMeta {
  return {
    ...info,
    recordIds: [...info.recordIds],
    refCount: info.recordIds.length
  };
}

interface InMemoryVaultEntry {
  info: MediaArtifactMeta;
  bytes: Uint8Array;
}

/**
 * In-memory tenant-scoped content-addressed media artifact vault.
 * Copies blobs on write and read, enforces strict 403 tenant isolation,
 * and cryptographically zero-fills buffers on erasure.
 */
export class InMemoryMediaVault implements MediaVault {
  private readonly entries = new Map<string, InMemoryVaultEntry>();

  async put(input: MediaVaultPutInput): Promise<MediaArtifactMeta> {
    const normalized = normalizeMediaVaultTenant(input.tenant);
    const detected = verifyMediaBytes(input.bytes, {
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      ...(input.claimedMediaType !== undefined ? { claimedMediaType: input.claimedMediaType } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.strictClaimMatch !== undefined ? { strictClaimMatch: input.strictClaimMatch } : {})
    });

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const artifactRef = buildArtifactRef(normalized.tenantHash, sha256);
    const existing = this.entries.get(artifactRef);

    if (existing !== undefined) {
      const mergedIds = mergeRecordIds(existing.info.recordIds, input.recordIds);
      existing.info = {
        ...existing.info,
        recordIds: mergedIds,
        refCount: mergedIds.length
      };
      return cloneMeta(existing.info);
    }

    const recordIds = uniqueNonEmptyStrings(input.recordIds);
    const info: MediaArtifactMeta = {
      artifactRef,
      sha256,
      tenantKey: normalized.tenantKey,
      format: detected.format,
      mediaType: detected.mediaType,
      modality: detected.modality,
      byteLength: input.bytes.byteLength,
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      createdAt: (input.now ?? (() => new Date().toISOString()))(),
      recordIds,
      refCount: recordIds.length
    };
    this.entries.set(artifactRef, {
      info,
      bytes: new Uint8Array(input.bytes)
    });
    return cloneMeta(info);
  }

  async get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    return {
      meta: cloneMeta(entry.info),
      bytes: new Uint8Array(entry.bytes)
    };
  }

  async head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    return entry !== undefined ? cloneMeta(entry.info) : undefined;
  }

  async attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    const merged = mergeRecordIds(entry.info.recordIds, recordIds);
    entry.info = { ...entry.info, recordIds: merged, refCount: merged.length };
    return cloneMeta(entry.info);
  }

  async detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      return { remainingRefs: 0, erased: false };
    }
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const remaining = entry.info.recordIds.filter((id) => !removeSet.has(id));
    if (remaining.length === 0) {
      entry.bytes.fill(0);
      this.entries.delete(artifactRef);
      return { remainingRefs: 0, erased: true };
    }
    entry.info = { ...entry.info, recordIds: remaining, refCount: remaining.length };
    return { remainingRefs: remaining.length, erased: false };
  }

  async eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const erasedArtifactRefs: string[] = [];
    const retainedArtifactRefs: string[] = [];

    for (const [ref, entry] of [...this.entries.entries()]) {
      if (entry.info.tenantKey !== normalized.tenantKey) {
        continue;
      }
      if (!entry.info.recordIds.some((id) => removeSet.has(id))) {
        continue;
      }
      const remaining = entry.info.recordIds.filter((id) => !removeSet.has(id));
      if (remaining.length === 0) {
        entry.bytes.fill(0);
        this.entries.delete(ref);
        erasedArtifactRefs.push(ref);
      } else {
        entry.info = { ...entry.info, recordIds: remaining, refCount: remaining.length };
        retainedArtifactRefs.push(ref);
      }
    }

    return {
      detachedRecordIds: [...removeSet].sort(),
      erasedArtifactRefs: erasedArtifactRefs.sort(),
      retainedArtifactRefs: retainedArtifactRefs.sort()
    };
  }

  async eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean> {
    assertRefMatchesTenant(artifactRef, tenant);
    const entry = this.entries.get(artifactRef);
    if (entry === undefined) {
      return false;
    }
    entry.bytes.fill(0);
    this.entries.delete(artifactRef);
    return true;
  }

  async list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const out: MediaArtifactMeta[] = [];
    for (const entry of this.entries.values()) {
      if (entry.info.tenantKey === normalized.tenantKey) {
        out.push(cloneMeta(entry.info));
      }
    }
    return out.sort((a, b) => a.artifactRef.localeCompare(b.artifactRef));
  }
}

function writeFileAtomically0600(targetPath: string, data: Uint8Array): void {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    let offset = 0;
    while (offset < data.byteLength) {
      const written = writeSync(fd, data, offset, data.byteLength - offset);
      if (written <= 0) {
        throw new Error(`Short write while persisting "${targetPath}".`);
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore cleanup close error */ }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* ignore cleanup unlink error */ }
    throw error;
  }
}

function cryptographicOverwriteAndUnlink(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return false;
  }
  const size = statSync(filePath).size;
  if (size > 0) {
    let fd: number | undefined;
    try {
      fd = openSync(filePath, "r+");
      const chunkSize = Math.min(size, 64 * 1024);
      const randomPass = randomBytes(chunkSize);
      const zeroPass = new Uint8Array(chunkSize);
      for (const pass of [randomPass, zeroPass]) {
        let written = 0;
        while (written < size) {
          const len = Math.min(chunkSize, size - written);
          writeSync(fd, pass, 0, len, written);
          written += len;
        }
        fsyncSync(fd);
      }
      closeSync(fd);
      fd = undefined;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  unlinkSync(filePath);
  return true;
}

/**
 * Durable, atomic filesystem media artifact vault.
 *
 * Partition layout: `<rootDir>/<orgPartition>/<workspacePartition>/<tenantHash>/<sha256>.blob`
 * and `<sha256>.meta.json`, all written atomically with `openSync(0o600) + fsyncSync + renameSync`.
 * Cryptographic erasure overwrites blobs with random + zero bytes + fsync before unlinking.
 */
export class FileSystemMediaVault implements MediaVault {
  readonly rootDir: string;

  constructor(rootDir: string) {
    if (typeof rootDir !== "string" || rootDir.trim().length === 0) {
      throw new MultimodalMediaError("MM_INVALID_REFERENCE", "FileSystemMediaVault requires a non-empty root directory path.");
    }
    this.rootDir = path.resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
  }

  private tenantDir(normalized: { readonly orgPartition: string; readonly workspacePartition: string; readonly tenantHash: string }): string {
    return path.join(this.rootDir, normalized.orgPartition, normalized.workspacePartition, normalized.tenantHash);
  }

  private pathsFor(
    normalized: { readonly orgPartition: string; readonly workspacePartition: string; readonly tenantHash: string },
    sha256: string
  ): { readonly blobPath: string; readonly metaPath: string } {
    const dir = this.tenantDir(normalized);
    return {
      blobPath: path.join(dir, `${sha256}.blob`),
      metaPath: path.join(dir, `${sha256}.meta.json`)
    };
  }

  private readMeta(metaPath: string): MediaArtifactMeta | undefined {
    if (!existsSync(metaPath)) return undefined;
    const raw = readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw) as MediaArtifactMeta;
    return cloneMeta(parsed);
  }

  private writeMeta(metaPath: string, meta: MediaArtifactMeta): void {
    const encoded = new TextEncoder().encode(JSON.stringify(meta, null, 2));
    writeFileAtomically0600(metaPath, encoded);
  }

  async put(input: MediaVaultPutInput): Promise<MediaArtifactMeta> {
    const normalized = normalizeMediaVaultTenant(input.tenant);
    const detected = verifyMediaBytes(input.bytes, {
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      ...(input.claimedMediaType !== undefined ? { claimedMediaType: input.claimedMediaType } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.strictClaimMatch !== undefined ? { strictClaimMatch: input.strictClaimMatch } : {})
    });

    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const artifactRef = buildArtifactRef(normalized.tenantHash, sha256);
    const { blobPath, metaPath } = this.pathsFor(normalized, sha256);

    const existing = this.readMeta(metaPath);
    if (existing !== undefined && existsSync(blobPath)) {
      const mergedIds = mergeRecordIds(existing.recordIds, input.recordIds);
      const updated: MediaArtifactMeta = {
        ...existing,
        recordIds: mergedIds,
        refCount: mergedIds.length
      };
      this.writeMeta(metaPath, updated);
      return cloneMeta(updated);
    }

    const recordIds = uniqueNonEmptyStrings(input.recordIds);
    const meta: MediaArtifactMeta = {
      artifactRef,
      sha256,
      tenantKey: normalized.tenantKey,
      format: detected.format,
      mediaType: detected.mediaType,
      modality: detected.modality,
      byteLength: input.bytes.byteLength,
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
      createdAt: (input.now ?? (() => new Date().toISOString()))(),
      recordIds,
      refCount: recordIds.length
    };
    writeFileAtomically0600(blobPath, input.bytes);
    this.writeMeta(metaPath, meta);
    return cloneMeta(meta);
  }

  async get(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaVaultReadResult> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const { blobPath, metaPath } = this.pathsFor(resolved, resolved.sha256);
    const meta = this.readMeta(metaPath);
    if (meta === undefined || !existsSync(blobPath)) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    const buf = readFileSync(blobPath);
    return {
      meta,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    };
  }

  async head(artifactRef: string, tenant: MediaVaultTenant): Promise<MediaArtifactMeta | undefined> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const { blobPath, metaPath } = this.pathsFor(resolved, resolved.sha256);
    if (!existsSync(blobPath)) return undefined;
    return this.readMeta(metaPath);
  }

  async attachRecords(artifactRef: string, tenant: MediaVaultTenant, recordIds: readonly string[]): Promise<MediaArtifactMeta> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const { blobPath, metaPath } = this.pathsFor(resolved, resolved.sha256);
    const existing = this.readMeta(metaPath);
    if (existing === undefined || !existsSync(blobPath)) {
      throw new MultimodalMediaError("MM_ARTIFACT_NOT_FOUND", `Media artifact "${artifactRef}" not found.`, {
        httpStatus: 404,
        details: { artifactRef }
      });
    }
    const merged = mergeRecordIds(existing.recordIds, recordIds);
    const updated: MediaArtifactMeta = { ...existing, recordIds: merged, refCount: merged.length };
    this.writeMeta(metaPath, updated);
    return cloneMeta(updated);
  }

  async detachRecords(
    artifactRef: string,
    tenant: MediaVaultTenant,
    recordIds: readonly string[]
  ): Promise<{ readonly remainingRefs: number; readonly erased: boolean }> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const { blobPath, metaPath } = this.pathsFor(resolved, resolved.sha256);
    const existing = this.readMeta(metaPath);
    if (existing === undefined) {
      return { remainingRefs: 0, erased: false };
    }
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const remaining = existing.recordIds.filter((id) => !removeSet.has(id));
    if (remaining.length === 0) {
      cryptographicOverwriteAndUnlink(blobPath);
      cryptographicOverwriteAndUnlink(metaPath);
      return { remainingRefs: 0, erased: true };
    }
    const updated: MediaArtifactMeta = { ...existing, recordIds: remaining, refCount: remaining.length };
    this.writeMeta(metaPath, updated);
    return { remainingRefs: remaining.length, erased: false };
  }

  async eraseForRecords(recordIds: readonly string[], tenant: MediaVaultTenant): Promise<MediaVaultCascadeEraseResult> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const dir = this.tenantDir(normalized);
    const removeSet = new Set(uniqueNonEmptyStrings(recordIds));
    const erasedArtifactRefs: string[] = [];
    const retainedArtifactRefs: string[] = [];

    if (!existsSync(dir)) {
      return {
        detachedRecordIds: [...removeSet].sort(),
        erasedArtifactRefs,
        retainedArtifactRefs
      };
    }

    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".meta.json")) continue;
      const metaPath = path.join(dir, file);
      const info = this.readMeta(metaPath);
      if (info === undefined) continue;
      if (!info.recordIds.some((id) => removeSet.has(id))) continue;
      const remaining = info.recordIds.filter((id) => !removeSet.has(id));
      const { blobPath } = this.pathsFor(normalized, info.sha256);
      if (remaining.length === 0) {
        cryptographicOverwriteAndUnlink(blobPath);
        cryptographicOverwriteAndUnlink(metaPath);
        erasedArtifactRefs.push(info.artifactRef);
      } else {
        this.writeMeta(metaPath, { ...info, recordIds: remaining, refCount: remaining.length });
        retainedArtifactRefs.push(info.artifactRef);
      }
    }

    return {
      detachedRecordIds: [...removeSet].sort(),
      erasedArtifactRefs: erasedArtifactRefs.sort(),
      retainedArtifactRefs: retainedArtifactRefs.sort()
    };
  }

  async eraseArtifact(artifactRef: string, tenant: MediaVaultTenant): Promise<boolean> {
    const resolved = assertRefMatchesTenant(artifactRef, tenant);
    const { blobPath, metaPath } = this.pathsFor(resolved, resolved.sha256);
    const blobRemoved = cryptographicOverwriteAndUnlink(blobPath);
    const metaRemoved = cryptographicOverwriteAndUnlink(metaPath);
    return blobRemoved || metaRemoved;
  }

  async list(tenant: MediaVaultTenant): Promise<readonly MediaArtifactMeta[]> {
    const normalized = normalizeMediaVaultTenant(tenant);
    const dir = this.tenantDir(normalized);
    if (!existsSync(dir)) {
      return [];
    }
    const out: MediaArtifactMeta[] = [];
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".meta.json")) continue;
      const meta = this.readMeta(path.join(dir, file));
      if (meta !== undefined) {
        out.push(meta);
      }
    }
    return out.sort((a, b) => a.artifactRef.localeCompare(b.artifactRef));
  }
}

/** Combined proof receipt for cascading memory + media-vault cryptographic erasure. */
export interface MultimodalErasureReceipt {
  readonly deletionReceipts: readonly MemoryDeletionReceipt[];
  readonly vaultErasure: MediaVaultCascadeEraseResult;
  readonly allVerified: boolean;
}

/**
 * Verifiably erase one or more multimodal memory records from `store` AND cascade-erase
 * any tenant-scoped media blobs in `vault` whose reference count reaches zero.
 */
export async function verifiablyEraseMultimodalMemory(
  store: MemoryStore,
  vault: MediaVault,
  tenant: MediaVaultTenant,
  recordIds: readonly string[],
  options?: VerifiableDeleteOptions
): Promise<MultimodalErasureReceipt> {
  // Validate tenant upfront so invalid tenants fail before mutating the store.
  normalizeMediaVaultTenant(tenant);
  const deletionReceipts: MemoryDeletionReceipt[] = [];
  for (const recordId of recordIds) {
    deletionReceipts.push(await verifiablyDeleteMemory(store, recordId, options));
  }
  const vaultErasure = await vault.eraseForRecords(recordIds, tenant);
  return {
    deletionReceipts,
    vaultErasure,
    allVerified: deletionReceipts.every((r) => r.verified)
  };
}
