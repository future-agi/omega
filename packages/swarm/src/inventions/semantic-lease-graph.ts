import { randomUUID } from "node:crypto";
import { codeUnitCompare, ownField, sha256Hex } from "./own-fields.js";

/**
 * Breakthrough #2: Symbol-Level & Cross-File Dependency Lease Broker + Topological Speculative
 * Merge Queue (SemanticLeaseGraph).
 *
 * Tracks normalized symbol-level leases and cross-file dependency edges, detects bidirectional
 * semantic signature/schema/route hazards (both provider->consumer and consumer->provider) plus
 * active-reader conflicts BEFORE workers write code, supports monotonic fencing tokens & lease
 * renewal, isolates contract listeners, and computes conflict-free topological merge waves.
 */

export type SemanticSymbolKind =
  | "function"
  | "interface"
  | "type"
  | "class"
  | "route"
  | "schema"
  | "export";

export type SemanticLeaseMode = "read" | "write" | "rename" | "delete";

export type DependencyEdgeKind =
  | "calls"
  | "imports-type"
  | "implements"
  | "http-route"
  | "db-schema";

export interface SymbolRef {
  readonly filePath: string;
  readonly symbolName: string;
  readonly kind?: SemanticSymbolKind;
}

export interface SemanticLeaseRequest {
  readonly holderNodeId: string;
  readonly filePath: string;
  readonly symbolName: string;
  readonly kind: SemanticSymbolKind;
  readonly mode: SemanticLeaseMode;
  readonly signatureHash: string;
  readonly signatureText?: string;
  readonly ttlMs?: number;
}

export interface SemanticLeaseRecord {
  readonly leaseId: string;
  readonly symbolKey: string;
  readonly holderNodeId: string;
  readonly filePath: string;
  readonly symbolName: string;
  readonly kind: SemanticSymbolKind;
  readonly mode: SemanticLeaseMode;
  readonly signatureHash: string;
  readonly signatureText?: string;
  readonly fencingToken?: number;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

export interface DependencyEdge {
  readonly consumerKey: string;
  readonly consumerFile: string;
  readonly consumerSymbol: string;
  readonly providerKey: string;
  readonly providerFile: string;
  readonly providerSymbol: string;
  readonly edgeKind: DependencyEdgeKind;
}

export interface SemanticConflictDetail {
  readonly conflictType:
    | "write-write-symbol"
    | "breaking-signature-hazard"
    | "rename-or-delete-active-consumer";
  readonly symbolKey: string;
  readonly conflictingHolderNodeId: string;
  readonly conflictingLeaseId: string;
  readonly dependencyPath: readonly string[];
  readonly reason: string;
}

export interface InterfaceChangeContract {
  readonly contractId: string;
  readonly providerKey: string;
  readonly providerFile: string;
  readonly providerSymbol: string;
  readonly authorNodeId: string;
  readonly previousSignatureHash: string;
  readonly nextSignatureHash: string;
  readonly signatureSummary: string;
  readonly impactedHolders: readonly string[];
  readonly impactedSymbols: readonly string[];
  readonly boardMessage: string;
  readonly publishedAtMs: number;
}

export interface SemanticLeaseOutcome {
  readonly granted: boolean;
  readonly lease?: SemanticLeaseRecord;
  readonly conflicts: readonly SemanticConflictDetail[];
  readonly broadcastContract?: InterfaceChangeContract;
}

export interface MergeBranchSpec {
  readonly branchId: string;
  readonly authorNodeId: string;
  readonly modifiedSymbols: readonly SymbolRef[];
  readonly consumedSymbols: readonly SymbolRef[];
}

export interface SemanticMergeWave {
  readonly waveIndex: number;
  readonly branchIds: readonly string[];
  readonly parallelizable: boolean;
}

export interface SemanticMergeWavePlan {
  readonly waves: readonly SemanticMergeWave[];
  readonly cyclicBranchIds: readonly string[];
  readonly edgesConsidered: number;
  readonly directWriteConflicts: readonly {
    readonly symbolKey: string;
    readonly branchIds: readonly string[];
  }[];
}

export type InterfaceContractListener = (contract: InterfaceChangeContract) => void;

const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 3_600_000;
const DEFAULT_TTL_MS = 60_000;
const MAX_CONTRACTS_STORED = 2_000;

function normalizeSymbolFilePath(raw: string): string {
  let normalized = raw.trim().replaceAll("\\", "/");
  while (normalized.includes("//")) {
    normalized = normalized.replaceAll("//", "/");
  }
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function validateAndClampTtl(rawTtl: number | undefined): number {
  const value = rawTtl ?? DEFAULT_TTL_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("semantic lease ttlMs must be a finite positive number");
  }
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.floor(value)));
}

export function makeSymbolKey(filePath: string, symbolName: string): string {
  return `${normalizeSymbolFilePath(filePath)}#${symbolName.trim()}`;
}

export class SemanticLeaseGraph {
  private readonly leasesBySymbol = new Map<string, Map<string, SemanticLeaseRecord>>();
  private readonly leasesById = new Map<string, SemanticLeaseRecord>();
  private readonly breakingLeaseIds = new Set<string>();
  private readonly providerToConsumers = new Map<string, Map<string, DependencyEdge>>();
  private readonly consumerToProviders = new Map<string, Map<string, DependencyEdge>>();
  private readonly latestSignatureBySymbol = new Map<string, string>();
  private readonly contracts: InterfaceChangeContract[] = [];
  private readonly listeners = new Set<InterfaceContractListener>();
  private readonly nowFn: () => number;
  private nextFencingToken = 1;

  constructor(options?: { readonly nowMs?: () => number }) {
    this.nowFn = ownField(options, "nowMs") ?? (() => Date.now());
  }

  /**
   * Subscribe to pre-write Interface-Change Contracts (e.g., to post straight to the Squad Board).
   */
  onContractBroadcast(listener: InterfaceContractListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Explicitly commit a verified merged signature hash as the authoritative baseline for a symbol.
   */
  commitSignature(filePath: string, symbolName: string, signatureHash: string): void {
    this.latestSignatureBySymbol.set(makeSymbolKey(filePath, symbolName), signatureHash);
  }

  /**
   * Register a directed dependency: consumer depends on provider (provider changes affect consumer).
   */
  registerDependency(
    consumer: SymbolRef,
    provider: SymbolRef,
    edgeKind: DependencyEdgeKind,
  ): DependencyEdge {
    const consumerFile = normalizeSymbolFilePath(consumer.filePath);
    const providerFile = normalizeSymbolFilePath(provider.filePath);
    const consumerKey = makeSymbolKey(consumerFile, consumer.symbolName);
    const providerKey = makeSymbolKey(providerFile, provider.symbolName);
    const edge: DependencyEdge = {
      consumerKey,
      consumerFile,
      consumerSymbol: consumer.symbolName,
      providerKey,
      providerFile,
      providerSymbol: provider.symbolName,
      edgeKind,
    };

    const consumers =
      this.providerToConsumers.get(providerKey) ?? new Map<string, DependencyEdge>();
    consumers.set(consumerKey, edge);
    this.providerToConsumers.set(providerKey, consumers);

    const providers =
      this.consumerToProviders.get(consumerKey) ?? new Map<string, DependencyEdge>();
    providers.set(providerKey, edge);
    this.consumerToProviders.set(consumerKey, providers);

    return edge;
  }

  /**
   * Drop expired leases before evaluating conflicts.
   */
  pruneExpired(): number {
    const currentMs = this.nowFn();
    let pruned = 0;
    for (const [leaseId, record] of this.leasesById.entries()) {
      if (record.expiresAtMs <= currentMs) {
        this.leasesById.delete(leaseId);
        this.breakingLeaseIds.delete(leaseId);
        const symbolMap = this.leasesBySymbol.get(record.symbolKey);
        if (symbolMap !== undefined) {
          symbolMap.delete(leaseId);
          if (symbolMap.size === 0) {
            this.leasesBySymbol.delete(record.symbolKey);
          }
        }
        pruned += 1;
      }
    }
    return pruned;
  }

  /**
   * Find all transitive downstream consumers of providerKey using cycle-safe BFS.
   */
  findDownstreamConsumers(providerKey: string): Map<string, readonly string[]> {
    const paths = new Map<string, readonly string[]>();
    const queue: { readonly key: string; readonly path: readonly string[] }[] = [
      { key: providerKey, path: [providerKey] },
    ];
    const visited = new Set<string>([providerKey]);

    let head = 0;
    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (current === undefined) break;
      const direct = this.providerToConsumers.get(current.key);
      if (direct === undefined) continue;
      for (const consumerKey of direct.keys()) {
        if (visited.has(consumerKey)) continue;
        visited.add(consumerKey);
        const nextPath = [...current.path, consumerKey];
        paths.set(consumerKey, nextPath);
        queue.push({ key: consumerKey, path: nextPath });
      }
    }
    return paths;
  }

  /**
   * Find all transitive upstream providers of consumerKey using cycle-safe BFS.
   */
  findUpstreamProviders(consumerKey: string): Map<string, readonly string[]> {
    const paths = new Map<string, readonly string[]>();
    const queue: { readonly key: string; readonly path: readonly string[] }[] = [
      { key: consumerKey, path: [consumerKey] },
    ];
    const visited = new Set<string>([consumerKey]);

    let head = 0;
    while (head < queue.length) {
      const current = queue[head];
      head += 1;
      if (current === undefined) break;
      const direct = this.consumerToProviders.get(current.key);
      if (direct === undefined) continue;
      for (const providerKey of direct.keys()) {
        if (visited.has(providerKey)) continue;
        visited.add(providerKey);
        const nextPath = [providerKey, ...current.path];
        paths.set(providerKey, nextPath);
        queue.push({ key: providerKey, path: nextPath });
      }
    }
    return paths;
  }

  /**
   * Acquire a symbol-level lease with pre-write write-write, active-reader, and bidirectional
   * transitive signature-change conflict checks. When a mutating lease changes a symbol's
   * signature hash or renames/deletes it, emits an InterfaceChangeContract to subscribers.
   */
  acquireSymbolLease(request: SemanticLeaseRequest): SemanticLeaseOutcome {
    this.pruneExpired();
    const ttlMs = validateAndClampTtl(ownField(request, "ttlMs"));
    const currentMs = this.nowFn();
    const normalizedFilePath = normalizeSymbolFilePath(request.filePath);
    const symbolKey = makeSymbolKey(normalizedFilePath, request.symbolName);
    const isMutating = request.mode !== "read";
    const previousHash = this.latestSignatureBySymbol.get(symbolKey);
    const signatureChanged =
      isMutating && previousHash !== undefined && previousHash !== request.signatureHash;
    const isDestructive = request.mode === "rename" || request.mode === "delete";

    const conflicts: SemanticConflictDetail[] = [];

    // 1. Direct symbol conflict check (including active reader conflicts).
    const activeOnSymbol = this.leasesBySymbol.get(symbolKey);
    if (activeOnSymbol !== undefined) {
      for (const existing of activeOnSymbol.values()) {
        if (existing.holderNodeId === request.holderNodeId) continue;
        if (isMutating && existing.mode !== "read") {
          conflicts.push({
            conflictType: "write-write-symbol",
            symbolKey,
            conflictingHolderNodeId: existing.holderNodeId,
            conflictingLeaseId: existing.leaseId,
            dependencyPath: [symbolKey],
            reason:
              `symbol ${symbolKey} already has active ${existing.mode} lease ` +
              `by ${existing.holderNodeId}`,
          });
        } else if (isMutating && existing.mode === "read" && (isDestructive || signatureChanged)) {
          conflicts.push({
            conflictType: isDestructive
              ? "rename-or-delete-active-consumer"
              : "breaking-signature-hazard",
            symbolKey,
            conflictingHolderNodeId: existing.holderNodeId,
            conflictingLeaseId: existing.leaseId,
            dependencyPath: [symbolKey],
            reason:
              `${request.mode} on ${symbolKey} conflicts with active read lease ` +
              `by ${existing.holderNodeId}`,
          });
        } else if (
          !isMutating &&
          existing.mode !== "read" &&
          (existing.mode === "rename" ||
            existing.mode === "delete" ||
            existing.signatureHash !== request.signatureHash)
        ) {
          conflicts.push({
            conflictType: "breaking-signature-hazard",
            symbolKey,
            conflictingHolderNodeId: existing.holderNodeId,
            conflictingLeaseId: existing.leaseId,
            dependencyPath: [symbolKey],
            reason:
              `symbol ${symbolKey} is being modified with a newer signature ` +
              `by ${existing.holderNodeId}`,
          });
        }
      }
    }

    // 2a. Transitive downstream dependency conflict check (provider mutated while consumer active).
    const impactedHolders = new Set<string>();
    const impactedSymbols = new Set<string>();

    if (isMutating && (signatureChanged || isDestructive)) {
      const downstream = this.findDownstreamConsumers(symbolKey);
      for (const [consumerKey, dependencyPath] of downstream.entries()) {
        const consumerLeases = this.leasesBySymbol.get(consumerKey);
        if (consumerLeases === undefined) continue;
        for (const consumerLease of consumerLeases.values()) {
          if (consumerLease.holderNodeId === request.holderNodeId) continue;
          impactedHolders.add(consumerLease.holderNodeId);
          impactedSymbols.add(consumerKey);
          conflicts.push({
            conflictType: isDestructive
              ? "rename-or-delete-active-consumer"
              : "breaking-signature-hazard",
            symbolKey: consumerKey,
            conflictingHolderNodeId: consumerLease.holderNodeId,
            conflictingLeaseId: consumerLease.leaseId,
            dependencyPath,
            reason:
              `${request.mode} on ${symbolKey} impacts active downstream consumer ` +
              `${consumerKey} held by ${consumerLease.holderNodeId}`,
          });
        }
      }
    }

    // 2b. Transitive upstream provider hazard check (consumer acquired while provider mutates).
    const upstream = this.findUpstreamProviders(symbolKey);
    for (const [providerKey, dependencyPath] of upstream.entries()) {
      const providerLeases = this.leasesBySymbol.get(providerKey);
      if (providerLeases === undefined) continue;
      for (const providerLease of providerLeases.values()) {
        if (providerLease.holderNodeId === request.holderNodeId) continue;
        if (providerLease.mode === "read") continue;
        const providerDestructive =
          providerLease.mode === "rename" || providerLease.mode === "delete";
        const providerBreaking = this.breakingLeaseIds.has(providerLease.leaseId);
        if (providerDestructive || providerBreaking) {
          conflicts.push({
            conflictType: providerDestructive
              ? "rename-or-delete-active-consumer"
              : "breaking-signature-hazard",
            symbolKey: providerKey,
            conflictingHolderNodeId: providerLease.holderNodeId,
            conflictingLeaseId: providerLease.leaseId,
            dependencyPath,
            reason:
              `upstream provider ${providerKey} has active ${providerLease.mode} lease by ` +
              `${providerLease.holderNodeId} impacting consumer ${symbolKey}`,
          });
        }
      }
    }

    // 3. Emit an Interface-Change Contract whenever a mutating lease changes a known signature.
    let broadcastContract: InterfaceChangeContract | undefined;
    if (isMutating && (signatureChanged || isDestructive)) {
      const holderList = [...impactedHolders].sort(codeUnitCompare);
      const symbolList = [...impactedSymbols].sort(codeUnitCompare);
      const mentions = holderList.map((id) => `@${id}`).join(" ");
      const sigSummary =
        request.signatureText ?? `${request.mode} ${request.kind} ${request.symbolName}`;
      const contract: InterfaceChangeContract = {
        contractId: `contract-${randomUUID()}`,
        providerKey: symbolKey,
        providerFile: normalizedFilePath,
        providerSymbol: request.symbolName,
        authorNodeId: request.holderNodeId,
        previousSignatureHash: previousHash ?? "none",
        nextSignatureHash: request.signatureHash,
        signatureSummary: sigSummary,
        impactedHolders: holderList,
        impactedSymbols: symbolList,
        boardMessage:
          `${mentions ? `${mentions} ` : ""}[interface-contract] ${symbolKey} changed ` +
          `(${sigSummary}); impacted: ${symbolList.join(", ") || "none"}`,
        publishedAtMs: currentMs,
      };
      this.contracts.push(contract);
      if (this.contracts.length > MAX_CONTRACTS_STORED) {
        this.contracts.splice(0, this.contracts.length - MAX_CONTRACTS_STORED);
      }
      for (const listener of this.listeners) {
        try {
          listener(contract);
        } catch {
          // Isolate listener exceptions so a subscriber error never aborts lease arbitration.
        }
      }
      broadcastContract = contract;
    }

    if (conflicts.length > 0) {
      return {
        granted: false,
        conflicts,
        ...(broadcastContract !== undefined ? { broadcastContract } : {}),
      };
    }

    const fencingToken = this.nextFencingToken;
    this.nextFencingToken += 1;
    const lease: SemanticLeaseRecord = {
      leaseId: `slease-${randomUUID()}`,
      symbolKey,
      holderNodeId: request.holderNodeId,
      filePath: normalizedFilePath,
      symbolName: request.symbolName,
      kind: request.kind,
      mode: request.mode,
      signatureHash: request.signatureHash,
      ...(request.signatureText !== undefined ? { signatureText: request.signatureText } : {}),
      fencingToken,
      acquiredAtMs: currentMs,
      expiresAtMs: currentMs + ttlMs,
    };

    const symbolMap = this.leasesBySymbol.get(symbolKey) ?? new Map<string, SemanticLeaseRecord>();
    symbolMap.set(lease.leaseId, lease);
    this.leasesBySymbol.set(symbolKey, symbolMap);
    this.leasesById.set(lease.leaseId, lease);
    if (isMutating && (signatureChanged || isDestructive)) {
      this.breakingLeaseIds.add(lease.leaseId);
    }

    // Prevent read leases from poisoning an already-established signature baseline.
    if (isMutating || !this.latestSignatureBySymbol.has(symbolKey)) {
      this.latestSignatureBySymbol.set(symbolKey, request.signatureHash);
    }

    return {
      granted: true,
      lease,
      conflicts: [],
      ...(broadcastContract !== undefined ? { broadcastContract } : {}),
    };
  }

  /**
   * Renew an active symbol lease for its verified holder, returning the updated lease record
   * or undefined if the lease has expired or belongs to another holder.
   */
  renewSymbolLease(
    leaseId: string,
    holderNodeId: string,
    ttlMs?: number,
  ): SemanticLeaseRecord | undefined {
    this.pruneExpired();
    const existing = this.leasesById.get(leaseId);
    if (existing === undefined || existing.holderNodeId !== holderNodeId) {
      return undefined;
    }
    const boundedTtl = validateAndClampTtl(ttlMs);
    const updated: SemanticLeaseRecord = {
      ...existing,
      expiresAtMs: this.nowFn() + boundedTtl,
    };
    this.leasesById.set(leaseId, updated);
    const symbolMap = this.leasesBySymbol.get(existing.symbolKey);
    if (symbolMap !== undefined) {
      symbolMap.set(leaseId, updated);
    }
    return updated;
  }

  /**
   * Release a lease. When `holderNodeId` is supplied, refuses to release another holder's lease.
   */
  releaseSymbolLease(leaseId: string, holderNodeId?: string): boolean {
    const existing = this.leasesById.get(leaseId);
    if (existing === undefined) return false;
    if (holderNodeId !== undefined && existing.holderNodeId !== holderNodeId) {
      return false;
    }
    this.leasesById.delete(leaseId);
    this.breakingLeaseIds.delete(leaseId);
    const symbolMap = this.leasesBySymbol.get(existing.symbolKey);
    if (symbolMap !== undefined) {
      symbolMap.delete(leaseId);
      if (symbolMap.size === 0) {
        this.leasesBySymbol.delete(existing.symbolKey);
      }
    }
    return true;
  }

  listActiveLeases(): readonly SemanticLeaseRecord[] {
    this.pruneExpired();
    return [...this.leasesById.values()];
  }

  listContracts(): readonly InterfaceChangeContract[] {
    return [...this.contracts];
  }

  /**
   * Compute conflict-free topological merge waves across candidate branches using Kahn's algorithm:
   * - Provider-before-consumer dependency edges are added FIRST so direct write-write tie-breaks
   *   never synthesize artificial cycles when a dependency order already exists.
   * - Mutual dependency cycles are isolated in `cyclicBranchIds` for explicit serialized merge.
   */
  planTopologicalMergeWaves(branches: readonly MergeBranchSpec[]): SemanticMergeWavePlan {
    const branchIds = branches.map((b) => b.branchId);
    const modifiedBySymbol = new Map<string, string[]>();
    const consumedByBranch = new Map<string, Set<string>>();
    const modifiedByBranch = new Map<string, Set<string>>();

    for (const branch of branches) {
      const modSet = new Set<string>();
      for (const sym of branch.modifiedSymbols) {
        const key = makeSymbolKey(sym.filePath, sym.symbolName);
        modSet.add(key);
        const list = modifiedBySymbol.get(key) ?? [];
        list.push(branch.branchId);
        modifiedBySymbol.set(key, list);
      }
      modifiedByBranch.set(branch.branchId, modSet);

      const consSet = new Set<string>();
      for (const sym of branch.consumedSymbols) {
        consSet.add(makeSymbolKey(sym.filePath, sym.symbolName));
      }
      consumedByBranch.set(branch.branchId, consSet);
    }

    const adjacency = new Map<string, Set<string>>();
    const inDegree = new Map<string, number>();
    for (const id of branchIds) {
      adjacency.set(id, new Set<string>());
      inDegree.set(id, 0);
    }

    let edgesConsidered = 0;
    const addOrderEdge = (before: string, after: string): void => {
      if (before === after) return;
      const targets = adjacency.get(before);
      if (targets === undefined || targets.has(after)) return;
      targets.add(after);
      inDegree.set(after, (inDegree.get(after) ?? 0) + 1);
      edgesConsidered += 1;
    };

    const hasPath = (start: string, goal: string): boolean => {
      const visited = new Set<string>([start]);
      const queue: string[] = [start];
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head];
        head += 1;
        if (cur === undefined) break;
        const nexts = adjacency.get(cur);
        if (nexts === undefined) continue;
        for (const nxt of nexts) {
          if (nxt === goal) return true;
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      return false;
    };

    // 1. Add provider-before-consumer dependency edges first.
    for (const branch of branches) {
      const consumed = consumedByBranch.get(branch.branchId) ?? new Set<string>();
      for (const consumedKey of consumed) {
        const providers = modifiedBySymbol.get(consumedKey) ?? [];
        for (const providerBranchId of providers) {
          addOrderEdge(providerBranchId, branch.branchId);
        }
      }

      const modified = modifiedByBranch.get(branch.branchId) ?? new Set<string>();
      for (const modKey of modified) {
        const registeredProviders = this.consumerToProviders.get(modKey);
        if (registeredProviders === undefined) continue;
        for (const providerSymKey of registeredProviders.keys()) {
          const providerBranches = modifiedBySymbol.get(providerSymKey) ?? [];
          for (const providerBranchId of providerBranches) {
            addOrderEdge(providerBranchId, branch.branchId);
          }
        }
      }
    }

    // 2. Serialize direct write-write collisions only where no dependency path already exists.
    const directWriteConflicts: {
      readonly symbolKey: string;
      readonly branchIds: readonly string[];
    }[] = [];
    for (const [symbolKey, writers] of modifiedBySymbol.entries()) {
      const uniqueWriters = [...new Set(writers)].sort(codeUnitCompare);
      if (uniqueWriters.length <= 1) continue;
      directWriteConflicts.push({ symbolKey, branchIds: uniqueWriters });
      for (let i = 0; i + 1 < uniqueWriters.length; i += 1) {
        const first = uniqueWriters[i];
        const second = uniqueWriters[i + 1];
        if (first === undefined || second === undefined) continue;
        if (hasPath(first, second) || hasPath(second, first)) continue;
        addOrderEdge(first, second);
      }
    }

    // 3. Wave-by-wave Kahn's topological sort.
    const waves: SemanticMergeWave[] = [];
    const scheduled = new Set<string>();
    let frontier = branchIds.filter((id) => (inDegree.get(id) ?? 0) === 0).sort(codeUnitCompare);

    while (frontier.length > 0) {
      const waveIndex = waves.length;
      waves.push({
        waveIndex,
        branchIds: frontier,
        parallelizable: frontier.length > 1,
      });

      const nextFrontier: string[] = [];
      for (const id of frontier) {
        scheduled.add(id);
        const dependents = adjacency.get(id);
        if (dependents === undefined) continue;
        for (const dep of dependents) {
          const nextDeg = (inDegree.get(dep) ?? 1) - 1;
          inDegree.set(dep, nextDeg);
          if (nextDeg === 0) {
            nextFrontier.push(dep);
          }
        }
      }
      frontier = nextFrontier.sort(codeUnitCompare);
    }

    const cyclicBranchIds = branchIds.filter((id) => !scheduled.has(id)).sort(codeUnitCompare);
    return {
      waves,
      cyclicBranchIds,
      edgesConsidered,
      directWriteConflicts,
    };
  }
}

export interface SemanticLeaseBenchmarkReport {
  readonly workersSimulated: number;
  readonly symbolCount: number;
  readonly dependencyEdges: number;
  readonly leaseOperations: number;
  readonly preWriteConflictsCaught: number;
  readonly silentConflictsWithoutGraph: number;
  readonly silentConflictRateWithGraphPct: number;
  readonly contractsBroadcast: number;
  readonly mergeWavesPlanned: number;
  readonly elapsedMs: number;
}

/**
 * Simulated benchmark helper comparing cross-file semantic hazard detection against
 * file-lock-only execution over 250 symbols and 200 cross-file dependency edges.
 */
export function runSemanticLeaseBenchmark(): SemanticLeaseBenchmarkReport {
  const start = performance.now();
  const graph = new SemanticLeaseGraph();
  const symbolCount = 250;
  const dependencyEdges = 200;

  for (let i = 0; i < dependencyEdges; i += 1) {
    const providerIdx = i % 50;
    const consumerIdx = 50 + i;
    graph.registerDependency(
      { filePath: `src/consumer-${consumerIdx}.ts`, symbolName: `useService${consumerIdx}` },
      { filePath: `src/provider-${providerIdx}.ts`, symbolName: `serviceApi${providerIdx}` },
      i % 3 === 0 ? "http-route" : i % 3 === 1 ? "db-schema" : "calls",
    );
  }

  let leaseOperations = 0;
  let preWriteConflictsCaught = 0;
  let silentConflictsWithoutGraph = 0;

  for (let i = 0; i < dependencyEdges; i += 1) {
    const consumerIdx = 50 + i;
    const sig = sha256Hex(`v1:useService${consumerIdx}`);
    graph.acquireSymbolLease({
      holderNodeId: `worker-consumer-${i}`,
      filePath: `src/consumer-${consumerIdx}.ts`,
      symbolName: `useService${consumerIdx}`,
      kind: "function",
      mode: "write",
      signatureHash: sig,
    });
    leaseOperations += 1;
  }

  for (let p = 0; p < 50; p += 1) {
    const init = graph.acquireSymbolLease({
      holderNodeId: `worker-init-${p}`,
      filePath: `src/provider-${p}.ts`,
      symbolName: `serviceApi${p}`,
      kind: "interface",
      mode: "read",
      signatureHash: sha256Hex(`v1:serviceApi${p}`),
    });
    if (init.lease !== undefined) {
      graph.releaseSymbolLease(init.lease.leaseId);
    }
    leaseOperations += 1;
  }

  for (let p = 0; p < 50; p += 1) {
    const outcome = graph.acquireSymbolLease({
      holderNodeId: `worker-provider-${p}`,
      filePath: `src/provider-${p}.ts`,
      symbolName: `serviceApi${p}`,
      kind: "interface",
      mode: "write",
      signatureHash: sha256Hex(`v2-breaking:serviceApi${p}`),
      signatureText: `serviceApi${p}(ctx, opts): Promise<ResultV2>`,
    });
    leaseOperations += 1;
    silentConflictsWithoutGraph += 1;
    if (!outcome.granted) {
      preWriteConflictsCaught += 1;
    }
  }

  const branches: MergeBranchSpec[] = [];
  for (let p = 0; p < 20; p += 1) {
    branches.push({
      branchId: `branch-provider-${p}`,
      authorNodeId: `worker-provider-${p}`,
      modifiedSymbols: [{ filePath: `src/provider-${p}.ts`, symbolName: `serviceApi${p}` }],
      consumedSymbols: [],
    });
  }
  for (let c = 0; c < 40; c += 1) {
    const providerIdx = c % 20;
    const consumerIdx = 50 + c;
    branches.push({
      branchId: `branch-consumer-${c}`,
      authorNodeId: `worker-consumer-${c}`,
      modifiedSymbols: [
        { filePath: `src/consumer-${consumerIdx}.ts`, symbolName: `useService${consumerIdx}` },
      ],
      consumedSymbols: [
        { filePath: `src/provider-${providerIdx}.ts`, symbolName: `serviceApi${providerIdx}` },
      ],
    });
  }

  const wavePlan = graph.planTopologicalMergeWaves(branches);
  const elapsedMs = Number((performance.now() - start).toFixed(2));
  const uncaughtConflicts = Math.max(0, silentConflictsWithoutGraph - preWriteConflictsCaught);
  const silentConflictRateWithGraphPct =
    silentConflictsWithoutGraph === 0
      ? 0
      : Number(((uncaughtConflicts / silentConflictsWithoutGraph) * 100).toFixed(2));

  return {
    workersSimulated: dependencyEdges + 50,
    symbolCount,
    dependencyEdges,
    leaseOperations,
    preWriteConflictsCaught,
    silentConflictsWithoutGraph,
    silentConflictRateWithGraphPct,
    contractsBroadcast: graph.listContracts().length,
    mergeWavesPlanned: wavePlan.waves.length,
    elapsedMs,
  };
}
