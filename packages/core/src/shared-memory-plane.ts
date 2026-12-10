/**
 * shared-memory-plane.ts
 *
 * Protocol: `omega-shared-memory-plane/v0`.
 *
 * SHARED MULTI-LAYER MEMORY PLANE — the concurrency-safe shared memory organ
 * for an AgentSociety. Composes (does NOT reimplement) the real LayeredMemory
 * primitives (memory-layers.ts) to add the one thing the base write() lacks:
 * a VERSIONED CONCURRENCY LADDER so multiple agents can write safely.
 *
 * WHAT IS REUSED VERBATIM:
 *   - LayeredMemory.retrieve(query, ctx, k) — permission-gated cascade.
 *   - LayeredMemory.write(item, ctx, scope) — fail-closed scope fence.
 *   - LayeredMemory.promote(recordId, from, to, ctx, metadata) — evidence-gated,
 *     returns PromoteRollbackRef.
 *   - LayeredMemory.rollback(refId) — exact-state restore.
 *   - LayeredMemoryPolicy.scopes/societyId/tenantId — cross-society +
 *     cross-tenant fail-closed isolation already proven in memory-layers.ts.
 *   - CollectiveEvidenceGate (collective-knowledge.ts) — injected promotionGate.
 *
 * WHAT IS GENUINELY NEW — the concurrency layer:
 *   Each shared/society-scope record is wrapped with provenance:
 *     { version: int, writerAgentId: string, logicalClock: number }
 *   The ladder exposed on top of the existing write():
 *
 *   appendShared(item, ctx, scope?)
 *     Append-only, always-safe, the DEFAULT. Delegates to LayeredMemory.write.
 *     Version is a monotonic integer minted by the plane's internal counter.
 *
 *   casReplace(recordId, expectedVersion, item, ctx)
 *     Compare-and-set. Reads the current version of the record; if it has
 *     moved past expectedVersion, FAILS CLOSED with a stale-version reason.
 *     Otherwise writes a bumped version inside the injected persistence
 *     transaction (or the plane-local transaction when persistence is absent).
 *
 *   ownerOverwrite(recordId, item, ctx)
 *     Full rewrite, gated to a single designated owner agentId supplied at
 *     plane-creation time. FAIL-CLOSED for any other agentId.
 *
 * DEFAULT CONFLICT POLICY: append-only-wins (NEVER silent last-writer-wins).
 *   LWW-by-logicalClock and CRDT-merge are INJECTED strategies, never default.
 *
 * CROSS-SCOPE VISIBILITY: TURN-SCOPED / eventual. A write by agent A becomes
 *   visible to agent B at B's next turn boundary, never mid-turn. This keeps
 *   replay deterministic. Durable planes replay the full backend + version
 *   snapshot before each serialized operation.
 *
 * DETERMINISM: clock (logical) and idGen are injected. Identical operations with
 *   the same injected clock+idGen produce toEqual plane state.
 *
 * DEFAULT-OFF: nothing in framework.ts runAgent constructs a SharedMemoryPlane.
 *   Opt in via createSharedMemoryPlane().
 *
 * exactOptionalPropertyTypes + noUncheckedIndexedAccess ON throughout.
 */

import {
  LayeredMemory,
  type AgentMemoryContext,
  type LayeredMemoryHit,
  type LayeredMemoryPolicy,
  type MemoryLayer,
  type PromoteRollbackRef,
  type PromoteResult
} from "./memory-layers.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  BrainMemoryBackend,
  type BrainMemoryOptions,
  type BrainMemoryState
} from "./brain-memory.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";
import type { MemoryBackendItem } from "@omega/memory/machinery";
import type { AgentSociety } from "./agent-communication.js";
import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SHARED_MEMORY_PLANE_PROTOCOL =
  "omega-shared-memory-plane/v0" as const;

// ---------------------------------------------------------------------------
// Provenance stamp — the version envelope wrapping each shared/society record
// ---------------------------------------------------------------------------

/**
 * The provenance header embedded in every shared/society-scope record's
 * metadata. Logical clocks (not wall-clock) are used for version ordering.
 */
export interface MemoryRecordProvenance {
  /** Monotonic integer version. Bumped on each successful write to this recordId. */
  readonly version: number;
  /** The agentId that minted this version. */
  readonly writerAgentId: string;
  /**
   * Logical clock value at write time (injected, not wall-clock).
   * Used for LWW tie-breaking when an LWW strategy is injected.
   */
  readonly logicalClock: number;
}

// ---------------------------------------------------------------------------
// Conflict policy
// ---------------------------------------------------------------------------

/**
 * The default and the only built-in strategy: append-only-wins.
 * Never silent last-writer-wins — that is NOT the default.
 *
 * LWW and CRDT strategies are INJECTED via SharedMemoryPlaneOptions.conflictPolicy.
 * They receive the existing provenance and the incoming item and return a resolution.
 */
export type ConflictPolicyKind = "append-only-wins" | "lww-logical-clock" | "crdt-merge";

/**
 * An injected conflict-resolution strategy. Receives the existing provenance and
 * the incoming item; returns an approved item (possibly merged) or `undefined` to
 * reject the write (let it fail-closed).
 *
 * NEVER default — must be explicitly injected to deviate from append-only-wins.
 */
export type ConflictResolver = (
  existingProvenance: MemoryRecordProvenance,
  incomingItem: MemoryBackendItem,
  incomingProvenance: Omit<MemoryRecordProvenance, "version">
) => MemoryBackendItem | undefined;

// ---------------------------------------------------------------------------
// appendShared result
// ---------------------------------------------------------------------------

/**
 * Receipt returned by appendShared() / casReplace() / ownerOverwrite().
 * Carries the plane scope, backend id, and provenance so callers can use
 * the recordId for a future casReplace / promote call.
 */
export interface SharedWriteReceipt {
  readonly protocol: typeof OMEGA_SHARED_MEMORY_PLANE_PROTOCOL;
  readonly op: "append" | "cas" | "overwrite";
  readonly scope: MemoryLayer;
  /**
   * The backend-minted id of the stored record.
   * Use as `recordId` in casReplace / ownerOverwrite / plane.promote().
   */
  readonly id: string;
  readonly provenance: MemoryRecordProvenance;
}

/** Receipt for a member-bound private write. Private records are not CAS-addressable. */
export interface PrivateMemoryWriteReceipt {
  readonly protocol: typeof OMEGA_SHARED_MEMORY_PLANE_PROTOCOL;
  readonly op: "private";
  readonly scope: "private";
  readonly id: string;
}

// ---------------------------------------------------------------------------
// CAS failure
// ---------------------------------------------------------------------------

/**
 * Returned by casReplace() when the stored version has moved past the expected
 * version. FAIL-CLOSED: the write is NOT applied; callers must re-read and retry.
 */
export interface CasConflict {
  readonly protocol: typeof OMEGA_SHARED_MEMORY_PLANE_PROTOCOL;
  readonly op: "cas";
  readonly conflict: true;
  /** Why the CAS failed. */
  readonly reason: "stale-version";
  /** The expected version the caller supplied. */
  readonly expectedVersion: number;
  /** The actual current version stored in the plane. */
  readonly actualVersion: number;
  readonly recordId: string;
}

export type CasResult = SharedWriteReceipt | CasConflict;

// ---------------------------------------------------------------------------
// Per-agent handle
// ---------------------------------------------------------------------------

/**
 * The thin per-agent handle returned by planeFor(agentId).
 * The SocietyRuntime hands one of these to each member; the member
 * calls recall/remember/propose without interacting with the plane directly.
 */
export interface AgentMemoryHandle {
  /**
   * Cascade recall across private + society + shared scopes (permission-gated).
   * Returns the top-k ranked hits.
   */
  recall(query: string, k?: number): Promise<LayeredMemoryHit[]>;
  /**
   * Append-only write to the shared scope (default) — always-safe.
   * Delegates to appendShared().
   */
  remember(
    item: MemoryBackendItem,
    scope?: MemoryLayer
  ): Promise<SharedWriteReceipt>;
  /** Store a private record owned by this bound member. */
  rememberPrivate(item: MemoryBackendItem): Promise<PrivateMemoryWriteReceipt>;
  /**
   * Propose a promotion from the agent's private scope into the society scope.
   * Delegates to plane.promote(recordId, "private", "society", ctx).
   */
  propose(recordId: string): Promise<PromoteResult>;
}

// ---------------------------------------------------------------------------
// SharedMemoryPlane options
// ---------------------------------------------------------------------------

export interface SharedMemoryPlaneOptions {
  /**
   * The AgentSociety this plane is bound to.
   * policy.societyId MUST equal society.id; the plane enforces this.
   */
  readonly society: AgentSociety;

  /**
   * The LayeredMemoryPolicy for the plane's internal LayeredMemory.
   * Must have societyId === society.id and tenantId set for cross-tenant isolation.
   * Scopes must include at least "shared" and "society" with read+write.
   */
  readonly policy: LayeredMemoryPolicy;

  /**
   * The evidence gate forwarded to LayeredMemory as the promotionGate.
   * When omitted, promote() is DENIED (fail-closed) — the LayeredMemory default.
   */
  readonly promotionGate?: CollectiveEvidenceGate;

  /**
   * Injected conflict policy. ONLY append-only-wins is built-in and is the default.
   * Pass an explicit resolver to opt into LWW or CRDT behavior.
   * NEVER constructed by default — opt-in only.
   */
  readonly conflictPolicy?: ConflictResolver;

  /**
   * Backend options (clock `now`, similarity, weights, tau, decay) forwarded
   * verbatim to every scope backend in the underlying LayeredMemory.
   * Inject a deterministic `now` for test reproducibility.
   */
  readonly backend?: BrainMemoryOptions;

  /**
   * Injected logical clock. Returns a monotonically increasing integer.
   * Used for provenance timestamping and LWW-strategy tie-breaking.
   * Default: a counter starting at 0 (deterministic for tests when seeded).
   */
  readonly clock?: () => number;

  /**
   * Injected id generator. Returns a unique string id.
   * Default: uses `crypto.randomUUID()` — deterministic only when injected.
   */
  readonly idGen?: (prefix: string) => string;

  /**
   * The designated owner agentId for ownerOverwrite(). Only this agent may
   * call ownerOverwrite(); any other agentId receives a fail-closed error.
   * When omitted, ownerOverwrite() is denied for everyone.
   */
  readonly ownerAgentId?: string;

  /** Optional durable snapshot transaction store. Absent preserves the in-memory behavior. */
  readonly persistence?: SharedMemoryPlanePersistence;
}

export type SharedMemoryPlaneErrorCode =
  | "tenant_scope_required"
  | "scope_mismatch"
  | "unauthorized_member"
  | "persistence_corrupt"
  | "persistence_load_failed"
  | "persistence_write_failed"
  | "plane_quarantined"
  | "unsupported_persistent_operation";

/** Typed fail-closed error surfaced by durable or authority boundaries. */
export class SharedMemoryPlaneError extends Error {
  readonly code: SharedMemoryPlaneErrorCode;
  readonly tenantId: string | undefined;
  readonly societyId: string | undefined;
  readonly recordId: string | undefined;

  constructor(
    code: SharedMemoryPlaneErrorCode,
    message: string,
    context: { readonly tenantId?: string; readonly societyId?: string; readonly recordId?: string } = {}
  ) {
    super(message);
    this.name = "SharedMemoryPlaneError";
    this.code = code;
    this.tenantId = ownField(context, "tenantId");
    this.societyId = ownField(context, "societyId");
    this.recordId = context.recordId;
  }
}

export interface SharedMemoryPlaneScopeKey {
  readonly tenantId: string;
  readonly societyId: string;
}

export interface SharedMemoryPlaneTransactionKey extends SharedMemoryPlaneScopeKey {
  readonly recordId: string;
}

export interface SharedMemoryPlaneSnapshot {
  readonly protocol: "omega-shared-memory-plane-snapshot/v0";
  readonly tenantId: string;
  readonly societyId: string;
  readonly versionCounter: number;
  readonly versions: readonly {
    readonly recordId: string;
    readonly currentVersion: number;
    readonly provenance: MemoryRecordProvenance;
    readonly scope: "shared" | "society";
  }[];
  /** Present on new snapshots; omitted legacy snapshots are valid only with an empty private scope. */
  readonly privateOwners?: readonly {
    readonly recordId: string;
    readonly ownerAgentId: string;
  }[];
  /** Per-member private backends keep private recall and association writes isolated. */
  readonly privateScopes?: readonly {
    readonly ownerAgentId: string;
    readonly state: BrainMemoryState;
  }[];
  readonly scopes: Partial<Record<MemoryLayer, BrainMemoryState>>;
}

/** Persistence owns a tenant + society snapshot critical section across instances. */
export interface SharedMemoryPlanePersistence {
  runExclusive<T>(key: SharedMemoryPlaneScopeKey, operation: () => Promise<T>): Promise<T>;
  load(key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined>;
  /** Atomically replace the prior snapshot, or throw without changing it. */
  save(key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void>;
}

const sharedMemoryPersistenceLocks = new Map<string, Promise<void>>();
const FILE_LOCK_TIMEOUT_MS = 10_000;
const FILE_LOCK_STALE_MS = 30_000;

/** In-memory durable-store contract implementation for composition tests. */
export class InMemorySharedMemoryPlanePersistence implements SharedMemoryPlanePersistence {
  private readonly snapshots = new Map<string, SharedMemoryPlaneSnapshot>();

  runExclusive<T>(key: SharedMemoryPlaneScopeKey, operation: () => Promise<T>): Promise<T> {
    return enqueueExclusive(sharedMemoryPersistenceLocks, `memory:${scopeStorageKey(key)}`, operation);
  }

  async load(key: SharedMemoryPlaneScopeKey): Promise<SharedMemoryPlaneSnapshot | undefined> {
    const snapshot = this.snapshots.get(scopeStorageKey(key));
    return snapshot === undefined ? undefined : cloneSnapshot(snapshot);
  }

  async save(key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
    assertSnapshotScope(snapshot, key);
    this.snapshots.set(scopeStorageKey(key), cloneSnapshot(snapshot));
  }
}

/** Atomic file snapshots keyed by hashes of tenant + society (never raw tenant path components). */
export class FileSharedMemoryPlanePersistence implements SharedMemoryPlanePersistence {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  runExclusive<T>(key: SharedMemoryPlaneScopeKey, operation: () => Promise<T>): Promise<T> {
    const filePath = this.filePath(key);
    return enqueueExclusive(
      sharedMemoryPersistenceLocks,
      `file:${filePath}`,
      () => this.withFileLock(filePath, operation)
    );
  }

  async load(key: SharedMemoryPlaneScopeKey): Promise<unknown | undefined> {
    const filePath = this.filePath(key);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) return undefined;
      throw error;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new SharedMemoryPlaneError(
        "persistence_corrupt",
        `SharedMemoryPlane: durable snapshot for society "${key.societyId}" is corrupt and was quarantined.`,
        key
      );
    }
  }

  async save(key: SharedMemoryPlaneScopeKey, snapshot: SharedMemoryPlaneSnapshot): Promise<void> {
    assertSnapshotScope(snapshot, key);
    await mkdir(this.rootDir, { recursive: true });
    const filePath = this.filePath(key);
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, filePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private filePath(key: SharedMemoryPlaneScopeKey): string {
    const digest = createHash("sha256")
      .update(key.tenantId)
      .update("\0")
      .update(key.societyId)
      .digest("hex");
    return `${this.rootDir}/${digest}.json`;
  }

  private async withFileLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
    await mkdir(this.rootDir, { recursive: true });
    const lockPath = `${filePath}.lock`;
    const ownerPath = `${lockPath}/owner.json`;
    const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
    let attempt = 0;

    while (true) {
      let acquired = false;
      try {
        await mkdir(lockPath);
        acquired = true;
        await writeFile(ownerPath, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
        break;
      } catch (error) {
        if (acquired) await rm(lockPath, { recursive: true, force: true });
        if (!isNodeErrorCode(error, "EEXIST")) throw error;
        if (await clearStaleFileLock(lockPath, ownerPath)) continue;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring shared-memory snapshot lock for "${filePath}".`);
        }
        await sleep(Math.min(10 + attempt * 10, 100));
        attempt += 1;
      }
    }

    try {
      return await operation();
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Internal version registry
// ---------------------------------------------------------------------------

/**
 * The plane maintains a per-recordId version registry. Durable instances save
 * and replay it with the complete backend state under the persistence lock.
 */
interface VersionEntry {
  currentVersion: number;
  provenance: MemoryRecordProvenance;
  scope: "shared" | "society";
}

interface PromotionRollbackState {
  readonly fromScope: MemoryLayer;
  readonly toScope: MemoryLayer;
  readonly promotedRecordIds: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// SharedMemoryPlane
// ---------------------------------------------------------------------------

/**
 * The shared multi-layer memory plane for an AgentSociety.
 *
 * Constructs ONE LayeredMemory whose policy.societyId === society.id and
 * policy.tenantId matches the society's tenant so every society-scope read
 * is fail-closed for outsiders (mismatched societyId/tenantId denied by the
 * underlying LayeredMemory permission check).
 *
 * Adds the concurrency ladder (appendShared / casReplace / ownerOverwrite)
 * on top of the base write() while keeping retrieve / promote / rollback EXACTLY.
 */
export class SharedMemoryPlane {
  readonly protocol = OMEGA_SHARED_MEMORY_PLANE_PROTOCOL;
  private readonly layered: LayeredMemory;
  private versionCounter = 0;
  private readonly versionMap = new Map<string, VersionEntry>();
  private readonly privateOwners = new Map<string, string>();
  private readonly privateBackends = new Map<string, BrainMemoryBackend>();
  private readonly promotionRollbacks = new Map<string, PromotionRollbackState>();
  private readonly privateBackendOptions: BrainMemoryOptions;
  private readonly clock: () => number;
  private readonly idGen: (prefix: string) => string;
  private readonly ownerAgentId: string | undefined;
  private readonly conflictPolicy: ConflictResolver | undefined;
  private readonly society: AgentSociety;
  private readonly policy: LayeredMemoryPolicy;
  private readonly tenantId: string;
  private readonly persistence: SharedMemoryPlanePersistence | undefined;
  private readonly localLockKey = `plane:${randomUUID()}`;
  private quarantineError: SharedMemoryPlaneError | undefined;

  constructor(options: SharedMemoryPlaneOptions) {
    this.society = options.society;

    if (ownField(options.policy, "societyId") !== options.society.id) { // the policy's own ids (P-POLL PP-55)
      throw new Error(
        `SharedMemoryPlane: policy.societyId "${ownField(options.policy, "societyId")}" ` +
          `does not match society.id "${options.society.id}". ` +
          `Cross-society isolation requires an exact match.`
      );
    }
    const tenantId = ownField(options.policy, "tenantId")?.trim();
    if (tenantId === undefined || tenantId.length === 0) {
      throw new SharedMemoryPlaneError(
        "tenant_scope_required",
        "SharedMemoryPlane: policy.tenantId is required for shared Society memory.",
        { societyId: options.society.id }
      );
    }
    this.tenantId = tenantId;
    this.policy = Object.freeze({
      ...options.policy,
      societyId: options.society.id,
      tenantId,
      scopes: Object.freeze({ ...options.policy.scopes })
    });

    this.layered = new LayeredMemory(this.policy, {
      ...(options.backend !== undefined ? { backend: options.backend } : {}),
      ...(options.promotionGate !== undefined
        ? { promotionGate: options.promotionGate }
        : {})
    });
    this.privateBackendOptions = options.backend ?? {};

    this.clock = options.clock ?? (() => this.versionCounter);
    this.idGen =
      options.idGen ??
      ((prefix: string) => `${prefix}_${randomUUID()}`);

    this.ownerAgentId = options.ownerAgentId;
    this.conflictPolicy = options.conflictPolicy;
    this.persistence = options.persistence;
  }

  // ---------------------------------------------------------------------------
  // retrieve — EXACT passthrough to LayeredMemory (no version wrapping needed)
  // ---------------------------------------------------------------------------

  /**
   * Permission-gated cascade retrieve. Delegates EXACTLY to LayeredMemory.retrieve.
   * Returns LayeredMemoryHit[] with sourceScope tagged. FAIL-CLOSED for denied scopes.
   */
  async retrieve(
    query: string,
    agentCtx: AgentMemoryContext,
    k = 10
  ): Promise<LayeredMemoryHit[]> {
    // Reads deny without touching persistence, which avoids both data and
    // durable-store existence side channels for foreign callers.
    if (!this.isMember(agentCtx.agentId) ||
      ownField(agentCtx, "societyId") !== this.society.id || // the caller's own society and tenant: an inherited one passes no fence
      ownField(agentCtx, "tenantId") !== this.tenantId) {
      return [];
    }
    const trusted: AgentMemoryContext = {
      agentId: agentCtx.agentId,
      societyId: this.society.id,
      tenantId: this.tenantId
    };
    return this.transaction("__recall__", async () => {
      const sharedHits = await this.layered.retrieve(query, trusted, k);
      const privateBackend = this.privateBackends.get(trusted.agentId);
      const privateHits = this.policy.scopes.private?.read === true && privateBackend !== undefined
        ? (await privateBackend.retrieve(query, k)).map((hit) => ({ ...hit, sourceScope: "private" as const }))
        : [];
      const hits = [...sharedHits, ...privateHits];
      hits.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });
      return {
        value: hits.slice(0, k),
        // Retrieval can strengthen co-retrieved association edges.
        commit: true
      };
    });
  }

  // ---------------------------------------------------------------------------
  // promote — governed member-private staging into LayeredMemory
  // ---------------------------------------------------------------------------

  /**
   * Governed promotion between scopes. Member-private state is staged only for
   * the serialized promotion call; other members can never query that backend.
   * Returns PromoteResult with PromoteRollbackRef when approved.
   * FAIL-CLOSED if no promotionGate was injected.
   */
  async promote(
    recordId: string,
    fromScope: MemoryLayer,
    toScope: MemoryLayer,
    agentCtx: AgentMemoryContext,
    metadata?: JsonObject
  ): Promise<PromoteResult> {
    const trusted = this.trustedContext(agentCtx, `promote memory to ${toScope}`);
    if (fromScope === "private" && this.privateOwners.get(recordId) !== trusted.agentId) {
      return {
        promoted: false,
        reason: `Record "${recordId}" not found in scope "private".`
      };
    }
    if (this.persistence !== undefined) {
      throw new SharedMemoryPlaneError(
        "unsupported_persistent_operation",
        "SharedMemoryPlane: durable promotion rollback refs are not supported by the managed persistence slice.",
        this.scopeContext(recordId)
      );
    }
    if (fromScope === "private") {
      return this.transaction(recordId, async () => {
        const privateBackend = this.privateBackends.get(trusted.agentId);
        const stagingBackend = this.layered.scopeBackend("private");
        if (privateBackend === undefined || stagingBackend === undefined) {
          return {
            value: { promoted: false, reason: `Record "${recordId}" not found in scope "private".` },
            commit: false
          };
        }
        stagingBackend.importState(privateBackend.exportState());
        try {
          const result = await this.layered.promote(recordId, fromScope, toScope, trusted, metadata);
          this.trackPromotion(result);
          return { value: result, commit: result.promoted };
        } finally {
          stagingBackend.importState(emptyBrainState());
        }
      });
    }
    return this.transaction(recordId, async () => {
      const result = await this.layered.promote(recordId, fromScope, toScope, trusted, metadata);
      this.trackPromotion(result);
      return { value: result, commit: result.promoted };
    });
  }

  // ---------------------------------------------------------------------------
  // rollback — EXACT passthrough to LayeredMemory
  // ---------------------------------------------------------------------------

  /** Remove the promoted record while preserving writes committed after promotion. */
  async rollback(rollbackRefId: string): Promise<boolean> {
    if (this.persistence !== undefined) {
      throw new SharedMemoryPlaneError(
        "unsupported_persistent_operation",
        "SharedMemoryPlane: durable promotion rollback refs are not supported by the managed persistence slice.",
        this.scopeContext(rollbackRefId)
      );
    }
    return this.transaction(rollbackRefId, async () => {
      const tracked = this.promotionRollbacks.get(rollbackRefId);
      if (tracked === undefined) return { value: false, commit: false };
      const fromBackend = this.layered.scopeBackend(tracked.fromScope);
      const toBackend = this.layered.scopeBackend(tracked.toScope);
      const currentFromState = fromBackend?.exportState();
      const currentToState = toBackend?.exportState();
      const rolledBack = await this.layered.rollback(rollbackRefId);
      if (!rolledBack) return { value: false, commit: false };
      if (currentFromState !== undefined) fromBackend?.importState(currentFromState);
      if (currentToState !== undefined) {
        toBackend?.importState(withoutPromotedRecords(currentToState, tracked.promotedRecordIds));
      }
      this.layered.scopeBackend("private")?.importState(emptyBrainState());
      this.promotionRollbacks.delete(rollbackRefId);
      return { value: rolledBack, commit: rolledBack };
    });
  }

  // ---------------------------------------------------------------------------
  // appendShared — append-only, always-safe, the DEFAULT
  // ---------------------------------------------------------------------------

  /**
   * Append-only write to the shared or society scope. Always-safe: no conflict
   * check, no stale-version failure possible. Each call mints a fresh version
   * and records it in the version map.
   *
   * Default scope is "shared". Pass scope="society" to write to the society scope.
   *
   * FAIL-CLOSED: throws if the agent's AgentMemoryContext does not have write
   * permission for the scope (delegated to LayeredMemory.write()).
   */
  async appendShared(
    item: MemoryBackendItem,
    agentCtx: AgentMemoryContext,
    scope: "shared" | "society" = "shared"
  ): Promise<SharedWriteReceipt> {
    const trusted = this.trustedContext(agentCtx, `write scope "${scope}"`);
    const proposedRecordId = this.idGen("smp");
    return this.transaction(proposedRecordId, async () => {
      const version = ++this.versionCounter;
      const logicalClock = this.clock();
      if (this.versionMap.has(proposedRecordId) || this.privateOwners.has(proposedRecordId)) {
        throw new Error(
          `SharedMemoryPlane: id generator returned duplicate record id "${proposedRecordId}".`
        );
      }
      const provenance: MemoryRecordProvenance = {
        version,
        writerAgentId: trusted.agentId,
        logicalClock
      };
      const written = await this.layered.write({
        ...item,
        id: proposedRecordId,
        metadata: {
          ...(item.metadata ?? {}),
          __smp_provenance: provenanceToJson(provenance)
        }
      }, trusted, scope);
      this.versionMap.set(written.id, { currentVersion: version, provenance, scope });
      return {
        value: {
          protocol: OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
          op: "append",
          scope: written.scope,
          id: written.id,
          provenance
        } satisfies SharedWriteReceipt,
        commit: true
      };
    });
  }

  // ---------------------------------------------------------------------------
  // casReplace — compare-and-set
  // ---------------------------------------------------------------------------

  /**
   * Compare-and-set replace. Reads the current version in the plane's version
   * map; if it has moved past `expectedVersion`, returns a CasConflict
   * (FAIL-CLOSED, stale-version reason) without applying the write. If the
   * version matches, writes a bumped version.
   *
   * The persistence transaction serializes replay, compare, reservation,
   * backend replacement, and snapshot commit across plane instances.
   *
   * The scope is inferred from the version-map entry recorded at appendShared
   * time. A version-zero CAS creates a new record in "shared" scope.
   *
   * FAIL-CLOSED: throws if the agent lacks write permission (via LayeredMemory.write).
   */
  async casReplace(
    recordId: string,
    expectedVersion: number,
    item: MemoryBackendItem,
    agentCtx: AgentMemoryContext
  ): Promise<CasResult> {
    const trusted = this.trustedContext(agentCtx, "write CAS replacement");
    return this.transaction<CasResult>(recordId, async () => {
      const existing = this.versionMap.get(recordId);
      const actualVersion = existing?.currentVersion ?? 0;
      if (existing === undefined && this.privateOwners.has(recordId)) {
        throw new SharedMemoryPlaneError(
          "scope_mismatch",
          `SharedMemoryPlane: private record "${recordId}" cannot be addressed through shared CAS.`,
          this.scopeContext(recordId)
        );
      }
      if (actualVersion !== expectedVersion) {
        return {
          value: casConflict(recordId, expectedVersion, actualVersion),
          commit: false
        };
      }

      const newVersion = ++this.versionCounter;
      const logicalClock = this.clock();
      const provenance: MemoryRecordProvenance = {
        version: newVersion,
        writerAgentId: trusted.agentId,
        logicalClock
      };
      const entry: VersionEntry = {
        currentVersion: newVersion,
        provenance,
        scope: existing?.scope ?? "shared"
      };
      // Reserve before any resolver/store work. The transaction snapshot rolls
      // this reservation and counter back on every veto or thrown pre-store path.
      this.versionMap.set(recordId, entry);

      let resolvedItem = item;
      if (this.conflictPolicy !== undefined && existing !== undefined) {
        const merged = this.conflictPolicy(existing.provenance, item, {
          writerAgentId: trusted.agentId,
          logicalClock
        });
        if (merged === undefined) {
          return {
            value: casConflict(recordId, expectedVersion, existing.currentVersion),
            commit: false
          };
        }
        resolvedItem = merged;
      }

      const written = await this.layered.write({
        ...resolvedItem,
        id: recordId,
        metadata: {
          ...(resolvedItem.metadata ?? {}),
          __smp_provenance: provenanceToJson(provenance)
        }
      }, trusted, entry.scope);
      return {
        value: {
          protocol: OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
          op: "cas",
          scope: written.scope,
          id: written.id,
          provenance
        } satisfies SharedWriteReceipt,
        commit: true
      };
    });
  }

  // ---------------------------------------------------------------------------
  // ownerOverwrite — full rewrite, gated to designated owner
  // ---------------------------------------------------------------------------

  /**
   * Full overwrite of a record, gated to the designated ownerAgentId supplied
   * at plane construction time. FAIL-CLOSED for any other agentId or when no
   * ownerAgentId was configured.
   *
   * This is the memory_rethink analog — the only full-rewrite path outside CAS.
   * It always succeeds for the owner (no version check), bumps the version,
   * and updates the version map.
   */
  async ownerOverwrite(
    recordId: string,
    item: MemoryBackendItem,
    agentCtx: AgentMemoryContext
  ): Promise<SharedWriteReceipt> {
    if (
      this.ownerAgentId === undefined ||
      agentCtx.agentId !== this.ownerAgentId
    ) {
      throw new Error(
        `SharedMemoryPlane: ownerOverwrite is restricted to the designated ` +
          `owner agent "${this.ownerAgentId ?? "(none configured)"}". ` +
          `Agent "${agentCtx.agentId}" is not authorized.`
      );
    }

    const trusted = this.trustedContext(agentCtx, "write owner overwrite");
    return this.transaction(recordId, async () => {
      const version = ++this.versionCounter;
      const logicalClock = this.clock();
      const existing = this.versionMap.get(recordId);
      if (existing === undefined && this.privateOwners.has(recordId)) {
        throw new SharedMemoryPlaneError(
          "scope_mismatch",
          `SharedMemoryPlane: private record "${recordId}" cannot be addressed through owner overwrite.`,
          this.scopeContext(recordId)
        );
      }
      const provenance: MemoryRecordProvenance = {
        version,
        writerAgentId: trusted.agentId,
        logicalClock
      };
      const targetScope = existing?.scope ?? "shared";
      this.versionMap.set(recordId, { currentVersion: version, provenance, scope: targetScope });
      const written = await this.layered.write({
        ...item,
        id: recordId,
        metadata: {
          ...(item.metadata ?? {}),
          __smp_provenance: provenanceToJson(provenance)
        }
      }, trusted, targetScope);
      return {
        value: {
          protocol: OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
          op: "overwrite",
          scope: written.scope,
          id: written.id,
          provenance
        } satisfies SharedWriteReceipt,
        commit: true
      };
    });
  }

  // ---------------------------------------------------------------------------
  // planeFor — per-agent handle
  // ---------------------------------------------------------------------------

  /**
   * Returns a thin per-agent handle. The SocietyRuntime passes one of these
   * to each member so members interact with the plane through a narrow surface:
   *   recall(query, k)  → retrieve cascade
   *   remember(item)    → appendShared to "shared" scope
   *   propose(recordId) → promote(private → society)
   *
   * The handle derives societyId and tenantId exclusively from the bound plane;
   * only the host-declared member identity is accepted from the caller.
   */
  planeFor(agentId: string): AgentMemoryHandle {
    const plane = this;
    this.assertMember(agentId);
    const agentCtx: AgentMemoryContext = {
      agentId,
      societyId: this.society.id,
      tenantId: this.tenantId
    };

    return {
      async recall(query: string, k = 10): Promise<LayeredMemoryHit[]> {
        return plane.retrieve(query, agentCtx, k);
      },

      async remember(
        item: MemoryBackendItem,
        scope: MemoryLayer = "shared"
      ): Promise<SharedWriteReceipt> {
        if (scope !== "shared" && scope !== "society") {
          // Only shared/society are the plane-managed multi-agent scopes.
          throw new Error(
            `SharedMemoryPlane handle: remember() only targets "shared" or "society" scopes. ` +
              `Use "private" scope via the agent's own private LayeredMemory.`
          );
        }
        return plane.appendShared(item, agentCtx, scope);
      },

      async rememberPrivate(item: MemoryBackendItem): Promise<PrivateMemoryWriteReceipt> {
        return plane.rememberPrivate(item, agentCtx);
      },

      async propose(recordId: string): Promise<PromoteResult> {
        return plane.promote(recordId, "private", "society", agentCtx);
      }
    };
  }

  // ---------------------------------------------------------------------------
  // versionOf — expose current version for a record (diagnostics + tests)
  // ---------------------------------------------------------------------------

  /**
   * Look up the current version entry for a given recordId.
   * Returns undefined if the record has never been written through this plane.
   */
  versionOf(recordId: string): VersionEntry | undefined {
    return this.versionMap.get(recordId);
  }

  /** The society this plane is bound to. */
  get boundSociety(): AgentSociety {
    return this.society;
  }

  /** The policy in effect for this plane. */
  get boundPolicy(): LayeredMemoryPolicy {
    return this.policy;
  }

  /** Typed reason this plane stopped accepting operations after a persistence fault. */
  get degradation(): SharedMemoryPlaneError | undefined {
    return this.quarantineError;
  }

  private async rememberPrivate(
    item: MemoryBackendItem,
    agentCtx: AgentMemoryContext
  ): Promise<PrivateMemoryWriteReceipt> {
    const trusted = this.trustedContext(agentCtx, "write private memory");
    if (this.policy.scopes.private?.write !== true) {
      throw this.scopeMismatch(trusted.agentId, "write private memory");
    }
    const proposedRecordId = this.idGen("smp_private");
    return this.transaction(proposedRecordId, async () => {
      if (this.privateOwners.has(proposedRecordId) || this.versionMap.has(proposedRecordId)) {
        throw new Error(
          `SharedMemoryPlane: id generator returned duplicate record id "${proposedRecordId}".`
        );
      }
      const written = await this.privateBackendFor(trusted.agentId).store({ ...item, id: proposedRecordId });
      this.privateOwners.set(written.id, trusted.agentId);
      return {
        value: {
          protocol: OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
          op: "private",
          scope: "private",
          id: written.id
        } satisfies PrivateMemoryWriteReceipt,
        commit: true
      };
    });
  }

  private trackPromotion(result: PromoteResult): void {
    const rollbackRef = result.rollbackRef;
    if (!result.promoted || rollbackRef === undefined) return;
    const targetState = this.layered.scopeBackend(rollbackRef.toScope)?.exportState();
    const previousIds = new Set(rollbackRef.toScopeState.entries.map((entry) => entry.record.id));
    const promotedRecordIds = new Set(
      (targetState?.entries ?? [])
        .map((entry) => entry.record.id)
        .filter((recordId) => !previousIds.has(recordId))
    );
    if (promotedRecordIds.size === 0) {
      throw new Error("SharedMemoryPlane: promotion succeeded without adding a rollback-addressable record.");
    }
    this.promotionRollbacks.set(rollbackRef.id, {
      fromScope: rollbackRef.fromScope,
      toScope: rollbackRef.toScope,
      promotedRecordIds
    });
  }

  private async transaction<T>(
    recordId: string,
    operation: () => Promise<{ readonly value: T; readonly commit: boolean }>
  ): Promise<T> {
    const run = async (): Promise<T> => {
      this.assertAvailable();
      if (this.persistence !== undefined) await this.replay(recordId);
      const before = this.captureSnapshot();
      try {
        const result = await operation();
        if (!result.commit) {
          this.restoreSnapshot(before);
          return result.value;
        }
        if (this.persistence !== undefined) {
          try {
            await this.persistence.save(this.scopeKey(), this.captureSnapshot());
          } catch (error) {
            this.restoreSnapshot(before);
            const typed = new SharedMemoryPlaneError(
              "persistence_write_failed",
              `SharedMemoryPlane: durable write failed for society "${this.society.id}": ${errorMessage(error)}`,
              this.scopeContext(recordId)
            );
            this.quarantineError = typed;
            throw typed;
          }
        }
        return result.value;
      } catch (error) {
        this.restoreSnapshot(before);
        throw error;
      }
    };

    return this.persistence !== undefined
      ? this.persistence.runExclusive(this.scopeKey(), run)
      : enqueueExclusive(sharedMemoryPersistenceLocks, this.localLockKey, run);
  }

  private async replay(recordId: string): Promise<void> {
    try {
      const loaded = await this.persistence!.load(this.scopeKey());
      this.restoreSnapshot(loaded === undefined ? this.emptySnapshot() : validateSnapshot(loaded, this.scopeKey()));
    } catch (error) {
      const typed = error instanceof SharedMemoryPlaneError
        ? error
        : new SharedMemoryPlaneError(
            "persistence_load_failed",
            `SharedMemoryPlane: durable replay failed for society "${this.society.id}": ${errorMessage(error)}`,
            this.scopeContext(recordId)
          );
      this.quarantineError = typed;
      throw typed;
    }
  }

  private captureSnapshot(): SharedMemoryPlaneSnapshot {
    const scopes: Partial<Record<MemoryLayer, BrainMemoryState>> = {};
    for (const scope of ["society", "shared"] as const) {
      const backend = this.layered.scopeBackend(scope);
      if (backend !== undefined) scopes[scope] = backend.exportState();
    }
    return {
      protocol: "omega-shared-memory-plane-snapshot/v0",
      tenantId: this.tenantId,
      societyId: this.society.id,
      versionCounter: this.versionCounter,
      versions: [...this.versionMap.entries()]
        .map(([recordId, entry]) => ({ recordId, ...entry }))
        .sort((left, right) => left.recordId.localeCompare(right.recordId)),
      privateOwners: [...this.privateOwners.entries()]
        .map(([recordId, ownerAgentId]) => ({ recordId, ownerAgentId }))
        .sort((left, right) => left.recordId.localeCompare(right.recordId)),
      privateScopes: [...this.privateBackends.entries()]
        .map(([ownerAgentId, backend]) => ({ ownerAgentId, state: backend.exportState() }))
        .sort((left, right) => left.ownerAgentId.localeCompare(right.ownerAgentId)),
      scopes
    };
  }

  private emptySnapshot(): SharedMemoryPlaneSnapshot {
    return {
      protocol: "omega-shared-memory-plane-snapshot/v0",
      tenantId: this.tenantId,
      societyId: this.society.id,
      versionCounter: 0,
      versions: [],
      privateOwners: [],
      privateScopes: [],
      scopes: {}
    };
  }

  private restoreSnapshot(snapshot: SharedMemoryPlaneSnapshot): void {
    assertSnapshotScope(snapshot, this.scopeContext());
    this.layered.scopeBackend("private")?.importState(emptyBrainState());
    for (const scope of ["society", "shared"] as const) {
      const backend = this.layered.scopeBackend(scope);
      const state = snapshot.scopes[scope];
      if (backend === undefined) {
        if (state !== undefined && state.entries.length > 0) {
          throw new SharedMemoryPlaneError(
            "persistence_corrupt",
            `SharedMemoryPlane: snapshot contains disabled scope "${scope}".`,
            this.scopeContext()
          );
        }
        continue;
      }
      backend.importState(state ?? emptyBrainState());
    }
    this.versionCounter = snapshot.versionCounter;
    this.versionMap.clear();
    for (const version of snapshot.versions) {
      this.versionMap.set(version.recordId, {
        currentVersion: version.currentVersion,
        provenance: version.provenance,
        scope: version.scope
      });
    }
    this.privateOwners.clear();
    for (const owner of snapshot.privateOwners ?? []) {
      this.privateOwners.set(owner.recordId, owner.ownerAgentId);
    }
    this.privateBackends.clear();
    for (const privateScope of snapshot.privateScopes ?? []) {
      const backend = this.privateBackendFor(privateScope.ownerAgentId);
      backend.importState(privateScope.state);
    }
    this.assertVersionRecordsMatchSnapshot();
    this.assertPrivateRecordsMatchSnapshot();
  }

  private assertVersionRecordsMatchSnapshot(): void {
    for (const [recordId, version] of this.versionMap) {
      const entry = this.layered.scopeBackend(version.scope)?.exportState().entries
        .find((candidate) => candidate.record.id === recordId);
      const raw = entry?.record.metadata?.["__smp_provenance"];
      if (!provenanceMatches(raw, version.provenance)) {
        throw new SharedMemoryPlaneError(
          "persistence_corrupt",
          `SharedMemoryPlane: durable record "${recordId}" does not match its provenance index.`,
          this.scopeContext(recordId)
        );
      }
    }
    for (const scope of ["society", "shared"] as const) {
      for (const entry of this.layered.scopeBackend(scope)?.exportState().entries ?? []) {
        const version = this.versionMap.get(entry.record.id);
        if (version === undefined || version.scope !== scope) {
          throw new SharedMemoryPlaneError(
            "persistence_corrupt",
            `SharedMemoryPlane: durable ${scope} record "${entry.record.id}" has no matching version index.`,
            this.scopeContext(entry.record.id)
          );
        }
      }
    }
  }

  private assertPrivateRecordsMatchSnapshot(): void {
    const seenRecords = new Set<string>();
    for (const [ownerAgentId, backend] of this.privateBackends) {
      for (const entry of backend.exportState().entries) {
        if (this.privateOwners.get(entry.record.id) !== ownerAgentId) {
          throw new SharedMemoryPlaneError(
            "persistence_corrupt",
            `SharedMemoryPlane: durable private record "${entry.record.id}" has an invalid owner binding.`,
            this.scopeContext(entry.record.id)
          );
        }
        seenRecords.add(entry.record.id);
      }
    }
    for (const recordId of this.privateOwners.keys()) {
      if (!seenRecords.has(recordId)) {
        throw new SharedMemoryPlaneError(
          "persistence_corrupt",
          `SharedMemoryPlane: durable private owner binding "${recordId}" has no record.`,
          this.scopeContext(recordId)
        );
      }
    }
  }

  private privateBackendFor(agentId: string): BrainMemoryBackend {
    let backend = this.privateBackends.get(agentId);
    if (backend === undefined) {
      backend = new BrainMemoryBackend(this.privateBackendOptions);
      this.privateBackends.set(agentId, backend);
    }
    return backend;
  }

  private trustedContext(agentCtx: AgentMemoryContext, operation: string): AgentMemoryContext {
    this.assertMember(agentCtx.agentId);
    if (ownField(agentCtx, "societyId") !== this.society.id || ownField(agentCtx, "tenantId") !== this.tenantId) {
      throw this.scopeMismatch(agentCtx.agentId, operation);
    }
    return { agentId: agentCtx.agentId, societyId: this.society.id, tenantId: this.tenantId };
  }

  private assertMember(agentId: string): void {
    if (!this.isMember(agentId)) {
      throw new SharedMemoryPlaneError(
        "unauthorized_member",
        `SharedMemoryPlane: agent "${agentId}" is not an authorized member of society "${this.society.id}".`,
        this.scopeContext()
      );
    }
  }

  private isMember(agentId: string): boolean {
    return typeof agentId === "string" && agentId.length > 0 && this.society.members.some((member) =>
      ownField(member.endpoint, "agentId") === agentId || member.endpoint.id === agentId
    );
  }

  private scopeMismatch(agentId: string, operation: string): SharedMemoryPlaneError {
    return new SharedMemoryPlaneError(
      "scope_mismatch",
      `SharedMemoryPlane: agent "${agentId}" is not permitted to ${operation}; tenant and society scope must match the host-bound plane.`,
      this.scopeContext()
    );
  }

  private assertAvailable(): void {
    if (this.quarantineError !== undefined) {
      throw new SharedMemoryPlaneError(
        "plane_quarantined",
        `SharedMemoryPlane: plane is quarantined after ${this.quarantineError.code}.`,
        this.scopeContext()
      );
    }
  }

  private scopeContext(recordId?: string): SharedMemoryPlaneTransactionKey {
    return {
      tenantId: this.tenantId,
      societyId: this.society.id,
      recordId: recordId ?? "__scope__"
    };
  }

  private scopeKey(): SharedMemoryPlaneScopeKey {
    return { tenantId: this.tenantId, societyId: this.society.id };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Convenience factory. Validates that policy.societyId === society.id
 * and builds a SharedMemoryPlane.
 */
export function createSharedMemoryPlane(
  options: SharedMemoryPlaneOptions
): SharedMemoryPlane {
  return new SharedMemoryPlane(options);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Serialize MemoryRecordProvenance to a plain JSON-compatible object so it
 * can be embedded in MemoryBackendItem.metadata without type errors.
 */
function provenanceToJson(p: MemoryRecordProvenance): JsonObject {
  return {
    version: p.version,
    writerAgentId: p.writerAgentId,
    logicalClock: p.logicalClock
  };
}

function casConflict(recordId: string, expectedVersion: number, actualVersion: number): CasConflict {
  return {
    protocol: OMEGA_SHARED_MEMORY_PLANE_PROTOCOL,
    op: "cas",
    conflict: true,
    reason: "stale-version",
    expectedVersion,
    actualVersion,
    recordId
  };
}

function emptyBrainState(): BrainMemoryState {
  return { entries: [], totalWrites: 0, totalReinforcements: 0, totalForgotten: 0 };
}

function withoutPromotedRecords(
  state: BrainMemoryState,
  promotedRecordIds: ReadonlySet<string>
): BrainMemoryState {
  return {
    entries: state.entries
      .filter((entry) => !promotedRecordIds.has(entry.record.id))
      .map((entry) => ({
        ...entry,
        assocEdges: entry.assocEdges.filter(([peerId]) => !promotedRecordIds.has(peerId))
      })),
    totalWrites: Math.max(0, state.totalWrites - promotedRecordIds.size),
    totalReinforcements: state.totalReinforcements,
    totalForgotten: state.totalForgotten
  };
}

function provenanceMatches(value: unknown, expected: MemoryRecordProvenance): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const provenance = value as Record<string, unknown>;
  return provenance["version"] === expected.version &&
    provenance["writerAgentId"] === expected.writerAgentId &&
    provenance["logicalClock"] === expected.logicalClock;
}

function validateSnapshot(value: unknown, key: SharedMemoryPlaneScopeKey): SharedMemoryPlaneSnapshot {
  const fail = (detail: string): never => {
    throw new SharedMemoryPlaneError(
      "persistence_corrupt",
      `SharedMemoryPlane: durable snapshot is corrupt (${detail}).`,
      key
    );
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("root");
  const raw = value as Record<string, unknown>;
  if (raw["protocol"] !== "omega-shared-memory-plane-snapshot/v0") fail("protocol");
  if (ownField(raw, "tenantId") !== key.tenantId || ownField(raw, "societyId") !== key.societyId) fail("scope");
  if (!isNonNegativeSafeInteger(raw["versionCounter"])) fail("version counter");
  if (!Array.isArray(raw["versions"])) fail("versions");
  if (typeof raw["scopes"] !== "object" || raw["scopes"] === null || Array.isArray(raw["scopes"])) fail("scopes");

  const seen = new Set<string>();
  const seenGlobalVersions = new Set<number>();
  let maxCurrentVersion = 0;
  const versions = raw["versions"] as unknown[];
  for (const valueEntry of versions) {
    if (typeof valueEntry !== "object" || valueEntry === null || Array.isArray(valueEntry)) fail("version entry");
    const entry = valueEntry as Record<string, unknown>;
    const recordId = entry["recordId"];
    if (typeof recordId !== "string") fail("record id");
    const validRecordId = recordId as string;
    if (validRecordId.length === 0 || seen.has(validRecordId)) {
      fail("record id");
    }
    seen.add(validRecordId);
    if (!isPositiveSafeInteger(entry["currentVersion"])) fail("record version");
    const currentVersion = entry["currentVersion"] as number;
    if (seenGlobalVersions.has(currentVersion)) fail("duplicate global version");
    seenGlobalVersions.add(currentVersion);
    maxCurrentVersion = Math.max(maxCurrentVersion, currentVersion);
    if (ownField(entry, "scope") !== "shared" && ownField(entry, "scope") !== "society") fail("record scope");
    if (!validProvenance(ownField(entry, "provenance"))) fail("provenance");
    if ((ownField(entry, "provenance") as MemoryRecordProvenance).version !== entry["currentVersion"]) fail("provenance version");
  }
  if ((raw["versionCounter"] as number) < maxCurrentVersion) fail("version counter regression");

  const privateOwnersValue = raw["privateOwners"] ?? [];
  if (!Array.isArray(privateOwnersValue)) fail("private owners");
  const privateOwners = privateOwnersValue as unknown[];
  const seenPrivateRecords = new Set<string>();
  const privateOwnerByRecord = new Map<string, string>();
  for (const valueEntry of privateOwners) {
    if (typeof valueEntry !== "object" || valueEntry === null || Array.isArray(valueEntry)) fail("private owner entry");
    const entry = valueEntry as Record<string, unknown>;
    const recordId = entry["recordId"];
    const ownerAgentId = entry["ownerAgentId"];
    if (typeof recordId !== "string" || recordId.length === 0 || seenPrivateRecords.has(recordId)) {
      fail("private owner record id");
    }
    const validRecordId = recordId as string;
    if (seen.has(validRecordId)) fail("record id across scopes");
    if (typeof ownerAgentId !== "string" || ownerAgentId.length === 0) fail("private owner agent id");
    seenPrivateRecords.add(validRecordId);
    privateOwnerByRecord.set(validRecordId, ownerAgentId as string);
  }
  for (const scope of ["private", "society", "shared"] as const) {
    const state = (raw["scopes"] as Record<string, unknown>)[scope];
    if (state !== undefined && !validBrainState(state)) fail(`${scope} state`);
  }
  const legacyPrivateState = (raw["scopes"] as Record<string, unknown>)["private"] as BrainMemoryState | undefined;
  if ((legacyPrivateState?.entries.length ?? 0) > 0) fail("unpartitioned private state");

  const privateScopesValue = raw["privateScopes"] ?? [];
  if (!Array.isArray(privateScopesValue)) fail("private scopes");
  const privateRecordIds = new Set<string>();
  const seenPrivateOwners = new Set<string>();
  for (const valueEntry of privateScopesValue as unknown[]) {
    if (typeof valueEntry !== "object" || valueEntry === null || Array.isArray(valueEntry)) fail("private scope entry");
    const entry = valueEntry as Record<string, unknown>;
    const ownerAgentId = entry["ownerAgentId"];
    if (typeof ownerAgentId !== "string" || ownerAgentId.length === 0 || seenPrivateOwners.has(ownerAgentId)) {
      fail("private scope owner");
    }
    const validOwnerAgentId = ownerAgentId as string;
    if (!validBrainState(entry["state"])) fail("private scope state");
    seenPrivateOwners.add(validOwnerAgentId);
    for (const stateEntry of (entry["state"] as BrainMemoryState).entries) {
      const recordId = stateEntry.record.id;
      if (recordId.length === 0 || privateRecordIds.has(recordId) || seen.has(recordId)) {
        fail("private scope record id");
      }
      if (privateOwnerByRecord.get(recordId) !== validOwnerAgentId) fail("private scope ownership");
      privateRecordIds.add(recordId);
    }
  }
  if (privateRecordIds.size !== seenPrivateRecords.size ||
    [...privateRecordIds].some((recordId) => !seenPrivateRecords.has(recordId))) {
    fail("private ownership index");
  }
  return value as SharedMemoryPlaneSnapshot;
}

function validBrainState(value: unknown): value is BrainMemoryState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const state = value as Record<string, unknown>;
  return Array.isArray(state["entries"]) &&
    isNonNegativeSafeInteger(state["totalWrites"]) &&
    isNonNegativeSafeInteger(state["totalReinforcements"]) &&
    isNonNegativeSafeInteger(state["totalForgotten"]);
}

function validProvenance(value: unknown): value is MemoryRecordProvenance {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return isPositiveSafeInteger(raw["version"]) &&
    typeof raw["writerAgentId"] === "string" && raw["writerAgentId"].length > 0 &&
    typeof raw["logicalClock"] === "number" && Number.isSafeInteger(raw["logicalClock"]);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertSnapshotScope(snapshot: SharedMemoryPlaneSnapshot, key: SharedMemoryPlaneScopeKey): void {
  if (snapshot.tenantId !== key.tenantId || snapshot.societyId !== key.societyId) {
    throw new SharedMemoryPlaneError(
      "scope_mismatch",
      "SharedMemoryPlane: persistence attempted to cross a tenant or society scope.",
      key
    );
  }
}

function cloneSnapshot(snapshot: SharedMemoryPlaneSnapshot): SharedMemoryPlaneSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as SharedMemoryPlaneSnapshot;
}

function scopeStorageKey(key: SharedMemoryPlaneScopeKey): string {
  return `${key.tenantId}\0${key.societyId}`;
}

async function clearStaleFileLock(lockPath: string, ownerPath: string): Promise<boolean> {
  let ownerPid: number | undefined;
  try {
    const raw = JSON.parse(await readFile(ownerPath, "utf8")) as unknown;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const pid = (raw as Record<string, unknown>)["pid"];
      if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) ownerPid = pid;
    }
  } catch (error) {
    if (!isNodeErrorCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
  }
  if (ownerPid !== undefined) {
    if (isProcessAlive(ownerPid)) return false;
    await rm(lockPath, { recursive: true, force: true });
    return true;
  }
  try {
    const lockStat = await stat(lockPath);
    if (Date.now() - lockStat.mtimeMs < FILE_LOCK_STALE_MS) return false;
    await rm(lockPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return true;
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isNodeErrorCode(error, "ESRCH");
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function enqueueExclusive<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = previous.then(() => gate);
  queues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { readonly code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./own-fields.js";
