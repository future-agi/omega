/**
 * DreamingEngine — orchestrates the 4-phase Omega Memory sleep consolidation cycle
 * over our real existing memory organs:
 *   - Phase 1: Slow-Wave Replay & Abstraction (reconcileMemory + optional event-log runConsolidationCycle)
 *   - Phase 2: REM Contradiction & Echo Reconciliation (reconcileMemory + demoteMemoryEchoCandidates +
 *              memory-supersession + bitemporal validTo/invalidatedAt envelopes)
 *   - Phase 3: Cross-Session Pattern & Lesson Synthesis (buildPreferenceProfile + cross-session synthesis)
 *   - Phase 4: Synaptic Pruning, Compaction & Reversible DreamReceipt (evictDecayedMemories + purgeExpired +
 *              optional compactLowValueMemories + snapshot-backed 1-click rollbackDreamCycle)
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createId, nowIso } from "../internal/id.js";
import { ownField } from "../internal/own-fields.js";
import type { MemoryEventLog } from "../event-log/index.js";
import { evictDecayedMemories } from "../memory-decay-eviction.js";
import { demoteMemoryEchoCandidates, memoryTurnRole } from "../memory-echo-demotion.js";
import { purgeExpired } from "../memory-expired-purge.js";
import {
  detectPlainLanguageContradictions,
  memoryTenancyDuplicateKey,
  normalizeMemoryDuplicateText
} from "../memory-plain-contradictions.js";
import { isQuarantinedMemoryRecord } from "../memory-quarantine.js";
import { memoryRecordExplicitlyHumanAuthored } from "../memory-record-authorship.js";
import {
  reconcileMemory,
  type ReconciliationSignal
} from "../memory-reconciliation.js";
import {
  MEMORY_SUPERSEDES_METADATA_KEY,
  memorySupersedesIds,
  supersededMemoryIds
} from "../memory-supersession.js";
import { compactLowValueMemories, type MemoryCompactionReport } from "../mgmt/compaction.js";
import { runConsolidationCycle } from "../mgmt/consolidation.js";
import { buildPreferenceProfile } from "../mgmt/preference-profile.js";
import { CONSOLIDATED_FROM_KEY, type ConsolidationCycleReport } from "../mgmt/types.js";
import type {
  MemorySnapshotBundle,
  MemorySnapshotExportOptions,
  MemorySnapshotRestoreOptions,
  MemoryStore,
  MemoryVersionSnapshot
} from "../stores/memory.js";
import { createMemoryRecord } from "../stores/memory.js";
import { supportsMemoryTombstones } from "../stores/memory-tombstones.js";
import {
  createBitemporalEnvelope,
  readBitemporalEnvelope,
  withBitemporalEnvelope
} from "../temporal/envelope.js";
import {
  MEMORY_RETENTION_CLASS_METADATA_KEY,
  type BitemporalEnvelope
} from "../temporal/types.js";
import type { JsonObject, JsonValue, MemoryRecord, MemoryScope, MemorySearchResult } from "../types.js";
import {
  DEFAULT_DREAM_COST_PER_1K_TOKENS_USD,
  DEFAULT_DREAM_LOCK_TTL_MS,
  DEFAULT_DREAM_MAX_COST_USD,
  DEFAULT_DREAM_MAX_TOKENS,
  DreamCycleLockedError,
  DreamingError,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  type DreamCycleOptions,
  type DreamDemotedEcho,
  type DreamDiffEntry,
  type DreamFlaggedConflict,
  type DreamMetrics,
  type DreamPhaseSummary,
  type DreamReceipt,
  type DreamReceiptStore,
  type DreamResolvedConflict,
  type DreamRollbackResult,
  type DreamSynthesizedLesson,
  type DreamUndoSnapshot
} from "./types.js";

// ---------------------------------------------------------------------------
// Capability probes on MemoryStore
// ---------------------------------------------------------------------------

interface SnapshotCapableStore extends MemoryStore {
  exportSnapshot(options?: MemorySnapshotExportOptions): Promise<MemorySnapshotBundle>;
  restoreSnapshot(given: MemorySnapshotBundle, options?: MemorySnapshotRestoreOptions): Promise<MemoryVersionSnapshot>;
}

interface UpdateCapableStore extends MemoryStore {
  update(
    id: string,
    patch: {
      readonly content?: string;
      readonly importance?: number;
      readonly tags?: readonly string[];
      readonly metadata?: JsonObject;
    },
    opts?: { readonly actor?: { readonly agentId?: string; readonly userId?: string } }
  ): Promise<MemoryRecord | undefined>;
}

interface TemporalEnvelopeCapableStore extends MemoryStore {
  applyTemporalEnvelope(
    id: string,
    envelope: BitemporalEnvelope,
    opts?: { readonly actor?: { readonly agentId?: string; readonly userId?: string } }
  ): Promise<MemoryRecord | undefined>;
}

function supportsSnapshots(store: MemoryStore): store is SnapshotCapableStore {
  const candidate = store as Partial<SnapshotCapableStore>;
  return typeof candidate.exportSnapshot === "function" && typeof candidate.restoreSnapshot === "function";
}

function supportsUpdate(store: MemoryStore): store is UpdateCapableStore {
  return typeof (store as Partial<UpdateCapableStore>).update === "function";
}

function supportsApplyTemporalEnvelope(store: MemoryStore): store is TemporalEnvelopeCapableStore {
  return typeof (store as Partial<TemporalEnvelopeCapableStore>).applyTemporalEnvelope === "function";
}

function resolveStoreFilePath(store: MemoryStore, explicit?: string): string | undefined {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return path.resolve(explicit);
  }
  const internalPath = (store as { readonly filePath?: unknown }).filePath;
  if (typeof internalPath === "string" && internalPath.trim().length > 0) {
    return path.resolve(internalPath);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Single-flight lock registry (in-process + optional filesystem lockfile)
// ---------------------------------------------------------------------------

const activeStoreLocks = new WeakMap<object, string>();
const activePathLocks = new Map<string, string>();

interface AcquiredLock {
  readonly storeKey: string;
  readonly lockFilePath?: string;
  release(): Promise<void>;
}

async function acquireSingleFlightLock(
  store: MemoryStore,
  dreamId: string,
  storeFilePath: string | undefined,
  stateDir: string | undefined,
  lockTtlMs: number,
  nowIsoValue: string
): Promise<AcquiredLock> {
  const normalizedPath = storeFilePath !== undefined ? path.resolve(storeFilePath) : undefined;
  const storeKey = normalizedPath ?? `memory-store:${store.constructor?.name ?? "store"}`;

  const existingObj = activeStoreLocks.get(store);
  if (existingObj !== undefined) {
    throw new DreamCycleLockedError(storeKey, existingObj);
  }
  if (normalizedPath !== undefined) {
    const existingPath = activePathLocks.get(normalizedPath);
    if (existingPath !== undefined) {
      throw new DreamCycleLockedError(storeKey, existingPath);
    }
  }

  let lockFilePath: string | undefined;
  if (normalizedPath !== undefined) {
    lockFilePath = `${normalizedPath}.dream.lock`;
  } else if (stateDir !== undefined) {
    lockFilePath = path.join(path.resolve(stateDir), "memory-dream.lock");
  }

  if (lockFilePath !== undefined) {
    await mkdir(path.dirname(lockFilePath), { recursive: true });
    const payload = JSON.stringify({
      protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
      dreamId,
      pid: process.pid,
      acquiredAt: nowIsoValue
    });
    const acquired = await tryCreateLockFile(lockFilePath, payload, lockTtlMs, Date.parse(nowIsoValue));
    if (!acquired.ok) {
      throw new DreamCycleLockedError(storeKey, acquired.holderDreamId);
    }
  }

  activeStoreLocks.set(store, dreamId);
  if (normalizedPath !== undefined) {
    activePathLocks.set(normalizedPath, dreamId);
  }

  let released = false;
  return {
    storeKey,
    ...(lockFilePath !== undefined ? { lockFilePath } : {}),
    async release(): Promise<void> {
      if (released) return;
      released = true;
      if (activeStoreLocks.get(store) === dreamId) {
        activeStoreLocks.delete(store);
      }
      if (normalizedPath !== undefined && activePathLocks.get(normalizedPath) === dreamId) {
        activePathLocks.delete(normalizedPath);
      }
      if (lockFilePath !== undefined) {
        try {
          await rm(lockFilePath, { force: true });
        } catch {
          // Best-effort cleanup if lockfile was already removed.
        }
      }
    }
  };
}

async function tryCreateLockFile(
  lockFilePath: string,
  payload: string,
  lockTtlMs: number,
  nowMs: number
): Promise<{ readonly ok: true } | { readonly ok: false; readonly holderDreamId?: string }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockFilePath, "wx", 0o600);
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      return { ok: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw error;
      // Inspect existing lockfile to check whether it is stale.
      let holderDreamId: string | undefined;
      let stale = false;
      try {
        const raw = await readFile(lockFilePath, "utf8");
        const parsed = JSON.parse(raw) as { readonly dreamId?: unknown; readonly acquiredAt?: unknown };
        if (typeof parsed.dreamId === "string") holderDreamId = parsed.dreamId;
        const acquiredMs = typeof parsed.acquiredAt === "string" ? Date.parse(parsed.acquiredAt) : Number.NaN;
        if (Number.isFinite(acquiredMs) && Number.isFinite(nowMs) && nowMs - acquiredMs > lockTtlMs) {
          stale = true;
        }
      } catch {
        // Fallback to mtime staleness check if lockfile is partially written/corrupt.
        try {
          const info = await stat(lockFilePath);
          if (Number.isFinite(nowMs) && nowMs - info.mtimeMs > lockTtlMs) {
            stale = true;
          }
        } catch {
          stale = true;
        }
      }
      if (stale && attempt === 0) {
        await rm(lockFilePath, { force: true });
        continue;
      }
      return { ok: false, ...(holderDreamId !== undefined ? { holderDreamId } : {}) };
    }
  }
  return { ok: false };
}

// ---------------------------------------------------------------------------
// Receipt stores (in-memory & durable JSON file)
// ---------------------------------------------------------------------------

const MAX_RETAINED_UNDO_CYCLES = 2;
const MAX_DREAM_UNDO_BYTES = 4 * 1024 * 1024;
const MEMORY_ERASURE_LISTENERS_SYMBOL = Symbol.for("omega.memory.erasureListeners");
const MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL = Symbol.for("omega.memory.fileErasureScrubbers");
const MEMORY_APPLY_DREAM_ROLLBACK_SYMBOL = Symbol.for("omega.memory.applyDreamRollback");
const SCRUB_RECEIPT_STORE_SYMBOL = Symbol.for("omega.dream.scrubErasedRecord");
/** Set on a FileDreamReceiptStore beside a sealed file store: answers the store's own data key (its `exportEncryptionKey`). */
const DREAM_STORE_KEY_SOURCE_SYMBOL = Symbol.for("omega.dream.storeKeySource");

/** Point `receipts` at `store`'s own data key, when the store has one to export (a sealed FileMemoryStore). */
function useStoreDataKey(receipts: object, store: unknown): void {
  const exportKey = store !== null && typeof store === "object" ? (store as { exportEncryptionKey?: unknown }).exportEncryptionKey : undefined;
  if (typeof exportKey !== "function") return;
  const source = async (): Promise<string | undefined> => {
    try {
      const key: unknown = await (exportKey as () => Promise<unknown>).call(store);
      return typeof key === "string" ? key : undefined;
    } catch {
      return undefined; // a clear-text store has no key yet
    }
  };
  try {
    Object.defineProperty(receipts, DREAM_STORE_KEY_SOURCE_SYMBOL, { value: source, enumerable: false, configurable: true });
  } catch {
    // a frozen receipt store keeps its own key rule
  }
}

function canonicalRecordSha256(record: MemoryRecord): string {
  const stableStringify = (value: unknown): string => {
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((v) => (v === undefined ? "null" : stableStringify(v))).join(",") + "]";
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        const desc = Object.getOwnPropertyDescriptor(obj, k);
        if (desc === undefined || !Object.hasOwn(desc, "value") || desc.value === undefined) continue;
        parts.push(JSON.stringify(k) + ":" + stableStringify(desc.value));
      }
      return "{" + parts.join(",") + "}";
    }
    return "null";
  };
  return createHash("sha256").update(stableStringify(record)).digest("hex");
}

function scrubReceiptHeaderForErasedId(receipt: DreamReceipt, erasedId: string): DreamReceipt {
  const scrubbedAbstractions = receipt.abstractions.map((a) =>
    a.summaryRecordId === erasedId || a.consolidatedFrom.includes(erasedId)
      ? { ...a, content: "[redacted]" }
      : a
  );
  const scrubbedLessons = receipt.lessons.map((l) =>
    l.recordId === erasedId || l.sourceIds.includes(erasedId)
      ? { ...l, content: "[redacted]" }
      : l
  );
  const scrubbedDiff = receipt.diff.map((d) =>
    d.recordId === erasedId || d.consolidatedFrom?.includes(erasedId)
      ? { ...d, summary: "[redacted]" }
      : d
  );
  return {
    ...receipt,
    abstractions: scrubbedAbstractions,
    lessons: scrubbedLessons,
    diff: scrubbedDiff
  };
}

function scrubUndoSnapshotForErasedId(undo: DreamUndoSnapshot, erasedId: string): DreamUndoSnapshot {
  const priorRecords = undo.priorRecords.filter((r) => r.id !== erasedId);
  const updatedRecordIds = undo.updatedRecordIds.filter((id) => id !== erasedId);
  const tombstonedRecordIds = undo.tombstonedRecordIds.filter((id) => id !== erasedId);
  const purgedRecordIds = undo.purgedRecordIds.filter((id) => id !== erasedId);
  const addedRecordIds = undo.addedRecordIds.filter((id) => id !== erasedId);
  let updatedRecordAfterSha256 = undo.updatedRecordAfterSha256;
  if (updatedRecordAfterSha256 !== undefined && Object.hasOwn(updatedRecordAfterSha256, erasedId)) {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(updatedRecordAfterSha256)) {
      if (k !== erasedId) next[k] = v;
    }
    updatedRecordAfterSha256 = next;
  }
  const { priorFileBytesBase64: _b, priorBundle: _p, ...rest } = undo;
  return {
    ...rest,
    priorRecords,
    addedRecordIds,
    updatedRecordIds,
    tombstonedRecordIds,
    purgedRecordIds,
    ...(updatedRecordAfterSha256 !== undefined ? { updatedRecordAfterSha256 } : {})
  };
}

/**
 * Resolve a durable scope for cross-session abstractions and lessons.
 * Never writes scope="session" without a sessionId, and never merges records across conflicting owners.
 */
function resolveCrossSessionDerivedScope(members: readonly MemoryRecord[]): {
  readonly scope: MemoryScope;
  readonly ownerId?: string;
  readonly orgId?: string;
  readonly workspaceId?: string;
  readonly agentId?: string;
} | undefined {
  if (members.length === 0) return undefined;
  const lead = members[0]!;
  const sharedField = (field: "ownerId" | "orgId" | "workspaceId" | "agentId"): string | undefined => {
    const vals = new Set<string>();
    for (const m of members) {
      const v = ownField(m, field);
      if (typeof v === "string" && v.length > 0) vals.add(v);
    }
    if (vals.size !== 1) return undefined;
    // All members must agree (no mixing defined and undefined for ownerId).
    const sole = [...vals][0]!;
    if (field === "ownerId" && members.some((m) => ownField(m, "ownerId") !== sole)) return undefined;
    return sole;
  };
  const ownerValues = new Set<string>();
  for (const m of members) {
    const v = ownField(m, "ownerId");
    if (typeof v === "string" && v.length > 0) ownerValues.add(v);
  }
  if (ownerValues.size > 1) return undefined; // never leak across distinct owners

  const ownerId = sharedField("ownerId");
  const orgId = sharedField("orgId");
  const workspaceId = sharedField("workspaceId");
  const agentId = sharedField("agentId");

  if (lead.scope !== "session") {
    return {
      scope: lead.scope,
      ...(ownField(lead, "ownerId") !== undefined ? { ownerId: ownField(lead, "ownerId")! } : {}),
      ...(ownField(lead, "orgId") !== undefined ? { orgId: ownField(lead, "orgId")! } : {}),
      ...(ownField(lead, "workspaceId") !== undefined ? { workspaceId: ownField(lead, "workspaceId")! } : {}),
      ...(ownField(lead, "agentId") !== undefined ? { agentId: ownField(lead, "agentId")! } : {})
    };
  }
  // Session-scoped sources: lift to narrowest shared durable scope; never emit session without sessionId.
  if (ownerId !== undefined) {
    return {
      scope: "user",
      ownerId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(agentId !== undefined ? { agentId } : {})
    };
  }
  if (ownerValues.size === 0 && workspaceId !== undefined) {
    return {
      scope: "workspace",
      workspaceId,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(agentId !== undefined ? { agentId } : {})
    };
  }
  if (ownerValues.size === 0 && agentId !== undefined) {
    return {
      scope: "agent",
      agentId,
      ...(orgId !== undefined ? { orgId } : {})
    };
  }
  return undefined;
}

/** In-memory receipt store (default when no file path is provided). */
export class InMemoryDreamReceiptStore implements DreamReceiptStore {
  private readonly receipts = new Map<string, DreamReceipt>();
  private readonly order: string[] = [];

  async save(receipt: DreamReceipt): Promise<void> {
    if (!this.receipts.has(receipt.dreamId)) {
      this.order.push(receipt.dreamId);
    }
    this.receipts.set(receipt.dreamId, structuredClone(receipt));
    // Enforce bounded undo retention (keep undo payloads for at most MAX_RETAINED_UNDO_CYCLES).
    let retainedWithUndo = 0;
    for (let i = this.order.length - 1; i >= 0; i -= 1) {
      const id = this.order[i]!;
      const item = this.receipts.get(id);
      if (item === undefined || item.undo === undefined) continue;
      retainedWithUndo += 1;
      if (retainedWithUndo > MAX_RETAINED_UNDO_CYCLES) {
        this.receipts.set(id, { ...stripUndo(item), reversible: false });
      }
    }
  }

  async get(dreamId: string): Promise<DreamReceipt | undefined> {
    const found = this.receipts.get(dreamId);
    return found === undefined ? undefined : structuredClone(found);
  }

  async list(limit = 50): Promise<readonly DreamReceipt[]> {
    const ids = [...this.order].reverse().slice(0, Math.max(0, limit));
    const result: DreamReceipt[] = [];
    for (const id of ids) {
      const item = this.receipts.get(id);
      if (item !== undefined) result.push(structuredClone(item));
    }
    return result;
  }

  async [SCRUB_RECEIPT_STORE_SYMBOL](erasedId: string): Promise<void> {
    for (const [id, item] of this.receipts.entries()) {
      const scrubbedHeader = scrubReceiptHeaderForErasedId(item, erasedId);
      const next = scrubbedHeader.undo !== undefined
        ? { ...scrubbedHeader, undo: scrubUndoSnapshotForErasedId(scrubbedHeader.undo, erasedId) }
        : scrubbedHeader;
      this.receipts.set(id, next);
    }
  }
}

const MEMORY_FILE_ENCRYPTION_KEY_SYMBOL = Symbol.for("omega.memory.fileEncryptionKey");
const dreamReceiptKeyResolverByStore = new WeakMap<FileDreamReceiptStore, () => Promise<Buffer | undefined>>();
const dreamReceiptKeyResolverByPath = new Map<string, () => Promise<Buffer | undefined>>();

interface FileDreamReceiptStoreKeyOptions {
  /** Explicit 32-byte data key (raw bytes, base64, or 64-char hex). Takes precedence over `keyFile` and `OMEGA_MEMORY_FILE_KEY`. */
  readonly key?: string | Uint8Array;
  /** Explicit off-box key file path (base64 or hex). Takes precedence over `OMEGA_MEMORY_FILE_KEY`. */
  readonly keyFile?: string;
}

function decodeDreamKeyMaterial(value: string | Uint8Array): Buffer | undefined {
  let buf: Buffer | undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      buf = Buffer.from(trimmed, "hex");
    } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
      buf = Buffer.from(trimmed, "base64");
    }
  } else {
    buf = Buffer.from(value);
  }
  return buf !== undefined && buf.length === 32 ? buf : undefined;
}

async function readExistingDreamKeyFile(keyPath: string): Promise<Buffer | undefined> {
  try {
    const raw = (await readFile(keyPath, "utf8")).trim();
    return decodeDreamKeyMaterial(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function loadOrCreateDreamUndoKey(
  fallbackKeyPath: string,
  options?: FileDreamReceiptStoreKeyOptions,
  storeKeyPath?: string
): Promise<Buffer> {
  if (options?.key !== undefined) {
    const decoded = decodeDreamKeyMaterial(options.key);
    if (decoded === undefined) {
      throw new Error("Dream receipt encryption key must be 32 bytes (raw bytes, base64, or hex).");
    }
    return decoded;
  }
  if (options?.keyFile !== undefined) {
    const existing = await readExistingDreamKeyFile(options.keyFile);
    if (existing !== undefined) return existing;
    await mkdir(path.dirname(options.keyFile), { recursive: true });
    const key = randomBytes(32);
    const tmp = `${options.keyFile}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, key.toString("base64"), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, options.keyFile);
    return key;
  }
  const envRaw = process.env["OMEGA_MEMORY_FILE_KEY"];
  if (typeof envRaw === "string" && envRaw.trim().length > 0) {
    const decoded = decodeDreamKeyMaterial(envRaw);
    if (decoded === undefined) {
      throw new Error("OMEGA_MEMORY_FILE_KEY must be 32 bytes (base64 or hex).");
    }
    return decoded;
  }
  if (storeKeyPath !== undefined) {
    const storeKey = await readExistingDreamKeyFile(storeKeyPath);
    if (storeKey !== undefined) return storeKey;
  }
  const existingFallback = await readExistingDreamKeyFile(fallbackKeyPath);
  if (existingFallback !== undefined) return existingFallback;
  await mkdir(path.dirname(fallbackKeyPath), { recursive: true });
  const key = randomBytes(32);
  const tmp = `${fallbackKeyPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, key.toString("base64"), { encoding: "utf8", mode: 0o600 });
  await rename(tmp, fallbackKeyPath);
  return key;
}

function sealDreamUndoJson(json: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const ct = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64")
  });
}

function unsealDreamUndoJson(sealed: string, key: Buffer): DreamUndoSnapshot | undefined {
  try {
    const parsed = JSON.parse(sealed) as { v?: number; iv?: string; tag?: string; ct?: string };
    if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.tag !== "string" || typeof parsed.ct !== "string") {
      return undefined;
    }
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.iv, "base64"), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(parsed.ct, "base64")), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as DreamUndoSnapshot;
  } catch {
    return undefined;
  }
}

function safeUndoFileName(dreamId: string): string {
  return `${dreamId.replace(/[^a-zA-Z0-9._-]/g, "_")}.undo.enc`;
}

/**
 * Atomic JSON file-backed receipt store.
 * Persists compact header-only receipts in `filePath` so `history()` is O(headers),
 * and stores encrypted per-dream delta undo payloads in `<filePath>.undo/` with bounded retention.
 */
export class FileDreamReceiptStore implements DreamReceiptStore {
  readonly filePath: string;
  private readonly undoDir: string;
  private readonly undoKeyPath: string;
  private readonly storeKeyPath?: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.undoDir = `${this.filePath}.undo`;
    this.undoKeyPath = `${this.filePath}.undo.key`;
    if (this.filePath.endsWith(".dreams.json")) {
      this.storeKeyPath = `${this.filePath.slice(0, -".dreams.json".length)}.key`;
    }
  }

  /** The key new receipts and undo files are sealed with: the store's own data key when it has one, else the key rule below. */
  private async resolveKey(): Promise<Buffer> {
    const storeKeyResolver =
      dreamReceiptKeyResolverByStore.get(this) ?? dreamReceiptKeyResolverByPath.get(this.filePath);
    if (storeKeyResolver !== undefined) {
      const storeKey = await storeKeyResolver();
      if (storeKey !== undefined && storeKey.length === 32) {
        return storeKey;
      }
    }
    // A store handed over by the process-wide erasure scrubber (a store opened in another process than the engine).
    const source = (this as unknown as Record<symbol, (() => Promise<string | undefined>) | undefined>)[DREAM_STORE_KEY_SOURCE_SYMBOL];
    if (typeof source === "function") {
      const raw = await source();
      const decoded = raw === undefined ? undefined : decodeDreamKeyMaterial(raw);
      if (decoded !== undefined) return decoded;
    }
    return loadOrCreateDreamUndoKey(this.undoKeyPath, undefined, this.storeKeyPath);
  }

  /** Every key a file here may be sealed with: the current one first, then a key file an earlier release or a clear-text store used. */
  private async readKeys(): Promise<Buffer[]> {
    const keys = [await this.resolveKey()];
    for (const keyPath of [this.storeKeyPath, this.undoKeyPath]) {
      if (keyPath === undefined) continue;
      const older = await readExistingDreamKeyFile(keyPath).catch(() => undefined);
      if (older !== undefined && !keys.some((key) => key.equals(older))) keys.push(older);
    }
    return keys;
  }

  private undoFilePath(dreamId: string): string {
    return path.join(this.undoDir, safeUndoFileName(dreamId));
  }

  private async readHeaders(): Promise<DreamReceipt[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { readonly receipts?: unknown; readonly v?: number; readonly alg?: string; readonly iv?: string; readonly tag?: string; readonly ct?: string };
      if (parsed.v === 1 && parsed.alg === "aes-256-gcm" && typeof parsed.iv === "string" && typeof parsed.tag === "string" && typeof parsed.ct === "string") {
        let lastError: unknown;
        for (const key of await this.readKeys()) {
          try {
            const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.iv, "base64"), { authTagLength: 16 });
            decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
            const plain = Buffer.concat([decipher.update(Buffer.from(parsed.ct, "base64")), decipher.final()]).toString("utf8");
            const inner = JSON.parse(plain) as { readonly receipts?: unknown };
            return Array.isArray(inner.receipts) ? (inner.receipts as DreamReceipt[]) : [];
          } catch (error) {
            lastError = error; // sealed under an earlier key: try the next one; the next write reseals with the current key
          }
        }
        throw lastError;
      }
      if (!Array.isArray(parsed.receipts)) return [];
      return parsed.receipts as DreamReceipt[];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeHeaders(receipts: readonly DreamReceipt[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const key = await this.resolveKey();
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const plain = JSON.stringify({ protocol: OMEGA_MEMORY_DREAMING_PROTOCOL, receipts });
    const body = sealDreamUndoJson(plain, key);
    await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }

  private async writeUndoPayload(dreamId: string, undo: DreamUndoSnapshot): Promise<boolean> {
    const plain = JSON.stringify(undo);
    if (Buffer.byteLength(plain, "utf8") > MAX_DREAM_UNDO_BYTES) {
      return false;
    }
    const key = await this.resolveKey();
    await mkdir(this.undoDir, { recursive: true });
    const target = this.undoFilePath(dreamId);
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, sealDreamUndoJson(plain, key), { encoding: "utf8", mode: 0o600 });
    await rename(tmp, target);
    return true;
  }

  private async readUndoPayload(dreamId: string): Promise<DreamUndoSnapshot | undefined> {
    try {
      const sealed = await readFile(this.undoFilePath(dreamId), "utf8");
      for (const key of await this.readKeys()) {
        const undo = unsealDreamUndoJson(sealed, key);
        if (undo !== undefined) return undo;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async deleteUndoPayload(dreamId: string): Promise<void> {
    await rm(this.undoFilePath(dreamId), { force: true }).catch(() => {});
  }

  async save(receipt: DreamReceipt): Promise<void> {
    const all = await this.readHeaders();
    // Never write plaintext record content or undo snapshots into the header index file.
    let header: DreamReceipt = stripUndo(receipt);
    if (receipt.undo !== undefined && receipt.reversible) {
      const savedUndo = await this.writeUndoPayload(receipt.dreamId, receipt.undo);
      if (!savedUndo) {
        header = { ...header, reversible: false };
      }
    } else if (receipt.status === "rolled_back" || !receipt.reversible) {
      await this.deleteUndoPayload(receipt.dreamId);
    }

    const index = all.findIndex((item) => item.dreamId === receipt.dreamId);
    if (index >= 0) {
      all[index] = header;
    } else {
      all.push(header);
    }

    // Prune undo payloads beyond MAX_RETAINED_UNDO_CYCLES and migrate/strip any legacy v1.0.x inline undo in headers.
    let retainedUndoCount = 0;
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const item = all[i]!;
      if (item.reversible && item.status === "applied") {
        retainedUndoCount += 1;
        if (retainedUndoCount > MAX_RETAINED_UNDO_CYCLES) {
          await this.deleteUndoPayload(item.dreamId);
          all[i] = { ...stripUndo(item), reversible: false };
        } else if (item.undo !== undefined) {
          const savedLegacy = await this.writeUndoPayload(item.dreamId, item.undo);
          all[i] = savedLegacy ? stripUndo(item) : { ...stripUndo(item), reversible: false };
        }
      } else if (item.undo !== undefined) {
        await this.deleteUndoPayload(item.dreamId);
        all[i] = stripUndo(item);
      }
    }
    await this.writeHeaders(all);
  }

  async get(dreamId: string): Promise<DreamReceipt | undefined> {
    const all = await this.readHeaders();
    const found = all.find((item) => item.dreamId === dreamId);
    if (found === undefined) return undefined;
    if (found.undo !== undefined) return found;
    if (found.reversible) {
      const undo = await this.readUndoPayload(dreamId);
      if (undo !== undefined) return { ...found, undo };
    }
    return found;
  }

  async list(limit = 50): Promise<readonly DreamReceipt[]> {
    const all = await this.readHeaders();
    return [...all].reverse().slice(0, Math.max(0, limit));
  }

  async [SCRUB_RECEIPT_STORE_SYMBOL](erasedId: string): Promise<void> {
    const all = await this.readHeaders();
    if (all.length === 0) return;
    let headersChanged = false;
    const updatedHeaders: DreamReceipt[] = [];
    for (const item of all) {
      const scrubbedHeader = scrubReceiptHeaderForErasedId(item, erasedId);
      if (scrubbedHeader !== item) headersChanged = true;
      if (scrubbedHeader.undo !== undefined) {
        // Legacy v1.0.x receipt with inline undo (priorFileBytesBase64/priorBundle/priorRecords):
        // scrub erased content and strip inline undo out of the header index.
        headersChanged = true;
        const scrubbedUndo = scrubUndoSnapshotForErasedId(scrubbedHeader.undo, erasedId);
        const hadWholeStoreBytes = scrubbedHeader.undo.priorFileBytesBase64 !== undefined || scrubbedHeader.undo.priorBundle !== undefined;
        if (!hadWholeStoreBytes && scrubbedHeader.reversible && scrubbedHeader.status === "applied") {
          const saved = await this.writeUndoPayload(scrubbedHeader.dreamId, scrubbedUndo);
          updatedHeaders.push(saved ? stripUndo(scrubbedHeader) : { ...stripUndo(scrubbedHeader), reversible: false });
        } else {
          await this.deleteUndoPayload(scrubbedHeader.dreamId);
          updatedHeaders.push({ ...stripUndo(scrubbedHeader), reversible: false });
        }
      } else {
        updatedHeaders.push(scrubbedHeader);
      }
    }
    if (headersChanged) {
      await this.writeHeaders(updatedHeaders);
    }
    // Scrub all retained encrypted undo files in undoDir.
    let files: string[] = [];
    try {
      files = await readdir(this.undoDir);
    } catch {
      return;
    }
    if (files.length === 0) return;
    const key = await this.resolveKey();
    const keys = await this.readKeys();
    for (const file of files) {
      if (!file.endsWith(".undo.enc")) continue;
      const fullPath = path.join(this.undoDir, file);
      try {
        const sealed = await readFile(fullPath, "utf8");
        let undo: DreamUndoSnapshot | undefined;
        for (const candidate of keys) {
          undo = unsealDreamUndoJson(sealed, candidate);
          if (undo !== undefined) break;
        }
        if (undo === undefined) continue;
        const scrubbed = scrubUndoSnapshotForErasedId(undo, erasedId);
        const tmp = `${fullPath}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, sealDreamUndoJson(JSON.stringify(scrubbed), key), { encoding: "utf8", mode: 0o600 });
        await rename(tmp, fullPath);
      } catch {
        // Ignore individual unreadable undo files during erasure sweep.
      }
    }
  }
}

// Register a process-wide file-store erasure scrubber so even a fresh FileMemoryStore calling delete(..., { redactContent: true })
// scrubs sibling <store>.dreams.json and <store>.dreams.json.undo/ files automatically.
{
  const globalHost = globalThis as unknown as Record<symbol, Set<(storePath: string, erasedId: string, memoryStore?: unknown) => void | Promise<void>> | undefined>;
  let scrubbers = globalHost[MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL];
  if (scrubbers === undefined) {
    scrubbers = new Set();
    globalHost[MEMORY_FILE_ERASURE_SCRUBBERS_SYMBOL] = scrubbers;
  }
  scrubbers.add(async (storePath: string, erasedId: string, memoryStore?: unknown) => {
    const receiptPath = `${path.resolve(storePath)}.dreams.json`;
    try {
      await stat(receiptPath);
    } catch {
      return;
    }
    const store = new FileDreamReceiptStore(receiptPath);
    useStoreDataKey(store, memoryStore);
    await store[SCRUB_RECEIPT_STORE_SYMBOL](erasedId);
  });
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function recordTokenEstimate(record: MemoryRecord): number {
  return estimateTokens(record.content) + Math.ceil(record.tags.join(" ").length / 4);
}

function canonicalSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSortValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const val = (value as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = canonicalSortValue(val);
    }
    return out;
  }
  return value;
}

/** Deterministic SHA-256 fingerprint of a store's records (order-independent by id). */
export function computeRecordsStateSha256(records: readonly MemoryRecord[]): string {
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = JSON.stringify(canonicalSortValue(sorted));
  return createHash("sha256").update(payload).digest("hex");
}

function sha256Buffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function tenancyPartitionKey(record: MemoryRecord): string {
  const parts = [
    record.scope,
    record.orgId ?? "-",
    record.workspaceId ?? "-",
    record.ownerId ?? "-",
    record.agentId ?? "-"
  ];
  return parts.map((p) => `${p.length}:${p}`).join("|");
}

function sessionOfRecord(record: MemoryRecord): string | undefined {
  if (typeof record.sessionId === "string" && record.sessionId.trim().length > 0) {
    return record.sessionId.trim();
  }
  const metaSession = ownField(record.metadata ?? {}, "sessionId");
  if (typeof metaSession === "string" && metaSession.trim().length > 0) {
    return metaSession.trim();
  }
  const source = ownField(record.metadata ?? {}, "source");
  if (source !== null && typeof source === "object" && !Array.isArray(source)) {
    const srcSession = ownField(source as JsonObject, "sessionId");
    if (typeof srcSession === "string" && srcSession.trim().length > 0) {
      return srcSession.trim();
    }
  }
  return undefined;
}

function readConsolidatedSources(records: readonly MemoryRecord[]): Set<string> {
  const cited = new Set<string>();
  for (const record of records) {
    const raw = record.metadata?.[CONSOLIDATED_FROM_KEY];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.length > 0) {
          cited.add(item);
        }
      }
    }
    const recMeta = record.metadata?.["_reconciliation"];
    if (recMeta !== null && typeof recMeta === "object" && !Array.isArray(recMeta)) {
      const srcIds = (recMeta as Record<string, unknown>)["sourceIds"];
      if (Array.isArray(srcIds)) {
        for (const item of srcIds) {
          if (typeof item === "string" && item.length > 0) {
            cited.add(item);
          }
        }
      }
    }
  }
  return cited;
}

function isPinned(record: MemoryRecord): boolean {
  return ownField(record.metadata ?? {}, "pinned") === true || record.tags.includes("pinned");
}

function extractFactKey(record: MemoryRecord): { readonly key: string; readonly value: string } | undefined {
  const meta = record.metadata;
  if (meta === undefined) return undefined;
  const fact = ownField(meta, "fact");
  if (fact !== null && typeof fact === "object" && !Array.isArray(fact)) {
    const subject = ownField(fact as JsonObject, "subject");
    const relation = ownField(fact as JsonObject, "relation");
    const obj = ownField(fact as JsonObject, "object");
    if (typeof subject === "string" && typeof relation === "string" && typeof obj === "string") {
      return {
        key: `${subject.trim().toLowerCase()}::${relation.trim().toLowerCase()}`,
        value: obj.trim().toLowerCase()
      };
    }
  }
  const subjectKey = ownField(meta, "subjectKey");
  if (typeof subjectKey === "string" && subjectKey.trim().length > 0) {
    return {
      key: `subject::${subjectKey.trim().toLowerCase()}`,
      value: record.content.trim().toLowerCase()
    };
  }
  return undefined;
}

const OPPOSING_CLAIM_PATTERNS: readonly RegExp[] = [
  /^([a-z0-9 _-]{2,40}?)\s+(?:prefers|uses|lives in|works at|is set to|defaults to|runs on)\s+(.+)$/i,
  /^([a-z0-9 _-]{2,40}?)\s+(?:is|are)\s+(not\s+)?(.+)$/i
];

function extractHeuristicClaim(record: MemoryRecord): { readonly key: string; readonly value: string } | undefined {
  const normalized = record.content.trim().replace(/[.!?]+$/, "");
  for (const pattern of OPPOSING_CLAIM_PATTERNS) {
    const match = pattern.exec(normalized);
    if (!match) continue;
    const subject = match[1]?.trim().toLowerCase();
    if (!subject || subject.length < 2) continue;
    // Distinguish verb to avoid matching unrelated predicates on same subject
    const verbMatch = normalized.slice(match[1]!.length).trim().match(/^(prefers|uses|lives in|works at|is set to|defaults to|runs on|is|are)\b/i);
    const verb = verbMatch?.[1]?.toLowerCase() ?? "claim";
    const value = normalized.slice(match[1]!.length).trim().toLowerCase();
    return { key: `${subject}::${verb}`, value };
  }
  return undefined;
}

function nextIsoAfter(isoA: string, isoB: string): string {
  const aMs = Date.parse(isoA);
  const bMs = Date.parse(isoB);
  const targetMs = Math.max(Number.isFinite(aMs) ? aMs + 1 : 1, Number.isFinite(bMs) ? bMs : 1);
  return new Date(targetMs).toISOString();
}

function buildValidBitemporalSupersession(
  loser: MemoryRecord,
  winner: MemoryRecord,
  now: string
): BitemporalEnvelope {
  let existing: BitemporalEnvelope | undefined;
  try {
    existing = readBitemporalEnvelope(loser.metadata);
  } catch {
    existing = undefined;
  }
  const validFrom = existing?.validFrom ?? loser.createdAt;
  const recordedAt = existing?.recordedAt ?? loser.createdAt;
  const candidateEnd = winner.createdAt > now ? winner.createdAt : now;
  const validTo = nextIsoAfter(validFrom, candidateEnd);
  const invalidatedAt = Date.parse(now) >= Date.parse(recordedAt) ? now : recordedAt;

  return createBitemporalEnvelope({
    validFrom,
    validTo,
    recordedAt,
    invalidatedAt,
    supersededBy: winner.id,
    ...(existing?.supersedes !== undefined ? { supersedes: existing.supersedes } : {}),
    coverage: existing?.coverage === "asserted" ? "asserted" : "observed"
  });
}

function buildContestedEnvelope(record: MemoryRecord, decisionId: string): BitemporalEnvelope {
  let existing: BitemporalEnvelope | undefined;
  try {
    existing = readBitemporalEnvelope(record.metadata);
  } catch {
    existing = undefined;
  }
  return createBitemporalEnvelope({
    validFrom: existing?.validFrom ?? record.createdAt,
    ...(existing?.validTo !== undefined ? { validTo: existing.validTo } : {}),
    recordedAt: existing?.recordedAt ?? record.createdAt,
    ...(existing?.invalidatedAt !== undefined ? { invalidatedAt: existing.invalidatedAt } : {}),
    ...(existing?.supersededBy !== undefined ? { supersededBy: existing.supersededBy } : {}),
    ...(existing?.supersedes !== undefined ? { supersedes: existing.supersedes } : {}),
    openDecisionId: decisionId,
    coverage: existing?.coverage === "asserted" ? "asserted" : "observed"
  });
}

function normalizeTopicKey(record: MemoryRecord): string | undefined {
  const nonSystemTags = record.tags
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && !t.startsWith("dream-") && t !== "consolidated" && t !== "pinned");
  if (nonSystemTags.length > 0) {
    return nonSystemTags.sort()[0];
  }
  const fact = extractFactKey(record);
  if (fact !== undefined) return fact.key;
  return undefined;
}

function stripUndo(receipt: DreamReceipt): Omit<DreamReceipt, "undo"> {
  const { undo: _undo, ...rest } = receipt;
  return rest;
}

// ---------------------------------------------------------------------------
// Budget tracker
// ---------------------------------------------------------------------------

class DreamBudgetTracker {
  /** Actual model tokens consumed (0 unless a real model synthesizer executed). */
  tokensUsed = 0;
  /** Actual model USD spend (0 unless a real model synthesizer executed). */
  costUsd = 0;
  /** Heuristic token volume processed (used strictly to bound work against `maxTokens`/`maxCostUsd`). */
  estimatedTokens = 0;
  /** Heuristic estimated cost corresponding to `estimatedTokens` (never billed when no model ran). */
  estimatedCostUsd = 0;
  exhausted = false;
  stoppedAtPhase: 1 | 2 | 3 | 4 | undefined;

  constructor(
    readonly maxTokens: number,
    readonly maxCostUsd: number,
    readonly costPer1kTokensUsd: number
  ) {}

  canAfford(additionalTokens: number, explicitCostUsd?: number): boolean {
    const projectedTokens = this.estimatedTokens + additionalTokens;
    const projectedCost =
      this.estimatedCostUsd + (explicitCostUsd ?? (additionalTokens / 1000) * this.costPer1kTokensUsd);
    return projectedTokens <= this.maxTokens && projectedCost <= this.maxCostUsd + 1e-12;
  }

  consume(
    phase: 1 | 2 | 3 | 4,
    estimatedTokens: number,
    modelUsage?: { readonly tokensUsed: number; readonly costUsd?: number }
  ): boolean {
    const budgetTokens = modelUsage !== undefined ? modelUsage.tokensUsed : estimatedTokens;
    const budgetCost =
      modelUsage?.costUsd ?? (budgetTokens / 1000) * this.costPer1kTokensUsd;
    if (this.estimatedTokens + budgetTokens > this.maxTokens || this.estimatedCostUsd + budgetCost > this.maxCostUsd + 1e-12) {
      this.exhausted = true;
      if (this.stoppedAtPhase === undefined) {
        this.stoppedAtPhase = phase;
      }
      return false;
    }
    this.estimatedTokens += budgetTokens;
    this.estimatedCostUsd = Number((this.estimatedCostUsd + budgetCost).toFixed(6));
    if (modelUsage !== undefined) {
      this.tokensUsed += modelUsage.tokensUsed;
      const actualCost = modelUsage.costUsd ?? (modelUsage.tokensUsed / 1000) * this.costPer1kTokensUsd;
      this.costUsd = Number((this.costUsd + actualCost).toFixed(6));
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// DreamingEngine
// ---------------------------------------------------------------------------

export interface DreamingEngineOptions {
  readonly store: MemoryStore;
  readonly receiptStore?: DreamReceiptStore;
  readonly storeFilePath?: string;
  readonly stateDir?: string;
}

/**
 * Governed, reversible 4-phase sleep consolidation engine over a {@link MemoryStore}.
 */
export class DreamingEngine {
  readonly store: MemoryStore;
  readonly receiptStore: DreamReceiptStore;
  readonly storeFilePath?: string;
  readonly stateDir?: string;

  constructor(options: DreamingEngineOptions) {
    this.store = options.store;
    const resolvedFile = resolveStoreFilePath(options.store, options.storeFilePath);
    if (resolvedFile !== undefined) {
      this.storeFilePath = resolvedFile;
    }
    if (options.stateDir !== undefined) {
      this.stateDir = path.resolve(options.stateDir);
    }
    if (options.receiptStore !== undefined) {
      this.receiptStore = options.receiptStore;
    } else if (this.storeFilePath !== undefined) {
      this.receiptStore = new FileDreamReceiptStore(`${this.storeFilePath}.dreams.json`);
    } else if (this.stateDir !== undefined) {
      this.receiptStore = new FileDreamReceiptStore(path.join(this.stateDir, "memory-dreams.json"));
    } else {
      this.receiptStore = new InMemoryDreamReceiptStore();
    }
    const storeKeyFn = (this.store as unknown as Record<symbol, ((create?: boolean) => Promise<Buffer | undefined>) | undefined>)[MEMORY_FILE_ENCRYPTION_KEY_SYMBOL];
    if (typeof storeKeyFn === "function" && this.receiptStore instanceof FileDreamReceiptStore) {
      const resolver = () => storeKeyFn.call(this.store, true);
      dreamReceiptKeyResolverByStore.set(this.receiptStore, resolver);
      dreamReceiptKeyResolverByPath.set(this.receiptStore.filePath, resolver);
    }
    const scrubFn = (this.receiptStore as unknown as Record<symbol, ((id: string) => Promise<void>) | undefined>)[SCRUB_RECEIPT_STORE_SYMBOL];
    if (typeof scrubFn === "function") {
      const host = this.store as unknown as Record<symbol, Set<(id: string) => void | Promise<void>> | undefined>;
      let listeners = host[MEMORY_ERASURE_LISTENERS_SYMBOL];
      if (listeners === undefined) {
        listeners = new Set();
        try {
          Object.defineProperty(this.store, MEMORY_ERASURE_LISTENERS_SYMBOL, { value: listeners, enumerable: false, configurable: true });
        } catch {
          listeners = undefined;
        }
      }
      listeners?.add((erasedId: string) => scrubFn.call(this.receiptStore, erasedId));
    }
  }

  /** Return the active dream id if a cycle is currently running on this store. */
  activeDreamId(): string | undefined {
    const byObj = activeStoreLocks.get(this.store);
    if (byObj !== undefined) return byObj;
    if (this.storeFilePath !== undefined) {
      return activePathLocks.get(this.storeFilePath);
    }
    return undefined;
  }

  /** List persisted dream receipts (newest first), optionally stripping heavy undo payloads. */
  async history(options: { readonly limit?: number; readonly includeUndo?: boolean } = {}): Promise<readonly DreamReceipt[]> {
    const items = await this.receiptStore.list(options.limit ?? 50);
    if (options.includeUndo === true) return items;
    return items.map((receipt) => stripUndo(receipt));
  }

  /** Retrieve one dream receipt by id. */
  async getReceipt(dreamId: string): Promise<DreamReceipt | undefined> {
    return this.receiptStore.get(dreamId);
  }

  /**
   * Execute a deterministic, budget-bounded 4-phase sleep consolidation cycle.
   */
  async runDreamCycle(options: DreamCycleOptions = {}): Promise<DreamReceipt> {
    const dryRun = ownField(options, "dryRun") === true;
    const maxCostUsd = ownField(options, "maxCostUsd") ?? DEFAULT_DREAM_MAX_COST_USD;
    const maxTokens = ownField(options, "maxTokens") ?? DEFAULT_DREAM_MAX_TOKENS;
    const costPer1kTokensUsd = ownField(options, "costPer1kTokensUsd") ?? DEFAULT_DREAM_COST_PER_1K_TOKENS_USD;
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "maxCostUsd must be a non-negative finite number.");
    }
    if (!Number.isFinite(maxTokens) || maxTokens < 0) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "maxTokens must be a non-negative finite number.");
    }

    const clock = ownField(options, "now") ?? nowIso;
    const startedAt = clock();
    const startedMs = Date.parse(startedAt);
    if (Number.isNaN(startedMs)) {
      throw new DreamingError("DREAM_INVALID_OPTIONS", "Dream clock must return a parseable ISO-8601 timestamp.");
    }
    const idFactory =
      ownField(options, "idFactory") ??
      ((prefix: string, index?: number) =>
        index === undefined ? createId(prefix) : `${prefix}_${createId("id").slice(-10)}_${index}`);

    const dreamId = idFactory("dream");
    const storeFilePath = resolveStoreFilePath(this.store, options.storeFilePath ?? this.storeFilePath);
    const stateDir = options.stateDir ?? this.stateDir;
    const lockTtlMs = options.lockTtlMs ?? DEFAULT_DREAM_LOCK_TTL_MS;

    const lock = await acquireSingleFlightLock(
      this.store,
      dreamId,
      storeFilePath,
      stateDir,
      lockTtlMs,
      startedAt
    );

    try {
      const budget = new DreamBudgetTracker(maxTokens, maxCostUsd, costPer1kTokensUsd);
      const actor = { agentId: options.actorId ?? "omega-memory-dreaming" };

      // Capture pre-dream full snapshot for exact metrics & 1-click rollback.
      const beforeAllRecords = await this.listAllRecords(options.scope);
      const beforeRecordCount = beforeAllRecords.length;
      const beforeTokenEstimate = beforeAllRecords.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
      const priorStateSha256 = computeRecordsStateSha256(await this.listAllRecords(undefined));

      let priorFileSha256: string | undefined;
      if (!dryRun && storeFilePath !== undefined) {
        try {
          const bytes = await readFile(storeFilePath);
          priorFileSha256 = sha256Buffer(bytes);
        } catch {
          // File may not exist yet if store has not written to disk.
        }
      }

      const beforeById = new Map<string, MemoryRecord>(
        dryRun ? [] : beforeAllRecords.map((r) => [r.id, structuredClone(r)])
      );
      const addedRecordIds: string[] = [];
      const updatedRecordIds = new Set<string>();
      const tombstonedRecordIds: string[] = [];
      const purgedRecordIds: string[] = [];
      const diff: DreamDiffEntry[] = [];
      const phases: DreamPhaseSummary[] = [];

      // Working view of records so dryRun can preview Phase 2/3/4 accurately without mutating the store.
      const workingRecords = new Map<string, MemoryRecord>(
        beforeAllRecords.map((r) => [r.id, structuredClone(r)])
      );

      // =====================================================================
      // PHASE 1 — Slow-Wave Replay & Abstraction
      // =====================================================================
      const p1Start = Date.now();
      const p1TokensBefore = budget.tokensUsed;
      const p1CostBefore = budget.costUsd;
      const p1EstTokensBefore = budget.estimatedTokens;
      const p1EstCostBefore = budget.estimatedCostUsd;
      const abstractions: Array<{
        readonly summaryRecordId: string;
        readonly content: string;
        readonly consolidatedFrom: readonly string[];
        readonly tags: readonly string[];
      }> = [];
      let episodesMerged = 0;
      let p1Capped = false;

      const alreadyConsolidated = readConsolidatedSources([...workingRecords.values()]);
      const alreadySuperseded = supersededMemoryIds([...workingRecords.values()]);

      // Partition un-consolidated episodic memories by tenancy so multi-tenant boundaries are preserved.
      const episodicByTenant = new Map<string, MemoryRecord[]>();
      for (const record of workingRecords.values()) {
        if (record.kind !== "episodic") continue;
        if (alreadyConsolidated.has(record.id) || alreadySuperseded.has(record.id)) continue;
        if (isQuarantinedMemoryRecord(record)) continue;
        const key = tenancyPartitionKey(record);
        const list = episodicByTenant.get(key) ?? [];
        list.push(record);
        episodicByTenant.set(key, list);
      }

      const sortedTenantKeys = [...episodicByTenant.keys()].sort();
      let absCounter = 0;
      for (const tenantKey of sortedTenantKeys) {
        if (p1Capped) break;
        const episodicList = episodicByTenant.get(tenantKey) ?? [];
        if (episodicList.length < (options.minClusterSize ?? 2)) continue;

        const recon = reconcileMemory(episodicList, {
          now: startedAt,
          minClusterSize: options.minClusterSize ?? 2,
          tagSimilarityThreshold: options.tagSimilarityThreshold ?? 0.25,
          ...(options.clusterer !== undefined ? { clusterer: options.clusterer } : {}),
          idFactory: (prefix, idx) => idFactory(`${dreamId}_${prefix}`, idx)
        });

        for (const proposal of recon.abstractionProposals) {
          const members = proposal.sourceIds
            .map((id) => workingRecords.get(id))
            .filter((r): r is MemoryRecord => r !== undefined);
          if (members.length < (options.minClusterSize ?? 2)) continue;

          const inputTokens = members.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
          if (!budget.canAfford(inputTokens)) {
            budget.exhausted = true;
            if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 1;
            p1Capped = true;
            break;
          }

          let summaryContent = proposal.semanticSummary.content;
          let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;

          if (options.synthesizer?.synthesizeAbstraction !== undefined) {
            const synth = await options.synthesizer.synthesizeAbstraction({
              records: members,
              defaultSummary: summaryContent,
              tags: proposal.semanticSummary.tags
            });
            summaryContent = synth.content;
            modelUsage = {
              tokensUsed: synth.tokensUsed ?? inputTokens,
              ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
            };
          }

          if (!budget.consume(1, inputTokens, modelUsage)) {
            p1Capped = true;
            break;
          }

          const lead = members[0]!;
          const derivedScope = resolveCrossSessionDerivedScope(members);
          if (derivedScope === undefined) continue;
          const mergedTags = [...new Set([...proposal.semanticSummary.tags, "dream-consolidated"])].sort();
          const newRecordInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: derivedScope.scope,
            kind: "semantic",
            content: summaryContent,
            tags: mergedTags,
            importance: clamp01(Math.max(proposal.semanticSummary.importance, 0.65)),
            ...(ownField(derivedScope, "ownerId") !== undefined ? { ownerId: ownField(derivedScope, "ownerId")! } : {}),
            ...(ownField(derivedScope, "orgId") !== undefined ? { orgId: ownField(derivedScope, "orgId")! } : {}),
            ...(ownField(derivedScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedScope, "workspaceId")! } : {}),
            ...(ownField(derivedScope, "agentId") !== undefined ? { agentId: ownField(derivedScope, "agentId")! } : {}),
            metadata: {
              [CONSOLIDATED_FROM_KEY]: [...proposal.sourceIds],
              [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
              dreamId,
              dreamPhase: 1,
              consolidatedAt: startedAt,
              _reconciliation: {
                protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
                proposalId: proposal.proposalId,
                sourceIds: [...proposal.sourceIds],
                clusterSize: proposal.clusterSize
              }
            }
          };

          // Validate with the exact same record guard in both dryRun and real runs.
          try {
            createMemoryRecord(newRecordInput);
          } catch {
            continue;
          }

          let savedId: string;
          if (!dryRun) {
            try {
              const saved = await this.store.put(newRecordInput, { actor });
              savedId = saved.id;
              addedRecordIds.push(saved.id);
              workingRecords.set(saved.id, structuredClone(saved));
            } catch {
              continue;
            }
          } else {
            savedId = idFactory("dream_sem", absCounter++);
            workingRecords.set(savedId, {
              ...newRecordInput,
              id: savedId,
              createdAt: startedAt,
              updatedAt: startedAt
            });
          }

          for (const srcId of proposal.sourceIds) {
            alreadyConsolidated.add(srcId);
          }
          episodesMerged += proposal.sourceIds.length;
          abstractions.push({
            summaryRecordId: savedId,
            content: summaryContent,
            consolidatedFrom: [...proposal.sourceIds],
            tags: mergedTags
          });
          diff.push({
            action: "added",
            phase: 1,
            recordId: savedId,
            kind: "semantic",
            scope: lead.scope,
            summary: `Abstracted ${proposal.sourceIds.length} episodic memories into semantic fact: ${summaryContent.slice(0, 120)}`,
            afterImportance: newRecordInput.importance,
            consolidatedFrom: [...proposal.sourceIds]
          });
        }
      }

      // Optional companion MemoryEventLog consolidation (if supplied)
      const eventLogConsolidation: ConsolidationCycleReport[] = [];
      if (options.eventLog !== undefined && !dryRun) {
        const distinctScopes = new Map<string, (ReturnType<MemoryEventLog["list"]>[number])["scope"]>();
        for (const event of options.eventLog.list()) {
          if (!options.eventLog.isDeleted(event.id)) {
            distinctScopes.set(event.scope.id, event.scope);
          }
        }
        for (const scopeRef of distinctScopes.values()) {
          eventLogConsolidation.push(
            runConsolidationCycle(options.eventLog, { scope: scopeRef, now: () => startedAt })
          );
        }
      }

      phases.push({
        phase: 1,
        name: "Slow-Wave Replay & Abstraction",
        status: p1Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p1Start),
        tokensUsed: budget.tokensUsed - p1TokensBefore,
        costUsd: Number((budget.costUsd - p1CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p1EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p1EstCostBefore).toFixed(6)),
        detail: `Merged ${episodesMerged} episodic record(s) into ${abstractions.length} semantic summary record(s).`
      });

      // =====================================================================
      // PHASE 2 — REM Contradiction & Echo Reconciliation
      // =====================================================================
      const p2Start = Date.now();
      const p2TokensBefore = budget.tokensUsed;
      const p2CostBefore = budget.costUsd;
      const p2EstTokensBefore = budget.estimatedTokens;
      const p2EstCostBefore = budget.estimatedCostUsd;
      const resolvedConflicts: DreamResolvedConflict[] = [];
      const flaggedConflicts: DreamFlaggedConflict[] = [];
      const demotedEchoes: DreamDemotedEcho[] = [];
      let reweightedRecords = 0;
      let p2Capped = false;

      const conflictPolicy = options.conflictPolicy ?? "auto-safe";
      const highStakesImportance = options.highStakesImportance ?? 0.85;
      const autoResolveReliabilityMargin = options.autoResolveReliabilityMargin ?? 0.1;
      const ambiguousRecencyWindowMs = options.ambiguousRecencyWindowMs ?? 60 * 60 * 1000;
      const echoDemotionDelta = options.echoDemotionDelta ?? 0.15;

      // Partition all live non-quarantined records by tenancy.
      const recordsByTenant = new Map<string, MemoryRecord[]>();
      for (const record of workingRecords.values()) {
        if (isQuarantinedMemoryRecord(record)) continue;
        const key = tenancyPartitionKey(record);
        const list = recordsByTenant.get(key) ?? [];
        list.push(record);
        recordsByTenant.set(key, list);
      }

      const processedConflictPairs = new Set<string>();
      const newlySupersededIds = new Set<string>();

      const MAX_P2_FINDINGS_PER_KEY = 1_000;
      const MAX_P2_FINDINGS_PER_DREAM = 5_000;
      let totalP2Findings = 0;
      let lastYieldMs = performance.now();
      const yieldEventLoop = async (): Promise<void> => {
        if (performance.now() - lastYieldMs < 25) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYieldMs = performance.now();
      };

      for (const tenantKey of [...recordsByTenant.keys()].sort()) {
        if (p2Capped || budget.exhausted) {
          p2Capped = true;
          break;
        }
        await yieldEventLoop();
        const tenantRecords = recordsByTenant.get(tenantKey) ?? [];
        const existingSuperseded = supersededMemoryIds(tenantRecords);
        const activeRecords = tenantRecords.filter((r) => !existingSuperseded.has(r.id));

        // Build enriched signals combining caller signals + detected fact/claim contradictions.
        const combinedSignals = new Map<string, ReconciliationSignal>();
        if (options.signals !== undefined) {
          for (const [id, sig] of options.signals) {
            combinedSignals.set(id, sig);
          }
        }

        // Detect opposing claims within this tenancy (structured fact key or opposing content predicate).
        const byClaimKey = new Map<string, Array<{ readonly record: MemoryRecord; readonly value: string }>>();
        for (let idx = 0; idx < activeRecords.length; idx += 1) {
          if (idx > 0 && idx % 500 === 0) await yieldEventLoop();
          const record = activeRecords[idx]!;
          const extracted = extractFactKey(record) ?? extractHeuristicClaim(record);
          if (extracted === undefined) continue;
          const bucket = byClaimKey.get(extracted.key) ?? [];
          bucket.push({ record, value: extracted.value });
          byClaimKey.set(extracted.key, bucket);
        }

        const detectedPairMeta = new Map<string, { readonly subject: string; readonly reason: string; readonly explicitSupersession?: boolean; readonly winnerId?: string; readonly loserId?: string }>();
        await yieldEventLoop();
        for (const plain of detectPlainLanguageContradictions(activeRecords, { crossSession: true })) {
          if (totalP2Findings >= MAX_P2_FINDINGS_PER_DREAM) {
            p2Capped = true;
            break;
          }
          const pairKey = plain.older.id < plain.newer.id
            ? `${plain.older.id}:${plain.newer.id}`
            : `${plain.newer.id}:${plain.older.id}`;
          detectedPairMeta.set(pairKey, {
            subject: plain.subject,
            reason: plain.reason,
            explicitSupersession: plain.explicitSupersession,
            ...(plain.explicitSupersession ? { winnerId: plain.newer.id, loserId: plain.older.id } : {})
          });
          if (!combinedSignals.has(plain.older.id)) {
            combinedSignals.set(plain.older.id, { recordId: plain.older.id, contradictsPeerId: plain.newer.id });
          } else {
            const cur = combinedSignals.get(plain.older.id)!;
            if (cur.contradictsPeerId === undefined) {
              combinedSignals.set(plain.older.id, { ...cur, contradictsPeerId: plain.newer.id });
            }
          }
          totalP2Findings += 1;
        }
        for (const [claimKey, entries] of byClaimKey) {
          if (p2Capped || budget.exhausted) break;
          if (entries.length < 2) continue;
          await yieldEventLoop();
          const sortedEntries = [...entries].sort(
            (a, b) => Date.parse(a.record.updatedAt) - Date.parse(b.record.updatedAt) || (a.record.id < b.record.id ? -1 : 1)
          );
          // Linear O(K) pass per claim key: compare each record with the current chronological winner
          // rather than comparing all K*(K-1)/2 pairs.
          let currentWinner = sortedEntries[0]!;
          let keyFindings = 0;
          for (let i = 1; i < sortedEntries.length; i += 1) {
            if (i % 500 === 0) await yieldEventLoop();
            if (keyFindings >= MAX_P2_FINDINGS_PER_KEY || totalP2Findings >= MAX_P2_FINDINGS_PER_DREAM) {
              p2Capped = true;
              break;
            }
            const b = sortedEntries[i]!;
            const a = currentWinner;
            if (a.value === b.value) {
              currentWinner = b;
              continue;
            }
            const pairKey = a.record.id < b.record.id
              ? `${a.record.id}:${b.record.id}`
              : `${b.record.id}:${a.record.id}`;
            if (!detectedPairMeta.has(pairKey)) {
              detectedPairMeta.set(pairKey, {
                subject: claimKey,
                reason: `Conflicting values for "${claimKey}": "${a.value.slice(0, 60)}" vs "${b.value.slice(0, 60)}"`
              });
              if (!combinedSignals.has(a.record.id)) {
                combinedSignals.set(a.record.id, { recordId: a.record.id, contradictsPeerId: b.record.id });
              } else {
                const cur = combinedSignals.get(a.record.id)!;
                if (cur.contradictsPeerId === undefined) {
                  combinedSignals.set(a.record.id, { ...cur, contradictsPeerId: b.record.id });
                }
              }
              keyFindings += 1;
              totalP2Findings += 1;
            }
            currentWinner = b;
          }
        }

        await yieldEventLoop();
        // Call our REAL reconcileMemory organ for contradiction resolution & homeostasis re-weighting.
        // Phase 2 only consumes contradictionResolutionProposals and reweightingProposals, so skip
        // abstraction clustering here to avoid unnecessary quadratic similarity scans.
        const recon = reconcileMemory(activeRecords, {
          now: startedAt,
          signals: combinedSignals,
          clusterer: { cluster: () => [] },
          idFactory: (prefix, idx) => idFactory(`${dreamId}_${prefix}`, idx)
        });

        for (const proposal of recon.contradictionResolutionProposals) {
          const pairKey = [proposal.keepId, proposal.flagId].sort().join(":");
          if (processedConflictPairs.has(pairKey)) continue;
          processedConflictPairs.add(pairKey);

          const meta = detectedPairMeta.get(pairKey);
          const resolvedKeepId = meta?.winnerId ?? proposal.keepId;
          const resolvedFlagId = meta?.loserId ?? proposal.flagId;
          const winner = workingRecords.get(resolvedKeepId);
          const loser = workingRecords.get(resolvedFlagId);
          if (winner === undefined || loser === undefined) continue;

          // Skip if already resolved in a previous dream cycle.
          if (ownField(loser.metadata ?? {}, "conflict_resolved") === true) continue;
          try {
            if (readBitemporalEnvelope(loser.metadata)?.supersededBy !== undefined) continue;
          } catch {
            // ignore damaged envelope
          }

          const pairTokens = recordTokenEstimate(winner) + recordTokenEstimate(loser);
          if (!budget.consume(2, pairTokens)) {
            p2Capped = true;
            break;
          }

          const subject = meta?.subject ?? "contradiction";
          const reason = meta?.reason ?? proposal.conflictDescription;

          const relWinner = combinedSignals.get(winner.id)?.reliabilityScore ?? winner.importance;
          const relLoser = combinedSignals.get(loser.id)?.reliabilityScore ?? loser.importance;
          const timeGapMs = Math.abs(Date.parse(winner.updatedAt) - Date.parse(loser.updatedAt));
          const bothHighStakes =
            (winner.importance >= highStakesImportance || isPinned(winner) || memoryRecordExplicitlyHumanAuthored(winner)) &&
            (loser.importance >= highStakesImportance || isPinned(loser) || memoryRecordExplicitlyHumanAuthored(loser));
          const ambiguous =
            meta?.explicitSupersession !== true &&
            bothHighStakes &&
            Math.abs(relWinner - relLoser) < autoResolveReliabilityMargin &&
            (Number.isNaN(timeGapMs) || timeGapMs <= ambiguousRecencyWindowMs);

          if (conflictPolicy === "flag-only" || ambiguous) {
            const decisionId = idFactory("dream_conflict", flaggedConflicts.length);
            const flagInfo: DreamFlaggedConflict = {
              decisionId,
              recordAId: winner.id,
              recordBId: loser.id,
              subject,
              reason: ambiguous
                ? `High-stakes ambiguous conflict (${reason}); queued for human review.`
                : `Policy flag-only (${reason}); queued for human review.`,
              recordAContent: winner.content,
              recordBContent: loser.content,
              flaggedAt: startedAt
            };
            flaggedConflicts.push(flagInfo);

            for (const target of [winner, loser]) {
              const env = buildContestedEnvelope(target, decisionId);
              const nextMeta = withBitemporalEnvelope(target.metadata, env);
              await this.persistRecordPatch(
                target,
                { metadata: nextMeta },
                env,
                dryRun,
                actor,
                workingRecords,
                updatedRecordIds
              );
            }
            diff.push({
              action: "flagged",
              phase: 2,
              recordId: loser.id,
              ...(loser.kind !== undefined ? { kind: loser.kind } : {}),
              scope: loser.scope,
              summary: `Flagged conflict with ${winner.id} for human review (${subject}).`
            });
            continue;
          }

          // Safe policy-cleared resolution: apply bitemporal supersession (`validTo`/`invalidatedAt`/`supersededBy`)
          // AND stamp `metadata.supersedes` on winner so `memory-supersession.ts` withholds the loser in recall.
          const supersededEnvelope = buildValidBitemporalSupersession(loser, winner, startedAt);
          const loserNextMeta: JsonObject = {
            ...withBitemporalEnvelope(loser.metadata, supersededEnvelope),
            conflict_resolved: true,
            resolved_in_favor_of: winner.id,
            resolution: proposal.resolution,
            flaggedAt: startedAt,
            dreamResolvedBy: dreamId
          };
          await this.persistRecordPatch(
            loser,
            { metadata: loserNextMeta },
            supersededEnvelope,
            dryRun,
            actor,
            workingRecords,
            updatedRecordIds
          );

          const existingSupersedes = memorySupersedesIds(winner);
          const nextSupersedes = [...new Set([...existingSupersedes, loser.id])];
          const winnerNextMeta: JsonObject = {
            ...(winner.metadata ?? {}),
            [MEMORY_SUPERSEDES_METADATA_KEY]: nextSupersedes.length === 1 ? nextSupersedes[0]! : nextSupersedes,
            dreamSupersessionCycle: dreamId
          };
          await this.persistRecordPatch(
            winner,
            { metadata: winnerNextMeta },
            undefined,
            dryRun,
            actor,
            workingRecords,
            updatedRecordIds
          );

          newlySupersededIds.add(loser.id);
          resolvedConflicts.push({
            proposalId: proposal.proposalId,
            keepId: winner.id,
            supersededId: loser.id,
            resolution: proposal.resolution,
            validTo: supersededEnvelope.validTo!,
            invalidatedAt: supersededEnvelope.invalidatedAt!,
            subject,
            reason
          });
          diff.push({
            action: "superseded",
            phase: 2,
            recordId: loser.id,
            ...(loser.kind !== undefined ? { kind: loser.kind } : {}),
            scope: loser.scope,
            summary: `Superseded by ${winner.id} (${proposal.resolution}; validTo=${supersededEnvelope.validTo})`,
            supersededBy: winner.id
          });
        }

        // Echo demotion using our REAL `demoteMemoryEchoCandidates` organ!
        if (!p2Capped && activeRecords.length >= 2) {
          const candidates: MemorySearchResult[] = activeRecords
            .filter((r) => !newlySupersededIds.has(r.id))
            .map((r) => ({
              record: r,
              score: r.importance,
              reason: "dream-echo-scan"
            }));
          const echoedIds = new Set<string>();
          const scanScopes = [...new Set(activeRecords.map((r) => r.scope))];
          const demotedResults = demoteMemoryEchoCandidates(
            candidates,
            { text: "dream-echo-scan", scopes: scanScopes },
            () => activeRecords,
            candidates.length,
            undefined,
            echoedIds
          );

          for (const row of demotedResults) {
            if (!echoedIds.has(row.record.id)) continue;
            const current = workingRecords.get(row.record.id);
            if (current === undefined) continue;
            if (ownField(current.metadata ?? {}, "echoDemotedByDream") !== undefined) continue;
            if (memoryTurnRole(current) !== "assistant") continue;

            const echoTokens = recordTokenEstimate(current);
            if (!budget.consume(2, echoTokens)) {
              p2Capped = true;
              break;
            }

            const echoSignal = (row.signals as Record<string, unknown> | undefined)?.["echoDemotion"] as
              | { readonly of?: string }
              | undefined;
            const echoOfId = typeof echoSignal?.of === "string" ? echoSignal.of.replace(/^mem:/, "") : "unknown";
            const previousImportance = current.importance;
            const newImportance = Number(Math.max(0.05, previousImportance - echoDemotionDelta).toFixed(4));

            if (newImportance < previousImportance) {
              await this.persistRecordPatch(
                current,
                {
                  importance: newImportance,
                  metadata: {
                    ...(current.metadata ?? {}),
                    echoDemotedByDream: dreamId,
                    echoOf: echoOfId
                  }
                },
                undefined,
                dryRun,
                actor,
                workingRecords,
                updatedRecordIds
              );
              demotedEchoes.push({
                recordId: current.id,
                echoOfId,
                previousImportance,
                newImportance
              });
              diff.push({
                action: "demoted",
                phase: 2,
                recordId: current.id,
                ...(current.kind !== undefined ? { kind: current.kind } : {}),
                scope: current.scope,
                summary: `Echo demoted (restates user turn ${echoOfId}): importance ${previousImportance} -> ${newImportance}`,
                beforeImportance: previousImportance,
                afterImportance: newImportance
              });
            }
          }
        }

        // Synaptic homeostasis re-weighting from reconcileMemory proposals
        if (!p2Capped) {
          for (const rw of recon.reweightingProposals) {
            const current = workingRecords.get(rw.recordId);
            if (current === undefined || newlySupersededIds.has(current.id)) continue;
            if (demotedEchoes.some((e) => e.recordId === current.id)) continue;
            if (Math.abs(rw.proposedImportance - current.importance) < 0.005) continue;
            if (!budget.consume(2, 8)) {
              p2Capped = true;
              break;
            }
            const beforeImportance = current.importance;
            await this.persistRecordPatch(
              current,
              {
                importance: rw.proposedImportance,
                metadata: {
                  ...(current.metadata ?? {}),
                  dreamReweightedBy: dreamId,
                  dreamReweightReason: rw.reason
                }
              },
              undefined,
              dryRun,
              actor,
              workingRecords,
              updatedRecordIds
            );
            reweightedRecords += 1;
            diff.push({
              action: "reweighted",
              phase: 2,
              recordId: current.id,
              ...(current.kind !== undefined ? { kind: current.kind } : {}),
              scope: current.scope,
              summary: `Synaptic reweight (${rw.reason}): ${beforeImportance} -> ${rw.proposedImportance}`,
              beforeImportance,
              afterImportance: rw.proposedImportance
            });
          }
        }
      }

      phases.push({
        phase: 2,
        name: "REM Contradiction & Echo Reconciliation",
        status: p2Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p2Start),
        tokensUsed: budget.tokensUsed - p2TokensBefore,
        costUsd: Number((budget.costUsd - p2CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p2EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p2EstCostBefore).toFixed(6)),
        detail: `Resolved ${resolvedConflicts.length} conflict(s), flagged ${flaggedConflicts.length}, demoted ${demotedEchoes.length} echo(es), reweighted ${reweightedRecords} record(s).`
      });

      // =====================================================================
      // PHASE 3 — Cross-Session Pattern & Lesson Synthesis
      // =====================================================================
      const p3Start = Date.now();
      const p3TokensBefore = budget.tokensUsed;
      const p3CostBefore = budget.costUsd;
      const p3EstTokensBefore = budget.estimatedTokens;
      const p3EstCostBefore = budget.estimatedCostUsd;
      const lessons: DreamSynthesizedLesson[] = [];
      let p3Capped = false;
      const minSessions = options.minSessionsForLesson ?? 2;

      // Track fingerprints of already-synthesized lessons for idempotency.
      const existingLessonFingerprints = new Set<string>();
      for (const record of workingRecords.values()) {
        const fp = ownField(record.metadata ?? {}, "lessonFingerprint");
        if (typeof fp === "string" && fp.length > 0) {
          existingLessonFingerprints.add(fp);
        }
      }

      let lessonCounter = 0;
      for (const tenantKey of [...recordsByTenant.keys()].sort()) {
        if (p3Capped) break;
        const liveTenant = [...workingRecords.values()].filter(
          (r) =>
            tenancyPartitionKey(r) === tenantKey &&
            !isQuarantinedMemoryRecord(r) &&
            !newlySupersededIds.has(r.id) &&
            ownField(r.metadata ?? {}, "lessonFingerprint") === undefined
        );

        // 3a: Preference profile fold using our REAL `buildPreferenceProfile` organ!
        const prefProfile = buildPreferenceProfile(liveTenant);
        const prefRecords = liveTenant.filter((r) => r.kind === "preference");
        const prefSessions = [...new Set(prefRecords.map(sessionOfRecord).filter((s): s is string => s !== undefined))].sort();
        if (prefProfile !== undefined && prefProfile.lines.length > 0 && prefSessions.length >= minSessions) {
          const prefSourceIds = prefRecords.map((r) => r.id).sort();
          const fp = createHash("sha256")
            .update(`pref:${tenantKey}:${prefSourceIds.join(",")}`)
            .digest("hex")
            .slice(0, 16);
          if (!existingLessonFingerprints.has(fp)) {
            const estimated = estimateTokens(prefProfile.text) + prefRecords.reduce((s, r) => s + recordTokenEstimate(r), 0);
            if (!budget.canAfford(estimated)) {
              budget.exhausted = true;
              if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 3;
              p3Capped = true;
              break;
            }
            let content = `[Cross-session preference profile across ${prefSessions.length} sessions] ${prefProfile.lines.join(" | ")}`;
            let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;
            if (options.synthesizer?.synthesizeLesson !== undefined) {
              const synth = await options.synthesizer.synthesizeLesson({
                records: prefRecords,
                sessionIds: prefSessions,
                topic: "user-preferences",
                kind: "preference",
                defaultLesson: content
              });
              content = synth.content;
              modelUsage = {
                tokensUsed: synth.tokensUsed ?? estimated,
                ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
              };
            }
            if (!budget.consume(3, estimated, modelUsage)) {
              p3Capped = true;
              break;
            }
            const derivedPrefScope = resolveCrossSessionDerivedScope(prefRecords);
            if (derivedPrefScope !== undefined) {
            const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
              scope: derivedPrefScope.scope,
              kind: "preference",
              content,
              tags: ["dream-lesson", "cross-session", "preference-profile"],
              importance: 0.8,
              ...(ownField(derivedPrefScope, "ownerId") !== undefined ? { ownerId: ownField(derivedPrefScope, "ownerId")! } : {}),
              ...(ownField(derivedPrefScope, "orgId") !== undefined ? { orgId: ownField(derivedPrefScope, "orgId")! } : {}),
              ...(ownField(derivedPrefScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedPrefScope, "workspaceId")! } : {}),
              ...(ownField(derivedPrefScope, "agentId") !== undefined ? { agentId: ownField(derivedPrefScope, "agentId")! } : {}),
              metadata: {
                [CONSOLIDATED_FROM_KEY]: prefSourceIds,
                [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
                dreamId,
                dreamPhase: 3,
                crossSessionIds: prefSessions,
                lessonFingerprint: fp,
                topic: "user-preferences"
              }
            };
            let prefValid = true;
            try { createMemoryRecord(lessonInput); } catch { prefValid = false; }
            if (prefValid) {
            let savedId: string | undefined;
            try {
              savedId = await this.persistNewRecord(
                lessonInput,
                dryRun,
                actor,
                idFactory,
                "dream_les",
                lessonCounter++,
                workingRecords,
                addedRecordIds
              );
            } catch {
              savedId = undefined;
            }
            if (savedId !== undefined) {
            existingLessonFingerprints.add(fp);
            lessons.push({
              recordId: savedId,
              kind: "preference",
              topic: "user-preferences",
              content,
              sourceIds: prefSourceIds,
              sessionIds: prefSessions,
              fingerprint: fp
            });
            diff.push({
              action: "added",
              phase: 3,
              recordId: savedId,
              kind: "preference",
              scope: derivedPrefScope.scope,
              summary: `Synthesized cross-session preference profile (${prefSessions.length} sessions)`,
              afterImportance: 0.8,
              consolidatedFrom: prefSourceIds
            });
            }
            }
            }
          }
        }

        // 3b: Recurring cross-session operational lessons & preference patterns grouped by topic.
        const byTopic = new Map<string, MemoryRecord[]>();
        for (const record of liveTenant) {
          const sid = sessionOfRecord(record);
          if (sid === undefined) continue;
          const topic = normalizeTopicKey(record);
          if (topic === undefined) continue;
          const bucket = byTopic.get(topic) ?? [];
          bucket.push(record);
          byTopic.set(topic, bucket);
        }

        const contestedRecordIds = new Set<string>(
          flaggedConflicts.flatMap((conflict) => [conflict.recordAId, conflict.recordBId])
        );
        for (const [topic, rawMembers] of [...byTopic.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
          if (p3Capped) break;
          // Never promote unresolved contradicting or already-contested facts into a merged procedural lesson.
          let members = rawMembers.filter((record) => {
            if (contestedRecordIds.has(record.id)) return false;
            try {
              const env = readBitemporalEnvelope(record.metadata);
              if (
                env?.supersededBy !== undefined ||
                env?.invalidatedAt !== undefined ||
                env?.openDecisionId !== undefined
              ) {
                return false;
              }
            } catch {
              // ignore malformed envelope
            }
            return true;
          });
          if (members.length < 2) continue;
          const plainContradictions = detectPlainLanguageContradictions(members, { crossSession: true });
          if (plainContradictions.length > 0) {
            const newlyContested = new Set<string>();
            for (const finding of plainContradictions) {
              if (finding.kind !== "contradiction") continue;
              newlyContested.add(finding.older.id);
              newlyContested.add(finding.newer.id);
              contestedRecordIds.add(finding.older.id);
              contestedRecordIds.add(finding.newer.id);
              const pairKey = [finding.older.id, finding.newer.id].sort().join(":");
              if (!processedConflictPairs.has(pairKey)) {
                processedConflictPairs.add(pairKey);
                const decisionId = idFactory("dream_conflict", flaggedConflicts.length);
                flaggedConflicts.push({
                  decisionId,
                  recordAId: finding.newer.id,
                  recordBId: finding.older.id,
                  subject: finding.subject,
                  reason: `Cross-session contradiction in topic "${topic}" (${finding.reason}); excluded from lesson synthesis and queued for review.`,
                  recordAContent: finding.newer.content,
                  recordBContent: finding.older.content,
                  flaggedAt: startedAt
                });
                for (const target of [finding.newer, finding.older]) {
                  const env = buildContestedEnvelope(target, decisionId);
                  const nextMeta = withBitemporalEnvelope(target.metadata, env);
                  await this.persistRecordPatch(
                    target,
                    { metadata: nextMeta },
                    env,
                    dryRun,
                    actor,
                    workingRecords,
                    updatedRecordIds
                  );
                }
                diff.push({
                  action: "flagged",
                  phase: 3,
                  recordId: finding.older.id,
                  ...(finding.older.kind !== undefined ? { kind: finding.older.kind } : {}),
                  scope: finding.older.scope,
                  summary: `Flagged cross-session contradiction with ${finding.newer.id} in topic "${topic}" (${finding.subject}).`
                });
              }
            }
            if (newlyContested.size > 0) {
              members = members.filter((record) => !newlyContested.has(record.id));
            }
          }
          if (members.length < 2) continue;
          const distinctSessions = [...new Set(members.map(sessionOfRecord).filter((s): s is string => s !== undefined))].sort();
          if (distinctSessions.length < minSessions) continue;

          const sourceIds = members.map((r) => r.id).sort();
          const fp = createHash("sha256")
            .update(`topic:${tenantKey}:${topic}:${sourceIds.join(",")}`)
            .digest("hex")
            .slice(0, 16);
          if (existingLessonFingerprints.has(fp)) continue;

          const estimated = members.reduce((sum, r) => sum + recordTokenEstimate(r), 0);
          if (!budget.canAfford(estimated)) {
            budget.exhausted = true;
            if (budget.stoppedAtPhase === undefined) budget.stoppedAtPhase = 3;
            p3Capped = true;
            break;
          }

          const hasPreference = members.some((r) => r.kind === "preference");
          const lessonKind: "preference" | "procedural" | "semantic" = hasPreference ? "preference" : "procedural";
          const snippets = [...members]
            .sort((a, b) => b.importance - a.importance || (a.id < b.id ? -1 : 1))
            .slice(0, 3)
            .map((r) => r.content.trim());
          let content = `[Cross-session ${lessonKind} lesson: ${topic} (${distinctSessions.length} sessions)] ${snippets.join(" ; ")}`;
          let modelUsage: { readonly tokensUsed: number; readonly costUsd?: number } | undefined;

          if (options.synthesizer?.synthesizeLesson !== undefined) {
            const synth = await options.synthesizer.synthesizeLesson({
              records: members,
              sessionIds: distinctSessions,
              topic,
              kind: lessonKind,
              defaultLesson: content
            });
            content = synth.content;
            modelUsage = {
              tokensUsed: synth.tokensUsed ?? estimated,
              ...(synth.costUsd !== undefined ? { costUsd: synth.costUsd } : {})
            };
          }

          if (!budget.consume(3, estimated, modelUsage)) {
            p3Capped = true;
            break;
          }

          const lead = members[0]!;
          const derivedLessonScope = resolveCrossSessionDerivedScope(members);
          if (derivedLessonScope === undefined) continue;
          const importance = clamp01(
            Math.max(0.7, members.reduce((sum, r) => sum + r.importance, 0) / members.length + 0.05)
          );
          const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: derivedLessonScope.scope,
            kind: lessonKind,
            content,
            tags: [...new Set(["dream-lesson", "cross-session", topic])].sort(),
            importance: Number(importance.toFixed(4)),
            ...(ownField(derivedLessonScope, "ownerId") !== undefined ? { ownerId: ownField(derivedLessonScope, "ownerId")! } : {}),
            ...(ownField(derivedLessonScope, "orgId") !== undefined ? { orgId: ownField(derivedLessonScope, "orgId")! } : {}),
            ...(ownField(derivedLessonScope, "workspaceId") !== undefined ? { workspaceId: ownField(derivedLessonScope, "workspaceId")! } : {}),
            ...(ownField(derivedLessonScope, "agentId") !== undefined ? { agentId: ownField(derivedLessonScope, "agentId")! } : {}),
            metadata: {
              [CONSOLIDATED_FROM_KEY]: sourceIds,
              [MEMORY_RETENTION_CLASS_METADATA_KEY]: "derived",
              dreamId,
              dreamPhase: 3,
              crossSessionIds: distinctSessions,
              lessonFingerprint: fp,
              topic
            }
          };

          try {
            createMemoryRecord(lessonInput);
          } catch {
            continue;
          }

          let savedId: string;
          try {
            savedId = await this.persistNewRecord(
              lessonInput,
              dryRun,
              actor,
              idFactory,
              "dream_les",
              lessonCounter++,
              workingRecords,
              addedRecordIds
            );
          } catch {
            continue;
          }
          existingLessonFingerprints.add(fp);
          lessons.push({
            recordId: savedId,
            kind: lessonKind,
            topic,
            content,
            sourceIds,
            sessionIds: distinctSessions,
            fingerprint: fp
          });
          diff.push({
            action: "added",
            phase: 3,
            recordId: savedId,
            kind: lessonKind,
            scope: lead.scope,
            summary: `Synthesized cross-session ${lessonKind} lesson on "${topic}" (${distinctSessions.length} sessions)`,
            afterImportance: lessonInput.importance,
            consolidatedFrom: sourceIds
          });
        }
      }

      phases.push({
        phase: 3,
        name: "Cross-Session Pattern & Lesson Synthesis",
        status: p3Capped ? "budget_capped" : "completed",
        durationMs: Math.max(0, Date.now() - p3Start),
        tokensUsed: budget.tokensUsed - p3TokensBefore,
        costUsd: Number((budget.costUsd - p3CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p3EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p3EstCostBefore).toFixed(6)),
        detail: `Synthesized ${lessons.length} cross-session lesson(s) across recurring patterns.`
      });

      // =====================================================================
      // PHASE 4 — Synaptic Pruning, Compaction & Reversible DreamReceipt
      // =====================================================================
      const p4Start = Date.now();
      const p4TokensBefore = budget.tokensUsed;
      const p4CostBefore = budget.costUsd;
      const p4EstTokensBefore = budget.estimatedTokens;
      const p4EstCostBefore = budget.estimatedCostUsd;

      let decayedEvicted = 0;
      let expiredPurged = 0;
      let duplicatesPruned = 0;
      let eventLogCompacted = 0;
      let prunedTokens = 0;

      // Protect all records cited as consolidatedFrom sources from accidental pruning.
      const protectedSources = readConsolidatedSources([...workingRecords.values()]);

      // 4a: Strength-weighted decay eviction (REAL evictDecayedMemories organ)
      if (options.decayEviction !== false && supportsMemoryTombstones(this.store)) {
        const decayDry = await evictDecayedMemories(this.store, {
          dryRun: true,
          now: () => startedAt,
          ...(options.decayConfig !== undefined ? { config: options.decayConfig } : {}),
          limit: options.maxEvictions ?? 200
        });

        // Filter out consolidated sources to keep provenance intact.
        const eligibleEvictions = decayDry.candidates.filter((id) => {
          if (protectedSources.has(id)) return false;
          if (options.scope !== undefined) {
            const rec = workingRecords.get(id);
            if (rec !== undefined && rec.scope !== options.scope) return false;
          }
          return true;
        });

        const cappedEvictions = eligibleEvictions.slice(0, options.maxEvictions ?? 200);
        if (!dryRun && cappedEvictions.length > 0) {
          // If no candidates were filtered out, delegate directly to evictDecayedMemories;
          // otherwise tombstone only the source-protected eligible set through the store's tombstone API.
          if (cappedEvictions.length === decayDry.candidates.length && options.scope === undefined) {
            const evictRes = await evictDecayedMemories(this.store, {
              dryRun: false,
              now: () => startedAt,
              ...(options.decayConfig !== undefined ? { config: options.decayConfig } : {}),
              limit: options.maxEvictions ?? 200
            });
            for (const id of evictRes.evicted) {
              const rec = workingRecords.get(id);
              tombstonedRecordIds.push(id);
              decayedEvicted += 1;
              if (rec !== undefined) {
                prunedTokens += recordTokenEstimate(rec);
                workingRecords.delete(id);
                diff.push({
                  action: "pruned",
                  phase: 4,
                  recordId: id,
                  ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                  scope: rec.scope,
                  summary: `Decay-evicted unused operational memory: ${rec.content.slice(0, 100)}`,
                  beforeImportance: rec.importance
                });
              }
            }
          } else {
            for (const id of cappedEvictions) {
              const made = await this.store.tombstone(id, {
                reason: "decay-eviction",
                allTenants: true,
                actor,
                now: () => startedAt
              });
              if (made !== undefined) {
                const rec = workingRecords.get(id);
                tombstonedRecordIds.push(id);
                decayedEvicted += 1;
                if (rec !== undefined) {
                  prunedTokens += recordTokenEstimate(rec);
                  workingRecords.delete(id);
                  diff.push({
                    action: "pruned",
                    phase: 4,
                    recordId: id,
                    ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                    scope: rec.scope,
                    summary: `Decay-evicted unused operational memory: ${rec.content.slice(0, 100)}`,
                    beforeImportance: rec.importance
                  });
                }
              }
            }
          }
        } else if (dryRun) {
          for (const id of cappedEvictions) {
            const rec = workingRecords.get(id);
            decayedEvicted += 1;
            if (rec !== undefined) {
              prunedTokens += recordTokenEstimate(rec);
              workingRecords.delete(id);
              diff.push({
                action: "pruned",
                phase: 4,
                recordId: id,
                ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
                scope: rec.scope,
                summary: `[Dry-run] Would decay-evict unused operational memory: ${rec.content.slice(0, 100)}`,
                beforeImportance: rec.importance
              });
            }
          }
        }
      }

      // 4b: Expired operational lesson purge (REAL purgeExpired organ)
      const expiredRes = await purgeExpired(this.store, {
        apply: !dryRun,
        now: () => startedMs,
        limit: options.maxPurges ?? 200
      });
      if (!dryRun) {
        const deletedCount = expiredRes.deleted;
        expiredPurged = deletedCount;
        const missingSet = new Set(expiredRes.missing);
        const failedSet = new Set(expiredRes.failures.map((f) => f.id));
        for (const cand of expiredRes.candidates) {
          if (missingSet.has(cand.id) || failedSet.has(cand.id)) continue;
          const rec = workingRecords.get(cand.id);
          purgedRecordIds.push(cand.id);
          if (rec !== undefined) {
            prunedTokens += recordTokenEstimate(rec);
            workingRecords.delete(cand.id);
            diff.push({
              action: "pruned",
              phase: 4,
              recordId: cand.id,
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
              scope: rec.scope,
              summary: `Purged expired operational lesson (expiredAt=${cand.expiresAt})`,
              beforeImportance: rec.importance
            });
          }
        }
      } else {
        expiredPurged = expiredRes.candidates.length;
        for (const cand of expiredRes.candidates) {
          const rec = workingRecords.get(cand.id);
          if (rec !== undefined) {
            prunedTokens += recordTokenEstimate(rec);
            workingRecords.delete(cand.id);
            diff.push({
              action: "pruned",
              phase: 4,
              recordId: cand.id,
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
              scope: rec.scope,
              summary: `[Dry-run] Would purge expired operational lesson (expiredAt=${cand.expiresAt})`,
              beforeImportance: rec.importance
            });
          }
        }
      }

      // 4c: Source-protected event-log compaction when companion MemoryEventLog is present (REAL compactLowValueMemories organ)
      let eventLogCompaction: MemoryCompactionReport | undefined;
      if (options.eventLog !== undefined) {
        eventLogCompaction = compactLowValueMemories(
          options.eventLog,
          {
            decayAgeMs: options.eventLogCompactionDecayAgeMs ?? 14 * 24 * 60 * 60 * 1000,
            maxEvictions: options.maxEvictions ?? 200,
            protectConsolidatedSources: true
          },
          { now: () => startedAt, dryRun }
        );
        eventLogCompacted = eventLogCompaction.evicted.length;
      }

      // 4d: Exact/normalized duplicate pruning within the same scope, kind, and tenancy.
      const duplicateGroups = new Map<string, MemoryRecord[]>();
      const allLiveSuperseded = supersededMemoryIds([...workingRecords.values()]);
      for (const rec of workingRecords.values()) {
        if (isQuarantinedMemoryRecord(rec)) continue;
        const normText = normalizeMemoryDuplicateText(rec.content);
        if (normText.length === 0) continue;
        const groupKey = `${memoryTenancyDuplicateKey(rec)}\0${normText}`;
        const list = duplicateGroups.get(groupKey) ?? [];
        list.push(rec);
        duplicateGroups.set(groupKey, list);
      }

      for (const group of duplicateGroups.values()) {
        if (group.length < 2) continue;
        const ordered = [...group].sort((a, b) => {
          const aSup = allLiveSuperseded.has(a.id) ? 1 : 0;
          const bSup = allLiveSuperseded.has(b.id) ? 1 : 0;
          if (aSup !== bSup) return aSup - bSup;
          const aProt = protectedSources.has(a.id) ? 0 : 1;
          const bProt = protectedSources.has(b.id) ? 0 : 1;
          if (aProt !== bProt) return aProt - bProt;
          if (a.importance !== b.importance) return b.importance - a.importance;
          const aTs = Date.parse(a.updatedAt);
          const bTs = Date.parse(b.updatedAt);
          if (Number.isFinite(aTs) && Number.isFinite(bTs) && aTs !== bTs) return bTs - aTs;
          return a.id < b.id ? -1 : 1;
        });
        const keeper = ordered[0]!;
        for (const dup of ordered.slice(1)) {
          if (protectedSources.has(dup.id)) continue;
          if (!dryRun) {
            const removed = await this.store.delete(dup.id, { actor });
            if (!removed) continue;
            purgedRecordIds.push(dup.id);
          }
          duplicatesPruned += 1;
          prunedTokens += recordTokenEstimate(dup);
          workingRecords.delete(dup.id);
          diff.push({
            action: "pruned",
            phase: 4,
            recordId: dup.id,
            ...(dup.kind !== undefined ? { kind: dup.kind } : {}),
            scope: dup.scope,
            summary: `${dryRun ? "[Dry-run] Would prune" : "Pruned"} duplicate of ${keeper.id}: ${dup.content.slice(0, 100)}`,
            beforeImportance: dup.importance
          });
        }
      }

      const recordsPruned = decayedEvicted + expiredPurged + duplicatesPruned + eventLogCompacted;

      phases.push({
        phase: 4,
        name: "Synaptic Pruning, Compaction & Reversible Receipt",
        status: "completed",
        durationMs: Math.max(0, Date.now() - p4Start),
        tokensUsed: budget.tokensUsed - p4TokensBefore,
        costUsd: Number((budget.costUsd - p4CostBefore).toFixed(6)),
        estimatedTokens: budget.estimatedTokens - p4EstTokensBefore,
        estimatedCostUsd: Number((budget.estimatedCostUsd - p4EstCostBefore).toFixed(6)),
        detail: `Pruned ${recordsPruned} record(s) (decay=${decayedEvicted}, expired=${expiredPurged}, duplicates=${duplicatesPruned}, compacted=${eventLogCompacted}).`
      });

      // Compute exact before/after metrics.
      const afterRecords = dryRun ? [...workingRecords.values()] : await this.listAllRecords(options.scope);
      const afterRecordCount = afterRecords.length;
      const afterTokenEstimate = afterRecords.reduce((sum, r) => sum + recordTokenEstimate(r), 0);

      // Tokens reclaimed from recall context = pruned records + superseded records now withheld from recall + echo noise.
      let supersededTokens = 0;
      for (const id of newlySupersededIds) {
        const rec = beforeAllRecords.find((r) => r.id === id);
        if (rec !== undefined) supersededTokens += recordTokenEstimate(rec);
      }
      const tokensReclaimed = Math.max(
        0,
        prunedTokens + supersededTokens,
        beforeTokenEstimate - afterTokenEstimate
      );

      const finishedAt = clock();
      const finishedMs = Date.parse(finishedAt);
      const durationMs = Number.isFinite(finishedMs) ? Math.max(0, finishedMs - startedMs) : 0;

      const metrics: DreamMetrics = {
        beforeRecordCount,
        afterRecordCount,
        beforeTokenEstimate,
        afterTokenEstimate,
        episodesMerged,
        abstractionsCreated: abstractions.length,
        conflictsDetected: resolvedConflicts.length + flaggedConflicts.length,
        conflictsResolved: resolvedConflicts.length,
        conflictsFlagged: flaggedConflicts.length,
        echoesDemoted: demotedEchoes.length,
        reweightedRecords,
        lessonsSynthesized: lessons.length,
        recordsPruned,
        decayedEvicted,
        expiredPurged,
        duplicatesPruned,
        eventLogCompacted,
        tokensReclaimed,
        tokensUsed: budget.tokensUsed,
        costUsd: budget.costUsd,
        estimatedTokens: budget.estimatedTokens,
        estimatedCostUsd: budget.estimatedCostUsd
      };

      // Build compact DELTA undo payload (only records actually mutated, tombstoned, or purged by this dream).
      let undo: DreamUndoSnapshot | undefined;
      if (!dryRun) {
        const touchedIds = new Set<string>([...updatedRecordIds, ...tombstonedRecordIds, ...purgedRecordIds]);
        const deltaPriorRecords: MemoryRecord[] = [];
        for (const id of touchedIds) {
          const prev = beforeById.get(id);
          if (prev !== undefined) deltaPriorRecords.push(prev);
        }
        const postDreamRecords = await this.listAllRecords(undefined);
        const postDreamStateSha256 = computeRecordsStateSha256(postDreamRecords);
        const postById = new Map<string, MemoryRecord>(postDreamRecords.map((r) => [r.id, r]));
        const updatedRecordAfterSha256: Record<string, string> = {};
        for (const id of updatedRecordIds) {
          const afterRec = postById.get(id);
          if (afterRec !== undefined) updatedRecordAfterSha256[id] = canonicalRecordSha256(afterRec);
        }
        const candidateUndo: DreamUndoSnapshot = {
          capturedAt: startedAt,
          priorStateSha256,
          postDreamStateSha256,
          ...(priorFileSha256 !== undefined ? { priorFileSha256 } : {}),
          ...(storeFilePath !== undefined ? { storeFilePath } : {}),
          priorRecords: deltaPriorRecords,
          addedRecordIds,
          updatedRecordIds: [...updatedRecordIds],
          tombstonedRecordIds,
          purgedRecordIds,
          updatedRecordAfterSha256
        };
        if (Buffer.byteLength(JSON.stringify(candidateUndo), "utf8") <= MAX_DREAM_UNDO_BYTES) {
          undo = candidateUndo;
        }
      }

      const receipt: DreamReceipt = {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId,
        status: dryRun ? "dry_run" : "applied",
        dryRun,
        applied: !dryRun,
        reversible: !dryRun && undo !== undefined,
        trigger: options.trigger ?? "manual",
        ...(options.actorId !== undefined ? { actorId: options.actorId } : {}),
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        startedAt,
        finishedAt,
        durationMs,
        budget: {
          maxCostUsd,
          maxTokens,
          exhausted: budget.exhausted,
          ...(budget.stoppedAtPhase !== undefined ? { stoppedAtPhase: budget.stoppedAtPhase } : {})
        },
        metrics,
        phases,
        abstractions,
        resolvedConflicts,
        flaggedConflicts,
        demotedEchoes,
        lessons,
        diff,
        ...(eventLogConsolidation.length > 0 ? { eventLogConsolidation } : {}),
        ...(eventLogCompaction !== undefined ? { eventLogCompaction } : {}),
        ...(undo !== undefined ? { undo } : {})
      };

      // SC-006 — dry-run preview promises zero mutations: never persist a dry_run receipt to disk/store.
      // If saving the receipt fails, roll back the applied dream changes so the store stays as before the dream.
      if (!dryRun) {
        try {
          await this.receiptStore.save(receipt);
        } catch (saveError) {
          if (undo !== undefined) {
            try {
              await this.applySelectiveUndo(undo, { agentId: options.actorId ?? "omega-memory-dreaming-rollback" });
            } catch {
              // Best-effort undo on receipt-save failure; original save error still propagates.
            }
          }
          throw saveError;
        }
      }
      return receipt;
    } finally {
      await lock.release();
    }
  }

  /**
   * 1-click full restoration of the store to its exact pre-dream state.
   */
  async rollbackDreamCycle(
    dreamId: string,
    options: { readonly now?: () => string; readonly actorId?: string } = {}
  ): Promise<DreamRollbackResult> {
    const receipt = await this.receiptStore.get(dreamId);
    if (receipt === undefined) {
      throw new DreamingError("DREAM_RECEIPT_NOT_FOUND", `Dream receipt "${dreamId}" was not found.`, { dreamId });
    }
    if (receipt.status === "rolled_back") {
      throw new DreamingError("DREAM_ALREADY_ROLLED_BACK", `Dream "${dreamId}" was already rolled back at ${receipt.rolledBackAt ?? "unknown"}.`, { dreamId });
    }
    if (!receipt.reversible || receipt.dryRun || receipt.undo === undefined) {
      throw new DreamingError("DREAM_NOT_REVERSIBLE", `Dream "${dreamId}" is a dry run or has no undo snapshot.`, { dreamId });
    }

    const clock = options.now ?? nowIso;
    const restoredAt = clock();
    const storeFilePath = receipt.undo.storeFilePath ?? this.storeFilePath;
    const lock = await acquireSingleFlightLock(
      this.store,
      `rollback:${dreamId}`,
      storeFilePath,
      this.stateDir,
      DEFAULT_DREAM_LOCK_TTL_MS,
      restoredAt
    );

    try {
      const undo = receipt.undo;

      const rollbackActor = { agentId: options.actorId ?? "omega-memory-dreaming-rollback" };
      const { skippedRecordIds } = await this.applySelectiveUndo(undo, rollbackActor);

      let actualFileSha256: string | undefined;
      if (storeFilePath !== undefined) {
        try {
          const diskBytes = await readFile(storeFilePath);
          actualFileSha256 = sha256Buffer(diskBytes);
        } catch {
          // Store file may not exist yet.
        }
      }

      const restoredRecords = await this.listAllRecords(undefined);
      const actualStateSha256 = computeRecordsStateSha256(restoredRecords);
      const byteExact = skippedRecordIds.length === 0 && actualStateSha256 === undo.priorStateSha256;

      const { undo: _consumedUndo, ...receiptWithoutUndo } = receipt;
      const updatedReceipt: DreamReceipt = {
        ...receiptWithoutUndo,
        status: "rolled_back",
        reversible: false,
        rolledBackAt: restoredAt,
        rollbackSha256: actualStateSha256
      };
      await this.receiptStore.save(updatedReceipt);

      return {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId,
        restored: true,
        byteExact,
        restoredAt,
        restoredRecordCount: restoredRecords.length,
        expectedStateSha256: undo.priorStateSha256,
        actualStateSha256,
        ...(undo.priorFileSha256 !== undefined ? { expectedFileSha256: undo.priorFileSha256 } : {}),
        ...(actualFileSha256 !== undefined ? { actualFileSha256 } : {}),
        ...(skippedRecordIds.length > 0 ? { skippedRecordIds } : {})
      };
    } finally {
      await lock.release();
    }
  }

  private async applySelectiveUndo(
    undo: DreamUndoSnapshot,
    actor: { readonly agentId: string }
  ): Promise<{ readonly skippedRecordIds: readonly string[] }> {
    const skipped: string[] = [];
    const priorById = new Map<string, MemoryRecord>(undo.priorRecords.map((r) => [r.id, r]));

    const restoreUpdated: { readonly id: string; readonly before: MemoryRecord; readonly afterSha256?: string }[] = [];

    // Step 1: Un-park records tombstoned during Phase 4 (skipping any that were erased after the dream),
    // then restore their exact pre-dream fields inside Step 2.
    if (supportsMemoryTombstones(this.store) && undo.tombstonedRecordIds.length > 0) {
      for (const id of undo.tombstonedRecordIds) {
        try {
          const restored = await this.store.restore(id, { allTenants: true, actor });
          if (restored === undefined) {
            skipped.push(id);
          } else {
            const before = priorById.get(id);
            if (before !== undefined) restoreUpdated.push({ id, before });
          }
        } catch {
          skipped.push(id);
        }
      }
    }

    // Step 2: Prepare selective undo patch (delete dream-added, restore untouched dream-updated, restore dream-purged ONLY).
    const addedSet = new Set(undo.addedRecordIds);
    const tombstonedSet = new Set(undo.tombstonedRecordIds);
    const purgedSet = new Set(undo.purgedRecordIds);
    for (const id of undo.updatedRecordIds) {
      if (addedSet.has(id) || tombstonedSet.has(id) || purgedSet.has(id)) continue;
      const before = priorById.get(id);
      if (before === undefined) {
        skipped.push(id);
        continue;
      }
      const afterSha = undo.updatedRecordAfterSha256 !== undefined && Object.hasOwn(undo.updatedRecordAfterSha256, id)
        ? undo.updatedRecordAfterSha256[id]
        : undefined;
      restoreUpdated.push({ id, before, ...(afterSha !== undefined ? { afterSha256: afterSha } : {}) });
    }
    const restorePurged: MemoryRecord[] = [];
    for (const id of undo.purgedRecordIds) {
      const before = priorById.get(id);
      if (before === undefined) {
        skipped.push(id);
        continue;
      }
      restorePurged.push(before);
    }

    const applyLocked = (this.store as unknown as Record<symbol, unknown>)[MEMORY_APPLY_DREAM_ROLLBACK_SYMBOL];
    if (typeof applyLocked === "function") {
      const res = await (applyLocked as (patch: {
        readonly deleteIds: readonly string[];
        readonly restoreUpdated: typeof restoreUpdated;
        readonly restorePurged: readonly MemoryRecord[];
        readonly actor: { readonly agentId: string };
      }) => Promise<{ readonly skippedRecordIds: readonly string[] }>).call(this.store, {
        deleteIds: undo.addedRecordIds,
        restoreUpdated,
        restorePurged,
        actor
      });
      for (const id of res.skippedRecordIds) skipped.push(id);
    } else {
      // Fallback for custom MemoryStore implementations: selective per-record undo only (never wipe unrelated records).
      for (const id of undo.addedRecordIds) {
        try { await this.store.delete(id); } catch { skipped.push(id); }
      }
      const current = await this.listAllRecords(undefined);
      const currById = new Map(current.map((r) => [r.id, r]));
      for (const item of restoreUpdated) {
        const curr = currById.get(item.id);
        if (curr === undefined || (item.afterSha256 !== undefined && canonicalRecordSha256(curr) !== item.afterSha256)) {
          skipped.push(item.id);
          continue;
        }
        await this.store.delete(item.id);
        await this.store.put({
          scope: item.before.scope,
          ...(item.before.kind !== undefined ? { kind: item.before.kind } : {}),
          content: item.before.content,
          tags: [...item.before.tags],
          importance: item.before.importance,
          ...(ownField(item.before, "ownerId") !== undefined ? { ownerId: ownField(item.before, "ownerId")! } : {}),
          ...(ownField(item.before, "orgId") !== undefined ? { orgId: ownField(item.before, "orgId")! } : {}),
          ...(ownField(item.before, "workspaceId") !== undefined ? { workspaceId: ownField(item.before, "workspaceId")! } : {}),
          ...(ownField(item.before, "agentId") !== undefined ? { agentId: ownField(item.before, "agentId")! } : {}),
          ...(ownField(item.before, "sessionId") !== undefined ? { sessionId: ownField(item.before, "sessionId")! } : {}),
          ...(item.before.metadata !== undefined ? { metadata: structuredClone(item.before.metadata) } : {})
        });
      }
      for (const rec of restorePurged) {
        if (currById.has(rec.id)) {
          skipped.push(rec.id);
          continue;
        }
        await this.store.put({
          scope: rec.scope,
          ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
          content: rec.content,
          tags: [...rec.tags],
          importance: rec.importance,
          ...(ownField(rec, "ownerId") !== undefined ? { ownerId: ownField(rec, "ownerId")! } : {}),
          ...(ownField(rec, "orgId") !== undefined ? { orgId: ownField(rec, "orgId")! } : {}),
          ...(ownField(rec, "workspaceId") !== undefined ? { workspaceId: ownField(rec, "workspaceId")! } : {}),
          ...(ownField(rec, "agentId") !== undefined ? { agentId: ownField(rec, "agentId")! } : {}),
          ...(ownField(rec, "sessionId") !== undefined ? { sessionId: ownField(rec, "sessionId")! } : {}),
          ...(rec.metadata !== undefined ? { metadata: structuredClone(rec.metadata) } : {})
        });
      }
    }
    return { skippedRecordIds: [...new Set(skipped)] };
  }

  private async listAllRecords(scope?: MemoryScope): Promise<MemoryRecord[]> {
    try {
      return await this.store.list(scope, { allTenants: true });
    } catch {
      return await this.store.list(scope);
    }
  }

  private async persistNewRecord(
    input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    dryRun: boolean,
    actor: { readonly agentId: string },
    idFactory: (prefix: string, index?: number) => string,
    prefix: string,
    index: number,
    workingRecords: Map<string, MemoryRecord>,
    addedRecordIds: string[]
  ): Promise<string> {
    if (!dryRun) {
      const saved = await this.store.put(input, { actor });
      addedRecordIds.push(saved.id);
      workingRecords.set(saved.id, structuredClone(saved));
      return saved.id;
    }
    const previewId = idFactory(prefix, index);
    const ts = nowIso();
    workingRecords.set(previewId, { ...input, id: previewId, createdAt: ts, updatedAt: ts });
    return previewId;
  }

  private async persistRecordPatch(
    record: MemoryRecord,
    patch: { readonly importance?: number; readonly metadata?: JsonObject; readonly tags?: readonly string[] },
    temporalEnvelope: BitemporalEnvelope | undefined,
    dryRun: boolean,
    actor: { readonly agentId: string },
    workingRecords: Map<string, MemoryRecord>,
    updatedRecordIds: Set<string>
  ): Promise<void> {
    const nextRecord: MemoryRecord = {
      ...record,
      ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {})
    };
    workingRecords.set(record.id, nextRecord);
    if (dryRun) return;

    updatedRecordIds.add(record.id);
    if (supportsUpdate(this.store)) {
      await this.store.update(record.id, patch, { actor });
      if (temporalEnvelope !== undefined && supportsApplyTemporalEnvelope(this.store)) {
        await this.store.applyTemporalEnvelope(record.id, temporalEnvelope, { actor });
      }
      return;
    }
    if (temporalEnvelope !== undefined && supportsApplyTemporalEnvelope(this.store)) {
      await this.store.applyTemporalEnvelope(record.id, temporalEnvelope, { actor });
    }
  }
}

/** Convenience functional entry point to run one Dream cycle on a {@link MemoryStore}. */
export async function runDreamCycle(
  store: MemoryStore,
  options: DreamCycleOptions & { readonly receiptStore?: DreamReceiptStore } = {}
): Promise<DreamReceipt> {
  const engine = new DreamingEngine({
    store,
    ...(options.receiptStore !== undefined ? { receiptStore: options.receiptStore } : {}),
    ...(options.storeFilePath !== undefined ? { storeFilePath: options.storeFilePath } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {})
  });
  return engine.runDreamCycle(options);
}

/** Convenience functional entry point to roll back a dream cycle by id. */
export async function rollbackDreamCycle(
  store: MemoryStore,
  dreamId: string,
  options: {
    readonly receiptStore?: DreamReceiptStore;
    readonly storeFilePath?: string;
    readonly stateDir?: string;
    readonly now?: () => string;
    readonly actorId?: string;
  } = {}
): Promise<DreamRollbackResult> {
  const engine = new DreamingEngine({
    store,
    ...(options.receiptStore !== undefined ? { receiptStore: options.receiptStore } : {}),
    ...(options.storeFilePath !== undefined ? { storeFilePath: options.storeFilePath } : {}),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {})
  });
  return engine.rollbackDreamCycle(dreamId, options);
}
