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

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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

/** In-memory receipt store (default when no file path is provided). */
export class InMemoryDreamReceiptStore implements DreamReceiptStore {
  private readonly receipts = new Map<string, DreamReceipt>();
  private readonly order: string[] = [];

  async save(receipt: DreamReceipt): Promise<void> {
    if (!this.receipts.has(receipt.dreamId)) {
      this.order.push(receipt.dreamId);
    }
    this.receipts.set(receipt.dreamId, structuredClone(receipt));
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
}

/** Atomic JSON file-backed receipt store so dream history & rollbacks survive restarts. */
export class FileDreamReceiptStore implements DreamReceiptStore {
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  private async readAll(): Promise<DreamReceipt[]> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { readonly receipts?: unknown };
      if (!Array.isArray(parsed.receipts)) return [];
      return parsed.receipts as DreamReceipt[];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeAll(receipts: readonly DreamReceipt[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const body = JSON.stringify(
      { protocol: OMEGA_MEMORY_DREAMING_PROTOCOL, receipts },
      null,
      2
    );
    await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
  }

  async save(receipt: DreamReceipt): Promise<void> {
    const all = await this.readAll();
    const index = all.findIndex((item) => item.dreamId === receipt.dreamId);
    if (index >= 0) {
      all[index] = receipt;
    } else {
      all.push(receipt);
    }
    await this.writeAll(all);
  }

  async get(dreamId: string): Promise<DreamReceipt | undefined> {
    const all = await this.readAll();
    return all.find((item) => item.dreamId === dreamId);
  }

  async list(limit = 50): Promise<readonly DreamReceipt[]> {
    const all = await this.readAll();
    return [...all].reverse().slice(0, Math.max(0, limit));
  }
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

      let priorBundle: MemorySnapshotBundle | undefined;
      let priorFileSha256: string | undefined;
      let priorFileBytesBase64: string | undefined;
      if (!dryRun) {
        // Read exact pre-dream disk bytes BEFORE exportSnapshot appends a snapshot.create operation.
        if (storeFilePath !== undefined) {
          try {
            const bytes = await readFile(storeFilePath);
            priorFileSha256 = sha256Buffer(bytes);
            priorFileBytesBase64 = bytes.toString("base64");
          } catch {
            // File may not exist yet if store has not written to disk.
          }
        }
        if (supportsSnapshots(this.store)) {
          priorBundle = await this.store.exportSnapshot({
            label: `pre-dream:${dreamId}`,
            includeOperations: false
          });
        }
      }

      const priorRecordsFull = dryRun ? [] : (await this.listAllRecords(undefined)).map((r) => structuredClone(r));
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
          const mergedTags = [...new Set([...proposal.semanticSummary.tags, "dream-consolidated"])].sort();
          const newRecordInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: lead.scope,
            kind: "semantic",
            content: summaryContent,
            tags: mergedTags,
            importance: clamp01(Math.max(proposal.semanticSummary.importance, 0.65)),
            ...(lead.ownerId !== undefined ? { ownerId: lead.ownerId } : {}),
            ...(lead.orgId !== undefined ? { orgId: lead.orgId } : {}),
            ...(lead.workspaceId !== undefined ? { workspaceId: lead.workspaceId } : {}),
            ...(lead.agentId !== undefined ? { agentId: lead.agentId } : {}),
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

          let savedId: string;
          if (!dryRun) {
            const saved = await this.store.put(newRecordInput, { actor });
            savedId = saved.id;
            addedRecordIds.push(saved.id);
            workingRecords.set(saved.id, structuredClone(saved));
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

      for (const tenantKey of [...recordsByTenant.keys()].sort()) {
        if (p2Capped) break;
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
        for (const record of activeRecords) {
          const extracted = extractFactKey(record) ?? extractHeuristicClaim(record);
          if (extracted === undefined) continue;
          const bucket = byClaimKey.get(extracted.key) ?? [];
          bucket.push({ record, value: extracted.value });
          byClaimKey.set(extracted.key, bucket);
        }

        const detectedPairMeta = new Map<string, { readonly subject: string; readonly reason: string; readonly explicitSupersession?: boolean; readonly winnerId?: string; readonly loserId?: string }>();
        for (const plain of detectPlainLanguageContradictions(activeRecords)) {
          const pairKey = [plain.older.id, plain.newer.id].sort().join(":");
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
        }
        for (const [claimKey, entries] of byClaimKey) {
          if (entries.length < 2) continue;
          const sortedEntries = [...entries].sort(
            (a, b) => Date.parse(a.record.updatedAt) - Date.parse(b.record.updatedAt) || (a.record.id < b.record.id ? -1 : 1)
          );
          for (let i = 0; i < sortedEntries.length; i += 1) {
            for (let j = i + 1; j < sortedEntries.length; j += 1) {
              const a = sortedEntries[i]!;
              const b = sortedEntries[j]!;
              if (a.value === b.value) continue;
              const pairKey = [a.record.id, b.record.id].sort().join(":");
              if (detectedPairMeta.has(pairKey)) continue;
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
            }
          }
        }

        // Call our REAL reconcileMemory organ for contradiction resolution & homeostasis re-weighting.
        const recon = reconcileMemory(activeRecords, {
          now: startedAt,
          signals: combinedSignals,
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
            const lead = prefRecords[0]!;
            const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
              scope: lead.scope,
              kind: "preference",
              content,
              tags: ["dream-lesson", "cross-session", "preference-profile"],
              importance: 0.8,
              ...(lead.ownerId !== undefined ? { ownerId: lead.ownerId } : {}),
              ...(lead.orgId !== undefined ? { orgId: lead.orgId } : {}),
              ...(lead.workspaceId !== undefined ? { workspaceId: lead.workspaceId } : {}),
              ...(lead.agentId !== undefined ? { agentId: lead.agentId } : {}),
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
            const savedId = await this.persistNewRecord(
              lessonInput,
              dryRun,
              actor,
              idFactory,
              "dream_les",
              lessonCounter++,
              workingRecords,
              addedRecordIds
            );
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
              scope: lead.scope,
              summary: `Synthesized cross-session preference profile (${prefSessions.length} sessions)`,
              afterImportance: 0.8,
              consolidatedFrom: prefSourceIds
            });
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
          // Never promote unresolved contradicting facts into a merged procedural lesson.
          const members = rawMembers.filter((record) => {
            if (contestedRecordIds.has(record.id)) return false;
            try {
              const env = readBitemporalEnvelope(record.metadata);
              if (env?.supersededBy !== undefined || env?.invalidatedAt !== undefined) return false;
            } catch {
              // ignore malformed envelope
            }
            return true;
          });
          if (members.length < 2) continue;
          const plainContradictions = detectPlainLanguageContradictions(members);
          if (plainContradictions.some((finding) => finding.kind === "contradiction")) {
            continue;
          }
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
          const importance = clamp01(
            Math.max(0.7, members.reduce((sum, r) => sum + r.importance, 0) / members.length + 0.05)
          );
          const lessonInput: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> = {
            scope: lead.scope,
            kind: lessonKind,
            content,
            tags: [...new Set(["dream-lesson", "cross-session", topic])].sort(),
            importance: Number(importance.toFixed(4)),
            ...(lead.ownerId !== undefined ? { ownerId: lead.ownerId } : {}),
            ...(lead.orgId !== undefined ? { orgId: lead.orgId } : {}),
            ...(lead.workspaceId !== undefined ? { workspaceId: lead.workspaceId } : {}),
            ...(lead.agentId !== undefined ? { agentId: lead.agentId } : {}),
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

          const savedId = await this.persistNewRecord(
            lessonInput,
            dryRun,
            actor,
            idFactory,
            "dream_les",
            lessonCounter++,
            workingRecords,
            addedRecordIds
          );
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

      const undo: DreamUndoSnapshot | undefined = dryRun
        ? undefined
        : {
            capturedAt: startedAt,
            priorStateSha256,
            ...(priorFileSha256 !== undefined ? { priorFileSha256 } : {}),
            ...(priorFileBytesBase64 !== undefined ? { priorFileBytesBase64 } : {}),
            ...(storeFilePath !== undefined ? { storeFilePath } : {}),
            ...(priorBundle !== undefined ? { priorBundle } : {}),
            priorRecords: priorRecordsFull,
            addedRecordIds,
            updatedRecordIds: [...updatedRecordIds],
            tombstonedRecordIds,
            purgedRecordIds
          };

      const receipt: DreamReceipt = {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        dreamId,
        status: dryRun ? "dry_run" : "applied",
        dryRun,
        applied: !dryRun,
        reversible: !dryRun,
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
      if (!dryRun) {
        await this.receiptStore.save(receipt);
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

      // Step 1: Un-park any records tombstoned during Phase 4 so snapshot restore is never blocked by parked ids.
      const rollbackActor = { agentId: options.actorId ?? "omega-memory-dreaming-rollback" };
      if (supportsMemoryTombstones(this.store) && undo.tombstonedRecordIds.length > 0) {
        for (const id of undo.tombstonedRecordIds) {
          await this.store.restore(id, { allTenants: true, actor: rollbackActor });
        }
      }

      // Step 2: Restore exact pre-dream snapshot without replacing the audit operation log
      // (embedding operations inside repeated restore snapshots caused O(2^N) receipt blowup).
      if (supportsSnapshots(this.store) && undo.priorBundle !== undefined) {
        await this.store.restoreSnapshot(undo.priorBundle, {
          replaceOperations: false,
          allowErased: true,
          actor: rollbackActor
        });
      } else {
        // Fallback for custom MemoryStore implementations without snapshot support.
        const current = await this.listAllRecords(undefined);
        const priorById = new Map(undo.priorRecords.map((r) => [r.id, r]));
        for (const rec of current) {
          await this.store.delete(rec.id);
        }
        for (const rec of priorById.values()) {
          await this.store.put({
            scope: rec.scope,
            ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
            content: rec.content,
            tags: [...rec.tags],
            importance: rec.importance,
            ...(rec.ownerId !== undefined ? { ownerId: rec.ownerId } : {}),
            ...(rec.orgId !== undefined ? { orgId: rec.orgId } : {}),
            ...(rec.workspaceId !== undefined ? { workspaceId: rec.workspaceId } : {}),
            ...(rec.agentId !== undefined ? { agentId: rec.agentId } : {}),
            ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
            ...(rec.metadata !== undefined ? { metadata: structuredClone(rec.metadata) } : {})
          });
        }
      }

      // Step 3: For FileMemoryStore, restore exact pre-dream file bytes when captured for byte-exact restoration.
      let actualFileSha256: string | undefined;
      if (storeFilePath !== undefined && undo.priorFileBytesBase64 !== undefined) {
        const expectedBytes = Buffer.from(undo.priorFileBytesBase64, "base64");
        const tmpFile = `${storeFilePath}.rollback.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmpFile, expectedBytes, { mode: 0o600 });
        await rename(tmpFile, storeFilePath);
        const diskBytes = await readFile(storeFilePath);
        actualFileSha256 = sha256Buffer(diskBytes);
      }

      const restoredRecords = await this.listAllRecords(undefined);
      const actualStateSha256 = computeRecordsStateSha256(restoredRecords);
      const recordsMatch = actualStateSha256 === undo.priorStateSha256;
      const fileMatch =
        undo.priorFileSha256 === undefined || actualFileSha256 === undo.priorFileSha256;
      const byteExact = recordsMatch && fileMatch;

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
        ...(actualFileSha256 !== undefined ? { actualFileSha256 } : {})
      };
    } finally {
      await lock.release();
    }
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
