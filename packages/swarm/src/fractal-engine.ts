/**
 * Fractal Holonic Swarm Engine (`FractalSwarmEngine`) and Durable Event Stores.
 *
 * Uses a hybrid columnar + intrusive-linked-list representation backed by typed arrays
 * so a single Node.js process cleanly scales from 1 to 1,000,000+ nodes in <100 MB RAM
 * with bounded branching (`k = 8..16`), O(log_k N) upward rollup propagation, O(1) root
 * telemetry reads, and O(visible) lazy tree pagination.
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ScopedMessageBoard } from "./board.js";
import { HierarchicalBudgetLedger } from "./budget-ledger.js";
import { SwarmMemory } from "./codemode.js";
import { ComputeFabric } from "./compute/fabric.js";
import { SwarmDrive } from "./drive.js";
import { canonicalJson, ownField } from "./internal/own.js";
import { FileLeaseBroker } from "./leases.js";
import { OrgBlueprintRegistry, validateOrgBlueprint } from "./org-blueprint.js";
import {
  DEFAULT_BRANCHING_FACTOR,
  DEFAULT_MAX_DEPTH,
  MICRO_USD_PER_USD,
  type ComputeProviderKind,
  type FractalNodeRecord,
  type NodeRollup,
  type OrgBlueprint,
  type PlacementAffinity,
  type SwarmCheckpoint,
  type SwarmEvent,
  type SwarmEventStore,
  type SwarmModelTier,
  type SwarmNodeKind,
  type SwarmNodeState,
  type SwarmRecord,
} from "./types.js";
import { ProofVerifier } from "./verifier.js";

// Compact enum encodings for columnar typed arrays (1 byte per field per node).
const KIND_LIST: readonly SwarmNodeKind[] = [
  "root",
  "department",
  "squad-lead",
  "worker",
  "verifier",
];
const STATE_LIST: readonly SwarmNodeState[] = [
  "pending",
  "running",
  "waiting",
  "hibernated",
  "completed",
  "failed",
  "pruned",
  "halted",
];
const TIER_LIST: readonly SwarmModelTier[] = [
  "auto-cheap",
  "balanced",
  "frontier",
  "cross-model-verifier",
];
const PROVIDER_LIST: readonly (ComputeProviderKind | "unassigned")[] = [
  "unassigned",
  "local-worktree",
  "shared-host",
  "docker-gvisor",
  "remote-node",
  "e2b",
  "daytona",
  "modal",
  "kubernetes",
  "omega-sandbox",
];

const KIND_TO_CODE = new Map<SwarmNodeKind, number>(KIND_LIST.map((v, i) => [v, i]));
const STATE_TO_CODE = new Map<SwarmNodeState, number>(STATE_LIST.map((v, i) => [v, i]));
const TIER_TO_CODE = new Map<SwarmModelTier, number>(TIER_LIST.map((v, i) => [v, i]));
const PROVIDER_TO_CODE = new Map<string, number>(PROVIDER_LIST.map((v, i) => [v, i]));

const STATE_RUNNING = STATE_TO_CODE.get("running") ?? 1;
const STATE_WAITING = STATE_TO_CODE.get("waiting") ?? 2;
const STATE_HIBERNATED = STATE_TO_CODE.get("hibernated") ?? 3;
const STATE_COMPLETED = STATE_TO_CODE.get("completed") ?? 4;
const STATE_FAILED = STATE_TO_CODE.get("failed") ?? 5;
const STATE_PRUNED = STATE_TO_CODE.get("pruned") ?? 6;
const STATE_HALTED = STATE_TO_CODE.get("halted") ?? 7;

/** In-memory append-only `SwarmEventStore`. */
export class InMemoryEventStore implements SwarmEventStore {
  private readonly eventsBySwarm = new Map<string, SwarmEvent[]>();

  append(event: Omit<SwarmEvent, "seq">): SwarmEvent {
    let list = this.eventsBySwarm.get(event.swarmId);
    if (list === undefined) {
      list = [];
      this.eventsBySwarm.set(event.swarmId, list);
    }
    const stored: SwarmEvent = {
      ...event,
      seq: list.length + 1,
    };
    list.push(stored);
    return stored;
  }

  read(swarmId: string, sinceSeq = 0, limit = 500): readonly SwarmEvent[] {
    const list = this.eventsBySwarm.get(swarmId);
    if (list === undefined || list.length === 0) return [];
    return list.slice(Math.max(0, sinceSeq), Math.max(0, sinceSeq) + Math.max(0, limit));
  }

  latestSeq(swarmId: string): number {
    return this.eventsBySwarm.get(swarmId)?.length ?? 0;
  }

  listSwarmIds(): readonly string[] {
    return [...this.eventsBySwarm.keys()].sort();
  }
}

/** Durable append-only NDJSON file-backed `SwarmEventStore`. */
export class NdjsonFileEventStore implements SwarmEventStore {
  private readonly filePath: string;
  private readonly memory = new InMemoryEventStore();

  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8");
      const lines = content.split(/\r?\n/);
      let lastLineIdx = lines.length - 1;
      while (lastLineIdx >= 0 && (lines[lastLineIdx] ?? "").trim().length === 0) {
        lastLineIdx -= 1;
      }
      for (let i = 0; i <= lastLineIdx; i += 1) {
        const trimmed = (lines[i] ?? "").trim();
        if (trimmed.length === 0) continue;
        let parsed: SwarmEvent;
        try {
          parsed = JSON.parse(trimmed) as SwarmEvent;
        } catch (err) {
          if (i === lastLineIdx) {
            // Ignore a torn partial trailing line written during an abrupt crash.
            break;
          }
          throw err;
        }
        this.memory.append({
          eventId: parsed.eventId,
          swarmId: parsed.swarmId,
          kind: parsed.kind,
          timestampMs: parsed.timestampMs,
          ...(parsed.nodeId !== undefined ? { nodeId: parsed.nodeId } : {}),
          payload: parsed.payload,
        });
      }
    }
  }

  append(event: Omit<SwarmEvent, "seq">): SwarmEvent {
    const stored = this.memory.append(event);
    appendFileSync(this.filePath, `${JSON.stringify(stored)}\n`, "utf8");
    return stored;
  }

  read(swarmId: string, sinceSeq = 0, limit = 500): readonly SwarmEvent[] {
    return this.memory.read(swarmId, sinceSeq, limit);
  }

  latestSeq(swarmId: string): number {
    return this.memory.latestSeq(swarmId);
  }

  listSwarmIds(): readonly string[] {
    return this.memory.listSwarmIds();
  }
}

/** Options to create a new swarm. */
export interface CreateSwarmInput {
  readonly swarmId?: string | undefined;
  readonly label: string;
  readonly objective: string;
  readonly branchingFactor?: number | undefined;
  readonly maxDepth?: number | undefined;
  readonly budgetCapMicroUsd?: bigint | undefined;
  readonly blueprintId?: string | undefined;
  readonly rootModelTier?: SwarmModelTier | undefined;
}

/** Options to spawn a single node under an existing parent. */
export interface SpawnNodeInput {
  readonly nodeId?: string | undefined;
  readonly parentId: string;
  readonly kind?: SwarmNodeKind | undefined;
  readonly role: string;
  readonly label?: string | undefined;
  readonly modelTier?: SwarmModelTier | undefined;
  readonly state?: SwarmNodeState | undefined;
  readonly placement?: PlacementAffinity | undefined;
  readonly computeProvider?: ComputeProviderKind | undefined;
  readonly computeNodeId?: string | undefined;
  readonly budgetSubLeaseMicroUsd?: bigint | undefined;
}

/** Options to elastically expand a fractal swarm tree to `targetTotalNodes`. */
export interface ExpandSwarmInput {
  readonly targetTotalNodes: number;
  readonly workerRole?: string | undefined;
  readonly leadRole?: string | undefined;
  readonly modelTier?: SwarmModelTier | undefined;
  readonly initialState?: SwarmNodeState | undefined;
  readonly computeProvider?: ComputeProviderKind | undefined;
  readonly parentNodeId?: string | undefined;
}

/** Result of an elastic `expand()` or `scale()` operation. */
export interface ExpandSwarmResult {
  readonly swarmId: string;
  readonly previousNodeCount: number;
  readonly currentNodeCount: number;
  readonly spawnedCount: number;
  readonly maxDepthReached: number;
  readonly durationMs: number;
}

/** Options for `FractalSwarmEngine`. */
export interface FractalSwarmEngineOptions {
  readonly eventStore?: SwarmEventStore | undefined;
  readonly budget?: HierarchicalBudgetLedger | undefined;
  readonly board?: ScopedMessageBoard | undefined;
  readonly leases?: FileLeaseBroker | undefined;
  readonly verifier?: ProofVerifier | undefined;
  readonly memory?: SwarmMemory | undefined;
  readonly blueprints?: OrgBlueprintRegistry | undefined;
  readonly compute?: ComputeFabric | undefined;
}

/** Paginated child lookup result from `listChildrenPage`. */
export interface ChildrenPageResult {
  readonly parentId: string;
  readonly totalChildren: number;
  readonly nodes: readonly FractalNodeRecord[];
  readonly nextCursor: number | null;
}

/**
 * Columnar intrusive-tree storage for one swarm.
 * Memory footprint at 1,000,000 nodes: ~64 bytes/node (~64 MB total typed arrays).
 */
class CompactSwarmStore {
  readonly swarmId: string;
  capacity: number;
  count = 0;

  parentIdx: Int32Array;
  firstChildIdx: Int32Array;
  lastChildIdx: Int32Array;
  nextSiblingIdx: Int32Array;
  childCount: Int32Array;
  depth: Uint8Array;
  kind: Uint8Array;
  state: Uint8Array;
  tier: Uint8Array;
  provider: Uint8Array;
  roleId: Uint16Array;

  // Incremental rolled-up counters per node.
  totalDesc: Int32Array;
  activeDesc: Int32Array;
  waitingDesc: Int32Array;
  hibernatedDesc: Int32Array;
  completedDesc: Int32Array;
  failedDesc: Int32Array;
  prunedDesc: Int32Array;
  verifiedProofs: Int32Array;
  failedProofs: Int32Array;
  maxSubtreeDepth: Uint8Array;

  // Global swarm-level compute provider distribution (O(1) Zoom 0 reads).
  readonly providerCounts: Int32Array = new Int32Array(PROVIDER_LIST.length);
  maxDepthObserved = 0;

  // Role string interning table.
  readonly roles: string[] = [];
  readonly roleToId = new Map<string, number>();

  // Sparse metadata maps (allocated only for custom IDs, labels, digests, placements).
  readonly customIdToIdx = new Map<string, number>();
  readonly idxToCustomId = new Map<number, string>();
  readonly labels = new Map<number, string>();
  readonly digests = new Map<number, string>();
  readonly computeNodeIds = new Map<number, string>();
  readonly placements = new Map<number, PlacementAffinity>();
  readonly createdAtMs = new Map<number, number>();
  readonly updatedAtMs = new Map<number, number>();
  readonly baseCreatedAtMs: number;

  constructor(swarmId: string, initialCapacity = 64) {
    this.swarmId = swarmId;
    this.capacity = Math.max(16, initialCapacity);
    this.baseCreatedAtMs = Date.now();
    this.parentIdx = new Int32Array(this.capacity).fill(-1);
    this.firstChildIdx = new Int32Array(this.capacity).fill(-1);
    this.lastChildIdx = new Int32Array(this.capacity).fill(-1);
    this.nextSiblingIdx = new Int32Array(this.capacity).fill(-1);
    this.childCount = new Int32Array(this.capacity);
    this.depth = new Uint8Array(this.capacity);
    this.kind = new Uint8Array(this.capacity);
    this.state = new Uint8Array(this.capacity);
    this.tier = new Uint8Array(this.capacity);
    this.provider = new Uint8Array(this.capacity);
    this.roleId = new Uint16Array(this.capacity);

    this.totalDesc = new Int32Array(this.capacity);
    this.activeDesc = new Int32Array(this.capacity);
    this.waitingDesc = new Int32Array(this.capacity);
    this.hibernatedDesc = new Int32Array(this.capacity);
    this.completedDesc = new Int32Array(this.capacity);
    this.failedDesc = new Int32Array(this.capacity);
    this.prunedDesc = new Int32Array(this.capacity);
    this.verifiedProofs = new Int32Array(this.capacity);
    this.failedProofs = new Int32Array(this.capacity);
    this.maxSubtreeDepth = new Uint8Array(this.capacity);
  }

  ensureCapacity(needed: number): void {
    if (needed <= this.capacity) return;
    let next = this.capacity;
    while (next < needed) {
      next = next < 65_536 ? next * 2 : Math.max(needed, Math.floor(next * 1.5));
    }
    this.parentIdx = growInt32(this.parentIdx, next, -1);
    this.firstChildIdx = growInt32(this.firstChildIdx, next, -1);
    this.lastChildIdx = growInt32(this.lastChildIdx, next, -1);
    this.nextSiblingIdx = growInt32(this.nextSiblingIdx, next, -1);
    this.childCount = growInt32(this.childCount, next, 0);
    this.depth = growUint8(this.depth, next);
    this.kind = growUint8(this.kind, next);
    this.state = growUint8(this.state, next);
    this.tier = growUint8(this.tier, next);
    this.provider = growUint8(this.provider, next);
    this.roleId = growUint16(this.roleId, next);

    this.totalDesc = growInt32(this.totalDesc, next, 0);
    this.activeDesc = growInt32(this.activeDesc, next, 0);
    this.waitingDesc = growInt32(this.waitingDesc, next, 0);
    this.hibernatedDesc = growInt32(this.hibernatedDesc, next, 0);
    this.completedDesc = growInt32(this.completedDesc, next, 0);
    this.failedDesc = growInt32(this.failedDesc, next, 0);
    this.prunedDesc = growInt32(this.prunedDesc, next, 0);
    this.verifiedProofs = growInt32(this.verifiedProofs, next, 0);
    this.failedProofs = growInt32(this.failedProofs, next, 0);
    this.maxSubtreeDepth = growUint8(this.maxSubtreeDepth, next);
    this.capacity = next;
  }

  internRole(role: string): number {
    const existing = this.roleToId.get(role);
    if (existing !== undefined) return existing;
    const id = this.roles.length;
    this.roles.push(role);
    this.roleToId.set(role, id);
    return id;
  }

  nodeIdFor(idx: number): string {
    return this.idxToCustomId.get(idx) ?? `${this.swarmId}:n${idx}`;
  }

  resolveIdx(nodeId: string): number {
    const custom = this.customIdToIdx.get(nodeId);
    if (custom !== undefined) return custom;
    const scopedPrefix = `${this.swarmId}:n`;
    let rawIdx: string | undefined;
    if (nodeId.startsWith(scopedPrefix)) {
      rawIdx = nodeId.slice(scopedPrefix.length);
    } else if (nodeId.startsWith("n") && nodeId.length > 1) {
      rawIdx = nodeId.slice(1);
    }
    if (rawIdx !== undefined && rawIdx.length > 0) {
      const parsed = Number(rawIdx);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < this.count) {
        if (!this.idxToCustomId.has(parsed)) {
          return parsed;
        }
      }
    }
    return -1;
  }

  appendNode(
    parentIndex: number,
    nodeDepth: number,
    kindCode: number,
    stateCode: number,
    tierCode: number,
    providerCode: number,
    rId: number,
    customId?: string,
    propagateUpward = true,
  ): number {
    const idx = this.count;
    this.ensureCapacity(idx + 1);
    this.count = idx + 1;

    this.parentIdx[idx] = parentIndex;
    this.depth[idx] = nodeDepth;
    this.kind[idx] = kindCode;
    this.state[idx] = stateCode;
    this.tier[idx] = tierCode;
    this.provider[idx] = providerCode;
    this.roleId[idx] = rId;
    this.maxSubtreeDepth[idx] = nodeDepth;
    if (nodeDepth > this.maxDepthObserved) {
      this.maxDepthObserved = nodeDepth;
    }

    this.providerCounts[providerCode] = (this.providerCounts[providerCode] ?? 0) + 1;

    if (customId !== undefined) {
      this.customIdToIdx.set(customId, idx);
      this.idxToCustomId.set(idx, customId);
    }

    if (parentIndex >= 0) {
      const prevLast = this.lastChildIdx[parentIndex] ?? -1;
      if (prevLast === -1) {
        this.firstChildIdx[parentIndex] = idx;
      } else {
        this.nextSiblingIdx[prevLast] = idx;
      }
      this.lastChildIdx[parentIndex] = idx;
      this.childCount[parentIndex] = (this.childCount[parentIndex] ?? 0) + 1;

      if (propagateUpward) {
        this.propagateDeltaUpward(parentIndex, 1, stateCode, 1, nodeDepth);
      }
    }
    return idx;
  }

  propagateDeltaUpward(
    startParentIdx: number,
    totalDelta: number,
    stateCode: number,
    stateDelta: number,
    childMaxDepth: number,
  ): void {
    let cursor = startParentIdx;
    while (cursor >= 0) {
      if (totalDelta !== 0) {
        this.totalDesc[cursor] = (this.totalDesc[cursor] ?? 0) + totalDelta;
      }
      if (stateDelta !== 0) {
        if (stateCode === STATE_RUNNING) {
          this.activeDesc[cursor] = (this.activeDesc[cursor] ?? 0) + stateDelta;
        } else if (stateCode === STATE_WAITING) {
          this.waitingDesc[cursor] = (this.waitingDesc[cursor] ?? 0) + stateDelta;
        } else if (stateCode === STATE_HIBERNATED) {
          this.hibernatedDesc[cursor] = (this.hibernatedDesc[cursor] ?? 0) + stateDelta;
        } else if (stateCode === STATE_COMPLETED) {
          this.completedDesc[cursor] = (this.completedDesc[cursor] ?? 0) + stateDelta;
        } else if (stateCode === STATE_FAILED) {
          this.failedDesc[cursor] = (this.failedDesc[cursor] ?? 0) + stateDelta;
        } else if (stateCode === STATE_PRUNED) {
          this.prunedDesc[cursor] = (this.prunedDesc[cursor] ?? 0) + stateDelta;
        }
      }
      if (childMaxDepth > (this.maxSubtreeDepth[cursor] ?? 0)) {
        this.maxSubtreeDepth[cursor] = childMaxDepth;
      }
      cursor = this.parentIdx[cursor] ?? -1;
    }
  }

  /** Recompute all rolled-up descendant counters in one linear O(N) bottom-up sweep. */
  recomputeAllRollups(): void {
    this.totalDesc.fill(0, 0, this.count);
    this.activeDesc.fill(0, 0, this.count);
    this.waitingDesc.fill(0, 0, this.count);
    this.hibernatedDesc.fill(0, 0, this.count);
    this.completedDesc.fill(0, 0, this.count);
    this.failedDesc.fill(0, 0, this.count);
    this.prunedDesc.fill(0, 0, this.count);
    for (let i = 0; i < this.count; i += 1) {
      this.maxSubtreeDepth[i] = this.depth[i] ?? 0;
    }

    for (let i = this.count - 1; i >= 1; i -= 1) {
      const p = this.parentIdx[i] ?? -1;
      if (p < 0) continue;
      const st = this.state[i] ?? 0;
      this.totalDesc[p] = (this.totalDesc[p] ?? 0) + 1 + (this.totalDesc[i] ?? 0);
      this.activeDesc[p] =
        (this.activeDesc[p] ?? 0) + (st === STATE_RUNNING ? 1 : 0) + (this.activeDesc[i] ?? 0);
      this.waitingDesc[p] =
        (this.waitingDesc[p] ?? 0) + (st === STATE_WAITING ? 1 : 0) + (this.waitingDesc[i] ?? 0);
      this.hibernatedDesc[p] =
        (this.hibernatedDesc[p] ?? 0) +
        (st === STATE_HIBERNATED ? 1 : 0) +
        (this.hibernatedDesc[i] ?? 0);
      this.completedDesc[p] =
        (this.completedDesc[p] ?? 0) +
        (st === STATE_COMPLETED ? 1 : 0) +
        (this.completedDesc[i] ?? 0);
      this.failedDesc[p] =
        (this.failedDesc[p] ?? 0) + (st === STATE_FAILED ? 1 : 0) + (this.failedDesc[i] ?? 0);
      this.prunedDesc[p] =
        (this.prunedDesc[p] ?? 0) + (st === STATE_PRUNED ? 1 : 0) + (this.prunedDesc[i] ?? 0);
      const subDepth = this.maxSubtreeDepth[i] ?? 0;
      if (subDepth > (this.maxSubtreeDepth[p] ?? 0)) {
        this.maxSubtreeDepth[p] = subDepth;
      }
    }
  }

  rollupOf(idx: number): NodeRollup {
    return {
      totalDescendants: this.totalDesc[idx] ?? 0,
      activeDescendants: this.activeDesc[idx] ?? 0,
      waitingDescendants: this.waitingDesc[idx] ?? 0,
      hibernatedDescendants: this.hibernatedDesc[idx] ?? 0,
      completedDescendants: this.completedDesc[idx] ?? 0,
      failedDescendants: this.failedDesc[idx] ?? 0,
      prunedDescendants: this.prunedDesc[idx] ?? 0,
      verifiedProofs: this.verifiedProofs[idx] ?? 0,
      failedProofs: this.failedProofs[idx] ?? 0,
      maxSubtreeDepth: this.maxSubtreeDepth[idx] ?? 0,
    };
  }

  materialize(swarmId: string, idx: number, includeChildren = true): FractalNodeRecord {
    const pIdx = this.parentIdx[idx] ?? -1;
    const kindCode = this.kind[idx] ?? 3;
    const stateCode = this.state[idx] ?? 0;
    const tierCode = this.tier[idx] ?? 1;
    const provCode = this.provider[idx] ?? 0;
    const rId = this.roleId[idx] ?? 0;
    const role = this.roles[rId] ?? "worker";
    const id = this.nodeIdFor(idx);
    const children: string[] = [];
    if (includeChildren) {
      let c = this.firstChildIdx[idx] ?? -1;
      while (c >= 0) {
        children.push(this.nodeIdFor(c));
        c = this.nextSiblingIdx[c] ?? -1;
      }
    }
    const provName = PROVIDER_LIST[provCode];
    const computeProvider =
      provName !== undefined && provName !== "unassigned" ? provName : undefined;
    const computeNodeId = this.computeNodeIds.get(idx);
    const placement = this.placements.get(idx);

    return {
      id,
      swarmId,
      parentId: pIdx >= 0 ? this.nodeIdFor(pIdx) : null,
      depth: this.depth[idx] ?? 0,
      kind: KIND_LIST[kindCode] ?? "worker",
      role,
      label: this.labels.get(idx) ?? `${role}-${idx}`,
      modelTier: TIER_LIST[tierCode] ?? "balanced",
      state: STATE_LIST[stateCode] ?? "pending",
      children,
      ...(placement !== undefined ? { placement } : {}),
      ...(computeNodeId !== undefined ? { computeNodeId } : {}),
      ...(computeProvider !== undefined ? { computeProvider } : {}),
      digest: this.digests.get(idx) ?? "",
      createdAtMs: this.createdAtMs.get(idx) ?? this.baseCreatedAtMs,
      updatedAtMs: this.updatedAtMs.get(idx) ?? this.baseCreatedAtMs,
      rollup: this.rollupOf(idx),
    };
  }
}

function growInt32(src: Int32Array, nextSize: number, fillValue: number): Int32Array {
  const dst = new Int32Array(nextSize);
  if (fillValue !== 0) dst.fill(fillValue, src.length);
  dst.set(src);
  return dst;
}

function growUint8(src: Uint8Array, nextSize: number): Uint8Array {
  const dst = new Uint8Array(nextSize);
  dst.set(src);
  return dst;
}

function growUint16(src: Uint16Array, nextSize: number): Uint16Array {
  const dst = new Uint16Array(nextSize);
  dst.set(src);
  return dst;
}

/** Listener invoked synchronously when a swarm is halted (`halt(swarmId, reason)`). */
export type SwarmHaltListener = (swarmId: string, reason: string) => void;

/** Hyperscale Fractal Holonic Swarm Engine supporting 1 to 1,000,000+ nodes. */
export class FractalSwarmEngine {
  readonly eventStore: SwarmEventStore;
  readonly budget: HierarchicalBudgetLedger;
  readonly board: ScopedMessageBoard;
  readonly leases: FileLeaseBroker;
  readonly verifier: ProofVerifier;
  readonly memory: SwarmMemory;
  readonly blueprints: OrgBlueprintRegistry;
  readonly compute: ComputeFabric;

  private readonly swarms = new Map<string, SwarmRecord>();
  private readonly stores = new Map<string, CompactSwarmStore>();
  private readonly drives = new Map<string, SwarmDrive>();
  private readonly checkpoints = new Map<string, SwarmCheckpoint[]>();
  private readonly haltListeners = new Set<SwarmHaltListener>();
  private readonly activeAbortControllers = new Map<string, Set<AbortController>>();

  constructor(options?: FractalSwarmEngineOptions) {
    this.eventStore = ownField(options, "eventStore") ?? new InMemoryEventStore();
    this.budget = ownField(options, "budget") ?? new HierarchicalBudgetLedger();
    this.board = ownField(options, "board") ?? new ScopedMessageBoard();
    this.leases = ownField(options, "leases") ?? new FileLeaseBroker();
    this.verifier = ownField(options, "verifier") ?? new ProofVerifier();
    this.memory = ownField(options, "memory") ?? new SwarmMemory();
    this.blueprints = ownField(options, "blueprints") ?? new OrgBlueprintRegistry(true);
    this.compute = ownField(options, "compute") ?? new ComputeFabric();
  }

  /** Subscribe to emergency `halt()` invocations; returns an unsubscribe callback. */
  onHalt(listener: SwarmHaltListener): () => void {
    this.haltListeners.add(listener);
    return () => {
      this.haltListeners.delete(listener);
    };
  }

  /**
   * Register an active `AbortController` tied to `swarmId` so `halt(swarmId)` immediately
   * aborts all running worker subprocesses; returns an unregister callback.
   */
  registerAbortController(swarmId: string, controller: AbortController): () => void {
    const swarm = this.swarms.get(swarmId);
    if (swarm?.state === "halted") {
      controller.abort("swarm already halted");
      return () => {};
    }
    let set = this.activeAbortControllers.get(swarmId);
    if (set === undefined) {
      set = new Set<AbortController>();
      this.activeAbortControllers.set(swarmId, set);
    }
    set.add(controller);
    return () => {
      set.delete(controller);
      if (set.size === 0) {
        this.activeAbortControllers.delete(swarmId);
      }
    };
  }

  /** Retrieve or create the shared `SwarmDrive` for a swarm. */
  getDrive(swarmId: string): SwarmDrive {
    let drive = this.drives.get(swarmId);
    if (drive === undefined) {
      drive = new SwarmDrive(swarmId);
      this.drives.set(swarmId, drive);
    }
    return drive;
  }

  /** Create a new fractal swarm with its root coordinator node and atomic root budget account. */
  createSwarm(input: CreateSwarmInput): SwarmRecord {
    const swarmId = ownField(input, "swarmId") ?? `swm_${randomUUID()}`;
    if (this.swarms.has(swarmId)) {
      throw new Error(`Swarm ${swarmId} already exists`);
    }
    const cap = ownField(input, "budgetCapMicroUsd") ?? 10n * MICRO_USD_PER_USD;
    if (cap < 0n) {
      throw new RangeError("budgetCapMicroUsd must be non-negative");
    }
    const branchingFactor = Math.max(
      2,
      Math.min(64, ownField(input, "branchingFactor") ?? DEFAULT_BRANCHING_FACTOR),
    );
    const maxDepth = Math.max(1, Math.min(16, ownField(input, "maxDepth") ?? DEFAULT_MAX_DEPTH));
    const now = Date.now();
    const rootNodeId = `${swarmId}:root`;

    const store = new CompactSwarmStore(swarmId, 64);
    const rId = store.internRole("coordinator");
    const rootTier = TIER_TO_CODE.get(ownField(input, "rootModelTier") ?? "frontier") ?? 2;
    const rootIdx = store.appendNode(-1, 0, 0, STATE_RUNNING, rootTier, 0, rId, rootNodeId, false);
    store.labels.set(rootIdx, input.label);
    store.digests.set(rootIdx, input.objective);
    store.createdAtMs.set(rootIdx, now);
    store.updatedAtMs.set(rootIdx, now);

    const blueprintId = ownField(input, "blueprintId");
    const record: SwarmRecord = {
      id: swarmId,
      label: input.label,
      objective: input.objective,
      rootNodeId,
      branchingFactor,
      maxDepth,
      createdAtMs: now,
      updatedAtMs: now,
      state: "active",
      ...(blueprintId !== undefined ? { blueprintId } : {}),
    };

    // Allocate root budget BEFORE committing maps so failures leave zero ghost state.
    this.budget.createRoot(rootNodeId, cap);
    try {
      this.swarms.set(swarmId, record);
      this.stores.set(swarmId, store);

      const drive = this.getDrive(swarmId);
      drive.writeSwarmBrief(`# ${input.label}\n\n${input.objective}\n`, rootNodeId);

      this.eventStore.append({
        eventId: `evt_${randomUUID()}`,
        swarmId,
        kind: "swarm.created",
        timestampMs: now,
        nodeId: rootNodeId,
        payload: {
          label: input.label,
          objective: input.objective,
          branchingFactor,
          maxDepth,
          budgetCapMicroUsd: cap.toString(),
          ...(blueprintId !== undefined ? { blueprintId } : {}),
        },
      });
    } catch (err) {
      this.swarms.delete(swarmId);
      this.stores.delete(swarmId);
      this.drives.delete(swarmId);
      throw err;
    }

    return { ...record };
  }

  /** Instantiate an entire declarative `OrgBlueprint` (Departments -> Squads -> Roles + sub-leases). */
  createFromBlueprint(
    blueprintOrId: string | OrgBlueprint,
    options?: {
      readonly swarmId?: string | undefined;
      readonly label?: string | undefined;
      readonly objective?: string | undefined;
      readonly budgetCapMicroUsd?: bigint | undefined;
    },
  ): { readonly swarm: SwarmRecord; readonly nodeCount: number } {
    const blueprint =
      typeof blueprintOrId === "string" ? this.blueprints.get(blueprintOrId) : blueprintOrId;
    if (blueprint === undefined) {
      throw new Error(`Unknown OrgBlueprint: ${String(blueprintOrId)}`);
    }
    const validation = validateOrgBlueprint(blueprint);
    if (!validation.valid) {
      throw new Error(`Invalid OrgBlueprint: ${validation.errors.join("; ")}`);
    }

    const totalBudget = ownField(options, "budgetCapMicroUsd") ?? blueprint.defaultBudgetMicroUsd;
    const swarm = this.createSwarm({
      ...(ownField(options, "swarmId") !== undefined
        ? { swarmId: ownField(options, "swarmId") }
        : {}),
      label: ownField(options, "label") ?? blueprint.label,
      objective: ownField(options, "objective") ?? blueprint.description,
      branchingFactor: blueprint.branchingFactor,
      budgetCapMicroUsd: totalBudget,
      blueprintId: blueprint.blueprintId,
    });

    for (const dept of blueprint.departments) {
      const deptBudget = (totalBudget * BigInt(dept.budgetShareBps)) / 10_000n;
      const deptNode = this.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "department",
        role: dept.departmentId,
        label: dept.label,
        modelTier: "frontier",
        state: "running",
        budgetSubLeaseMicroUsd: deptBudget,
      });

      for (const squad of dept.squads) {
        const squadBudget = (deptBudget * BigInt(squad.budgetShareBps)) / 10_000n;
        const squadNode = this.spawnNode(swarm.id, {
          parentId: deptNode.id,
          kind: "squad-lead",
          role: squad.squadId,
          label: squad.label,
          modelTier: squad.leadModelTier,
          state: "running",
          budgetSubLeaseMicroUsd: squadBudget,
        });

        for (const roleSpec of squad.roles) {
          const roleBudget = (squadBudget * BigInt(roleSpec.budgetShareBps)) / 10_000n;
          const perWorkerBudget = roleSpec.count > 0 ? roleBudget / BigInt(roleSpec.count) : 0n;
          const provider = roleSpec.placement?.preferredProviders?.[0];
          for (let i = 0; i < roleSpec.count; i += 1) {
            this.spawnNode(swarm.id, {
              parentId: squadNode.id,
              kind: roleSpec.isVerifier === true ? "verifier" : "worker",
              role: roleSpec.role,
              label: `${roleSpec.role}-${i + 1}`,
              modelTier: roleSpec.modelTier,
              state: "running",
              ...(roleSpec.placement !== undefined ? { placement: roleSpec.placement } : {}),
              ...(provider !== undefined ? { computeProvider: provider } : {}),
              budgetSubLeaseMicroUsd: perWorkerBudget,
            });
          }
        }
      }
    }

    return { swarm: this.requireSwarm(swarm.id), nodeCount: this.getNodeCount(swarm.id) };
  }

  /** Spawn a single child node under `parentId` with O(log_k N) upward rollup propagation. */
  spawnNode(swarmId: string, input: SpawnNodeInput): FractalNodeRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const parentIdx = store.resolveIdx(input.parentId);
    if (parentIdx < 0) {
      throw new Error(`Parent node ${input.parentId} not found in swarm ${swarmId}`);
    }
    const nextDepth = (store.depth[parentIdx] ?? 0) + 1;
    if (nextDepth > swarm.maxDepth) {
      throw new Error(`Max swarm depth ${swarm.maxDepth} exceeded under ${input.parentId}`);
    }

    const kindCode = KIND_TO_CODE.get(ownField(input, "kind") ?? "worker") ?? 3;
    const stateCode = STATE_TO_CODE.get(ownField(input, "state") ?? "pending") ?? 0;
    const tierCode = TIER_TO_CODE.get(ownField(input, "modelTier") ?? "balanced") ?? 1;
    const prov = ownField(input, "computeProvider");
    const provCode = prov !== undefined ? (PROVIDER_TO_CODE.get(prov) ?? 0) : 0;
    const rId = store.internRole(input.role);
    const customId = ownField(input, "nodeId");

    if (customId !== undefined && store.resolveIdx(customId) >= 0) {
      throw new Error(`Node ${customId} already exists in swarm ${swarmId}`);
    }

    // Validate and allocate budget sub-lease BEFORE mutating the columnar store so failures
    // never leave ghost nodes or unlogged mutations behind.
    const canonicalParentId = store.nodeIdFor(parentIdx);
    const predictedNodeId = customId ?? `${swarmId}:n${store.count}`;
    const subLease = ownField(input, "budgetSubLeaseMicroUsd");
    if (subLease !== undefined && subLease < 0n) {
      throw new RangeError("budgetSubLeaseMicroUsd must be non-negative");
    }
    let allocatedBudget = false;
    if (
      subLease !== undefined &&
      subLease > 0n &&
      this.budget.getAccount(canonicalParentId) !== undefined
    ) {
      this.budget.allocateSubLease(canonicalParentId, predictedNodeId, subLease);
      allocatedBudget = true;
    }

    let idx: number;
    try {
      idx = store.appendNode(
        parentIdx,
        nextDepth,
        kindCode,
        stateCode,
        tierCode,
        provCode,
        rId,
        customId,
        true,
      );
    } catch (err) {
      if (allocatedBudget) {
        this.budget.releaseUnused(predictedNodeId);
      }
      throw err;
    }

    const now = Date.now();
    const label = ownField(input, "label");
    if (label !== undefined) store.labels.set(idx, label);
    const placement = ownField(input, "placement");
    if (placement !== undefined) store.placements.set(idx, placement);
    const computeNodeId = ownField(input, "computeNodeId");
    if (computeNodeId !== undefined) store.computeNodeIds.set(idx, computeNodeId);
    store.createdAtMs.set(idx, now);
    store.updatedAtMs.set(idx, now);

    const nodeId = store.nodeIdFor(idx);
    swarm.updatedAtMs = now;
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "node.spawned",
      timestampMs: now,
      nodeId,
      payload: {
        parentId: canonicalParentId,
        kind: KIND_LIST[kindCode],
        role: input.role,
        state: STATE_LIST[stateCode],
        depth: nextDepth,
      },
    });

    return store.materialize(swarmId, idx, false);
  }

  /**
   * Elastically expand a fractal tree up to `targetTotalNodes` (1,000 -> 1,000,000+ nodes)
   * maintaining bounded branching `k = swarm.branchingFactor`. Automatically promotes
   * intermediate layers into `squad-lead` holons and computes exact rollups in O(N).
   */
  expand(swarmId: string, input: ExpandSwarmInput): ExpandSwarmResult {
    const start = performance.now();
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const previousCount = store.count;
    const targetTotal = Math.max(previousCount, Math.floor(input.targetTotalNodes));
    if (targetTotal === previousCount) {
      return {
        swarmId,
        previousNodeCount: previousCount,
        currentNodeCount: store.count,
        spawnedCount: 0,
        maxDepthReached: store.maxDepthObserved,
        durationMs: Number((performance.now() - start).toFixed(3)),
      };
    }

    const k = swarm.branchingFactor;
    const workerRoleId = store.internRole(ownField(input, "workerRole") ?? "shard-worker");
    const leadRoleId = store.internRole(ownField(input, "leadRole") ?? "squad-lead");
    const tierCode = TIER_TO_CODE.get(ownField(input, "modelTier") ?? "auto-cheap") ?? 0;
    const stateCode =
      STATE_TO_CODE.get(ownField(input, "initialState") ?? "running") ?? STATE_RUNNING;
    const prov = ownField(input, "computeProvider");
    const provCode = prov !== undefined ? (PROVIDER_TO_CODE.get(prov) ?? 0) : 0;
    const workerKind = KIND_TO_CODE.get("worker") ?? 3;
    const leadKind = KIND_TO_CODE.get("squad-lead") ?? 2;

    store.ensureCapacity(targetTotal);

    const anchorId = ownField(input, "parentNodeId") ?? swarm.rootNodeId;
    const anchorIdx = store.resolveIdx(anchorId);
    if (anchorIdx < 0) {
      throw new Error(`Expansion anchor node ${anchorId} not found in swarm ${swarmId}`);
    }

    // BFS queue over existing + newly added indices respecting bounded branching factor k.
    const queue = new Int32Array(targetTotal);
    let qHead = 0;
    let qTail = 0;

    if (anchorIdx === 0) {
      for (let i = 0; i < store.count; i += 1) {
        if ((store.childCount[i] ?? 0) < k && (store.depth[i] ?? 0) < swarm.maxDepth) {
          queue[qTail] = i;
          qTail += 1;
        }
      }
    } else {
      queue[qTail] = anchorIdx;
      qTail += 1;
    }

    while (store.count < targetTotal && qHead < qTail) {
      const parentIdx = queue[qHead] ?? -1;
      qHead += 1;
      if (parentIdx < 0) continue;
      const pDepth = store.depth[parentIdx] ?? 0;
      if (pDepth >= swarm.maxDepth) continue;

      // If a former leaf worker now gains children, elevate it to a squad-lead holon.
      if (parentIdx > 0 && store.kind[parentIdx] === workerKind) {
        store.kind[parentIdx] = leadKind;
        store.roleId[parentIdx] = leadRoleId;
      }

      const existingChildren = store.childCount[parentIdx] ?? 0;
      const slots = Math.min(k - existingChildren, targetTotal - store.count);
      const childDepth = pDepth + 1;

      for (let s = 0; s < slots; s += 1) {
        const newIdx = store.appendNode(
          parentIdx,
          childDepth,
          workerKind,
          stateCode,
          tierCode,
          provCode,
          workerRoleId,
          undefined,
          false,
        );
        if (childDepth < swarm.maxDepth && qTail < targetTotal) {
          queue[qTail] = newIdx;
          qTail += 1;
        }
      }
    }

    store.recomputeAllRollups();
    const now = Date.now();
    swarm.updatedAtMs = now;

    const spawnedCount = store.count - previousCount;
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.expanded",
      timestampMs: now,
      nodeId: anchorId,
      payload: {
        previousNodeCount: previousCount,
        currentNodeCount: store.count,
        spawnedCount,
        branchingFactor: k,
        maxDepthReached: store.maxDepthObserved,
      },
    });

    return {
      swarmId,
      previousNodeCount: previousCount,
      currentNodeCount: store.count,
      spawnedCount,
      maxDepthReached: store.maxDepthObserved,
      durationMs: Number((performance.now() - start).toFixed(3)),
    };
  }

  /** Elastic scale up (waking hibernated nodes first, then `expand`) or scale down. */
  scale(
    swarmId: string,
    desiredActiveNodes: number,
    computeProvider?: ComputeProviderKind,
  ): ExpandSwarmResult {
    const start = performance.now();
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const target = Math.max(1, Math.floor(desiredActiveNodes));
    const previousCount = store.count;
    let activeNow = (store.state[0] === STATE_RUNNING ? 1 : 0) + (store.activeDesc[0] ?? 0);

    // Scale up: wake hibernated nodes first before spawning brand-new nodes.
    if (activeNow < target) {
      let woke = 0;
      for (let i = 1; i < store.count && activeNow < target; i += 1) {
        if (store.state[i] === STATE_HIBERNATED) {
          store.state[i] = STATE_RUNNING;
          activeNow += 1;
          woke += 1;
        }
      }
      if (woke > 0) {
        store.recomputeAllRollups();
      }
      const deficit = target - activeNow;
      if (deficit > 0) {
        const expanded = this.expand(swarmId, {
          targetTotalNodes: store.count + deficit,
          ...(computeProvider !== undefined ? { computeProvider } : {}),
        });
        return {
          ...expanded,
          previousNodeCount: previousCount,
        };
      }
      const now = Date.now();
      swarm.updatedAtMs = now;
      this.eventStore.append({
        eventId: `evt_${randomUUID()}`,
        swarmId,
        kind: "swarm.scaled",
        timestampMs: now,
        payload: { desiredActiveNodes: target, currentNodeCount: store.count, wokeCount: woke },
      });
      return {
        swarmId,
        previousNodeCount: previousCount,
        currentNodeCount: store.count,
        spawnedCount: 0,
        maxDepthReached: store.maxDepthObserved,
        durationMs: Number((performance.now() - start).toFixed(3)),
      };
    }

    // Scale down: hibernate trailing active leaves beyond `target` without losing history.
    for (let i = store.count - 1; i >= 1 && activeNow > target; i -= 1) {
      if (store.state[i] === STATE_RUNNING && (store.childCount[i] ?? 0) === 0) {
        store.state[i] = STATE_HIBERNATED;
        activeNow -= 1;
      }
    }
    store.recomputeAllRollups();
    const now = Date.now();
    swarm.updatedAtMs = now;

    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.scaled",
      timestampMs: now,
      payload: { desiredActiveNodes: target, currentNodeCount: store.count },
    });

    return {
      swarmId,
      previousNodeCount: previousCount,
      currentNodeCount: store.count,
      spawnedCount: 0,
      maxDepthReached: store.maxDepthObserved,
      durationMs: Number((performance.now() - start).toFixed(3)),
    };
  }

  /** Update a single node's lifecycle state with O(log_k N) upward rollup propagation. */
  updateNodeStatus(swarmId: string, nodeId: string, nextState: SwarmNodeState): FractalNodeRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const idx = store.resolveIdx(nodeId);
    if (idx < 0) {
      throw new Error(`Node ${nodeId} not found in swarm ${swarmId}`);
    }
    const prevCode = store.state[idx] ?? 0;
    const nextCode = STATE_TO_CODE.get(nextState) ?? 0;
    if (prevCode !== nextCode) {
      store.state[idx] = nextCode;
      const pIdx = store.parentIdx[idx] ?? -1;
      if (pIdx >= 0) {
        store.propagateDeltaUpward(pIdx, 0, prevCode, -1, 0);
        store.propagateDeltaUpward(pIdx, 0, nextCode, 1, 0);
      }
      const now = Date.now();
      store.updatedAtMs.set(idx, now);
      swarm.updatedAtMs = now;
      this.eventStore.append({
        eventId: `evt_${randomUUID()}`,
        swarmId,
        kind: "node.state",
        timestampMs: now,
        nodeId,
        payload: { previousState: STATE_LIST[prevCode], nextState },
      });
    }
    return store.materialize(swarmId, idx, false);
  }

  /** Record an O(1) summary digest on a node (lead rollup digest) and log event. */
  recordNodeDigest(swarmId: string, nodeId: string, digest: string): FractalNodeRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const idx = store.resolveIdx(nodeId);
    if (idx < 0) {
      throw new Error(`Node ${nodeId} not found in swarm ${swarmId}`);
    }
    const now = Date.now();
    store.digests.set(idx, digest);
    store.updatedAtMs.set(idx, now);
    swarm.updatedAtMs = now;
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "node.digest",
      timestampMs: now,
      nodeId,
      payload: { digest },
    });
    return store.materialize(swarmId, idx, false);
  }

  /** Record a verified or failed blind-verifier proof rollup on a node and its ancestors. */
  recordNodeProof(swarmId: string, nodeId: string, verified: boolean): void {
    const store = this.requireStore(swarmId);
    const idx = store.resolveIdx(nodeId);
    if (idx < 0) {
      throw new Error(`Node ${nodeId} not found in swarm ${swarmId}`);
    }
    let cursor = idx;
    while (cursor >= 0) {
      if (verified) {
        store.verifiedProofs[cursor] = (store.verifiedProofs[cursor] ?? 0) + 1;
      } else {
        store.failedProofs[cursor] = (store.failedProofs[cursor] ?? 0) + 1;
      }
      cursor = store.parentIdx[cursor] ?? -1;
    }
  }

  /** Bind a compute provider & compute node ID to a swarm node and update O(1) `computeMix`. */
  assignCompute(
    swarmId: string,
    nodeId: string,
    provider: ComputeProviderKind,
    computeNodeId: string,
  ): void {
    const store = this.requireStore(swarmId);
    const idx = store.resolveIdx(nodeId);
    if (idx < 0) {
      throw new Error(`Node ${nodeId} not found in swarm ${swarmId}`);
    }
    const prevProv = store.provider[idx] ?? 0;
    const nextProv = PROVIDER_TO_CODE.get(provider) ?? 0;
    if (prevProv !== nextProv) {
      store.providerCounts[prevProv] = Math.max(0, (store.providerCounts[prevProv] ?? 0) - 1);
      store.providerCounts[nextProv] = (store.providerCounts[nextProv] ?? 0) + 1;
      store.provider[idx] = nextProv;
    }
    store.computeNodeIds.set(idx, computeNodeId);
  }

  /** Mark a subtree as pruned and release its unused budget sub-leases & file leases. */
  prune(swarmId: string, nodeId: string): number {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const rootIdx = store.resolveIdx(nodeId);
    if (rootIdx <= 0) {
      throw new Error(`Cannot prune missing or root node ${nodeId}`);
    }
    const stack: number[] = [rootIdx];
    let prunedCount = 0;
    while (stack.length > 0) {
      const idx = stack.pop();
      if (idx === undefined) continue;
      if (store.state[idx] !== STATE_PRUNED) {
        store.state[idx] = STATE_PRUNED;
        prunedCount += 1;
        const id = store.nodeIdFor(idx);
        this.leases.releaseAllForHolder(swarmId, id);
      }
      let c = store.firstChildIdx[idx] ?? -1;
      while (c >= 0) {
        stack.push(c);
        c = store.nextSiblingIdx[c] ?? -1;
      }
    }
    if (this.budget.getAccount(nodeId) !== undefined) {
      this.budget.releaseUnused(nodeId);
    }
    store.recomputeAllRollups();
    const now = Date.now();
    swarm.updatedAtMs = now;
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "node.pruned",
      timestampMs: now,
      nodeId,
      payload: { prunedCount },
    });
    return prunedCount;
  }

  /** Hibernate a swarm (pausing all running nodes while keeping checkpoints & budget intact). */
  hibernate(swarmId: string): SwarmRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    for (let i = 0; i < store.count; i += 1) {
      if (store.state[i] === STATE_RUNNING || store.state[i] === STATE_WAITING) {
        store.state[i] = STATE_HIBERNATED;
      }
    }
    store.recomputeAllRollups();
    swarm.state = "hibernated";
    swarm.updatedAtMs = Date.now();
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.hibernated",
      timestampMs: swarm.updatedAtMs,
      payload: { nodeCount: store.count },
    });
    return { ...swarm };
  }

  /** Resume a hibernated or paused swarm back to active execution. */
  resume(swarmId: string): SwarmRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    if (swarm.state === "halted") {
      throw new Error(`Cannot resume halted swarm ${swarmId}`);
    }
    for (let i = 0; i < store.count; i += 1) {
      if (store.state[i] === STATE_HIBERNATED) {
        store.state[i] = STATE_RUNNING;
      }
    }
    store.recomputeAllRollups();
    swarm.state = "active";
    swarm.updatedAtMs = Date.now();
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.resumed",
      timestampMs: swarm.updatedAtMs,
      payload: { nodeCount: store.count },
    });
    return { ...swarm };
  }

  /** Emergency halt a swarm: aborts running workers, stops non-terminal nodes, releases leases. */
  halt(swarmId: string, reason = "operator halt"): SwarmRecord {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    for (let i = 0; i < store.count; i += 1) {
      const st = store.state[i] ?? 0;
      if (st !== STATE_COMPLETED && st !== STATE_FAILED && st !== STATE_PRUNED) {
        store.state[i] = STATE_HALTED;
      }
    }
    store.recomputeAllRollups();
    swarm.state = "halted";
    swarm.updatedAtMs = Date.now();

    // Immediately abort all registered in-flight worker AbortControllers for this swarm.
    const controllers = this.activeAbortControllers.get(swarmId);
    if (controllers !== undefined) {
      for (const ctrl of [...controllers]) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(`swarm halted: ${reason}`);
        }
      }
      this.activeAbortControllers.delete(swarmId);
    }
    for (const listener of [...this.haltListeners]) {
      try {
        listener(swarmId, reason);
      } catch {
        // Never allow one halt subscriber failure to block swarm halt completion.
      }
    }

    for (const lease of this.leases.listActive(swarmId)) {
      this.leases.release(lease.leaseId);
    }
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.halted",
      timestampMs: swarm.updatedAtMs,
      payload: { reason, nodeCount: store.count },
    });
    return { ...swarm };
  }

  /** Emit a tamper-evident SHA-256 checkpoint at the current event sequence number. */
  checkpoint(swarmId: string): SwarmCheckpoint {
    const swarm = this.requireSwarm(swarmId);
    const store = this.requireStore(swarmId);
    const atSeq = this.eventStore.latestSeq(swarmId);
    const now = Date.now();
    const rollup = store.rollupOf(0);
    const digestSha256 = createHash("sha256")
      .update(
        canonicalJson({
          swarmId,
          atSeq,
          nodeCount: store.count,
          state: swarm.state,
          rollup,
        }),
        "utf8",
      )
      .digest("hex");

    const cp: SwarmCheckpoint = {
      checkpointId: `ckpt_${randomUUID()}`,
      swarmId,
      atSeq,
      createdAtMs: now,
      nodeCount: store.count,
      state: swarm.state,
      digestSha256,
    };

    let list = this.checkpoints.get(swarmId);
    if (list === undefined) {
      list = [];
      this.checkpoints.set(swarmId, list);
    }
    list.push(cp);
    this.eventStore.append({
      eventId: `evt_${randomUUID()}`,
      swarmId,
      kind: "swarm.checkpoint",
      timestampMs: now,
      payload: {
        checkpointId: cp.checkpointId,
        atSeq: cp.atSeq,
        nodeCount: cp.nodeCount,
        digestSha256: cp.digestSha256,
      },
    });
    return cp;
  }

  /** List recorded checkpoints for a swarm. */
  listCheckpoints(swarmId: string): readonly SwarmCheckpoint[] {
    return this.checkpoints.get(swarmId) ?? [];
  }

  /** Deterministically reconstruct a swarm's structure and states from its `EventStore` log. */
  static replayFromEvents(eventStore: SwarmEventStore, swarmId: string): FractalSwarmEngine {
    const replayed = new FractalSwarmEngine({ eventStore: new InMemoryEventStore() });
    const events = eventStore.read(swarmId, 0, Number.MAX_SAFE_INTEGER);
    for (const evt of events) {
      const p = evt.payload;
      if (evt.kind === "swarm.created") {
        replayed.createSwarm({
          swarmId: evt.swarmId,
          label: String(p["label"] ?? evt.swarmId),
          objective: String(p["objective"] ?? ""),
          branchingFactor: Number(p["branchingFactor"] ?? DEFAULT_BRANCHING_FACTOR),
          maxDepth: Number(p["maxDepth"] ?? DEFAULT_MAX_DEPTH),
          budgetCapMicroUsd: BigInt(String(p["budgetCapMicroUsd"] ?? "10000000")),
        });
      } else if (evt.kind === "node.spawned" && evt.nodeId !== undefined) {
        replayed.spawnNode(evt.swarmId, {
          nodeId: evt.nodeId,
          parentId: String(p["parentId"] ?? `${evt.swarmId}:root`),
          kind: (p["kind"] as SwarmNodeKind | undefined) ?? "worker",
          role: String(p["role"] ?? "worker"),
          state: (p["state"] as SwarmNodeState | undefined) ?? "pending",
        });
      } else if (evt.kind === "swarm.expanded") {
        replayed.expand(evt.swarmId, {
          targetTotalNodes: Number(p["currentNodeCount"] ?? 1),
          ...(evt.nodeId !== undefined ? { parentNodeId: evt.nodeId } : {}),
        });
      } else if (evt.kind === "node.state" && evt.nodeId !== undefined) {
        replayed.updateNodeStatus(
          evt.swarmId,
          evt.nodeId,
          (p["nextState"] as SwarmNodeState | undefined) ?? "pending",
        );
      } else if (evt.kind === "node.digest" && evt.nodeId !== undefined) {
        replayed.recordNodeDigest(evt.swarmId, evt.nodeId, String(p["digest"] ?? ""));
      } else if (evt.kind === "node.pruned" && evt.nodeId !== undefined) {
        replayed.prune(evt.swarmId, evt.nodeId);
      } else if (evt.kind === "swarm.hibernated") {
        replayed.hibernate(evt.swarmId);
      } else if (evt.kind === "swarm.resumed") {
        replayed.resume(evt.swarmId);
      } else if (evt.kind === "swarm.halted") {
        replayed.halt(evt.swarmId, String(p["reason"] ?? "replayed halt"));
      }
    }
    return replayed;
  }

  /** Get top-level metadata for one swarm. */
  getSwarm(swarmId: string): SwarmRecord | undefined {
    const rec = this.swarms.get(swarmId);
    return rec !== undefined ? { ...rec } : undefined;
  }

  /** List all swarms managed by this engine. */
  listSwarms(): readonly SwarmRecord[] {
    return [...this.swarms.values()].map((s) => ({ ...s }));
  }

  /** Return exact total node count in O(1). */
  getNodeCount(swarmId: string): number {
    return this.requireStore(swarmId).count;
  }

  /** Materialize a single node record in O(deg(node)). */
  getNode(swarmId: string, nodeId: string, includeChildren = true): FractalNodeRecord | undefined {
    const store = this.stores.get(swarmId);
    if (store === undefined) return undefined;
    const idx = store.resolveIdx(nodeId);
    if (idx < 0) return undefined;
    return store.materialize(swarmId, idx, includeChildren);
  }

  /** Read O(1) rolled-up counters from the root node. */
  getRootRollup(swarmId: string): {
    readonly totalNodes: number;
    readonly rootState: SwarmNodeState;
    readonly maxDepth: number;
    readonly rollup: NodeRollup;
  } {
    const store = this.requireStore(swarmId);
    const rootStateCode = store.state[0] ?? 0;
    return {
      totalNodes: store.count,
      rootState: STATE_LIST[rootStateCode] ?? "running",
      maxDepth: store.maxDepthObserved,
      rollup: store.rollupOf(0),
    };
  }

  /** Return O(1) compute provider mix across all nodes in a swarm. */
  getComputeMix(swarmId: string): Readonly<Record<string, number>> {
    const store = this.requireStore(swarmId);
    const out: Record<string, number> = {};
    for (let i = 0; i < PROVIDER_LIST.length; i += 1) {
      const count = store.providerCounts[i] ?? 0;
      const name = PROVIDER_LIST[i];
      if (count > 0 && name !== undefined) {
        out[name] = count;
      }
    }
    return out;
  }

  /**
   * Lazy O(cursor + limit) child pagination over a parent node's intrusive sibling list.
   * Never scans the full 1M-node tree.
   */
  listChildrenPage(
    swarmId: string,
    parentId: string,
    options?: {
      readonly cursor?: number | undefined;
      readonly limit?: number | undefined;
      readonly stateFilter?: SwarmNodeState | undefined;
    },
  ): ChildrenPageResult {
    const store = this.requireStore(swarmId);
    const pIdx = store.resolveIdx(parentId);
    if (pIdx < 0) {
      throw new Error(`Parent node ${parentId} not found in swarm ${swarmId}`);
    }
    const cursor = Math.max(0, ownField(options, "cursor") ?? 0);
    const limit = Math.max(1, Math.min(200, ownField(options, "limit") ?? 50));
    const filterState = ownField(options, "stateFilter");
    const filterCode = filterState !== undefined ? STATE_TO_CODE.get(filterState) : undefined;
    const totalChildren = store.childCount[pIdx] ?? 0;

    const nodes: FractalNodeRecord[] = [];
    let c = store.firstChildIdx[pIdx] ?? -1;
    let matchedCount = 0;
    let hasMore = false;

    while (c >= 0) {
      const matches = filterCode === undefined || store.state[c] === filterCode;
      if (matches) {
        if (matchedCount >= cursor) {
          if (nodes.length < limit) {
            nodes.push(store.materialize(swarmId, c, false));
          } else {
            hasMore = true;
            break;
          }
        }
        matchedCount += 1;
      }
      c = store.nextSiblingIdx[c] ?? -1;
    }

    return {
      parentId,
      totalChildren: filterCode === undefined ? totalChildren : matchedCount + (hasMore ? 1 : 0),
      nodes,
      nextCursor: hasMore ? cursor + nodes.length : null,
    };
  }

  private requireSwarm(swarmId: string): SwarmRecord {
    const rec = this.swarms.get(swarmId);
    if (rec === undefined) {
      throw new Error(`Swarm ${swarmId} not found`);
    }
    return rec;
  }

  private requireStore(swarmId: string): CompactSwarmStore {
    const store = this.stores.get(swarmId);
    if (store === undefined) {
      throw new Error(`Swarm store ${swarmId} not found`);
    }
    return store;
  }
}
