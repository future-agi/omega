/**
 * Semantic File-Lease Conflict Broker and Speculative Merge Queue.
 *
 * Prevents silent merge collisions across thousands of concurrent workers by
 * gating exclusive vs shared-read leases on file paths, directory prefixes,
 * globs, and semantic symbols, then partitioning verified patches into
 * conflict-free parallel merge waves.
 */

import { randomUUID } from "node:crypto";
import { ownField } from "./internal/own.js";
import type { FileLease, LeaseConflict, MergeCandidate, MergeWave } from "./types.js";

/** Request to acquire a file or symbol lease. */
export interface AcquireLeaseInput {
  readonly swarmId: string;
  readonly holderNodeId: string;
  readonly pathPattern: string;
  readonly symbols?: readonly string[] | undefined;
  readonly mode?: "exclusive" | "shared-read" | undefined;
  readonly ttlMs?: number | undefined;
  readonly nowMs?: number | undefined;
}

/** Result of attempting to acquire a lease. */
export interface AcquireLeaseResult {
  readonly acquired: boolean;
  readonly lease?: FileLease | undefined;
  readonly conflicts: readonly LeaseConflict[];
}

function normalizePattern(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Determine whether two file path or prefix/glob patterns can overlap. */
export function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizePattern(aRaw);
  const b = normalizePattern(bRaw);
  if (a === b) return true;
  const aBase = a.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  const bBase = b.replace(/\/\*\*$/, "").replace(/\/\*$/, "");
  const aWild = a.endsWith("/**") || a.endsWith("/*");
  const bWild = b.endsWith("/**") || b.endsWith("/*");

  if (aWild && (b === aBase || b.startsWith(`${aBase}/`))) return true;
  if (bWild && (a === bBase || a.startsWith(`${bBase}/`))) return true;
  if (aWild && bWild && (aBase.startsWith(`${bBase}/`) || bBase.startsWith(`${aBase}/`))) {
    return true;
  }
  return false;
}

function symbolsOverlap(
  a: readonly string[],
  b: readonly string[],
): { readonly overlaps: boolean; readonly shared: readonly string[] } {
  if (a.length === 0 || b.length === 0) {
    return { overlaps: true, shared: [] };
  }
  const setB = new Set(b);
  const shared = a.filter((item) => setB.has(item));
  return { overlaps: shared.length > 0, shared };
}

/** Semantic file-lease conflict broker and speculative merge-wave planner. */
export class FileLeaseBroker {
  private readonly leases = new Map<string, FileLease>();
  private readonly defaultTtlMs: number;

  constructor(defaultTtlMs = 300_000) {
    this.defaultTtlMs = defaultTtlMs;
  }

  /** Remove expired leases prior to conflict evaluation. */
  sweepExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        this.leases.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /** Detect conflicts against active leases without mutating broker state. */
  detectConflicts(input: AcquireLeaseInput): readonly LeaseConflict[] {
    const nowMs = ownField(input, "nowMs") ?? Date.now();
    this.sweepExpired(nowMs);
    const mode = ownField(input, "mode") ?? "exclusive";
    const requestedSymbols = ownField(input, "symbols") ?? [];
    const normalizedPath = normalizePattern(input.pathPattern);
    const conflicts: LeaseConflict[] = [];

    for (const active of this.leases.values()) {
      if (active.swarmId !== input.swarmId) continue;
      if (active.holderNodeId === input.holderNodeId) continue;
      if (mode === "shared-read" && active.mode === "shared-read") continue;
      if (!pathsOverlap(normalizedPath, active.pathPattern)) continue;
      const sym = symbolsOverlap(requestedSymbols, active.symbols);
      if (!sym.overlaps) continue;
      conflicts.push({
        requestedPath: normalizedPath,
        conflictingLeaseId: active.leaseId,
        conflictingHolderNodeId: active.holderNodeId,
        conflictingPath: active.pathPattern,
        overlappingSymbols: sym.shared,
        reason:
          sym.shared.length > 0
            ? `overlapping symbols (${sym.shared.join(", ")}) on ${active.pathPattern}`
            : `exclusive file lease held by ${active.holderNodeId} on ${active.pathPattern}`,
      });
    }
    return conflicts;
  }

  /** Attempt to acquire a semantic file/symbol lease, refusing cleanly on conflict. */
  acquire(input: AcquireLeaseInput): AcquireLeaseResult {
    const nowMs = ownField(input, "nowMs") ?? Date.now();
    const conflicts = this.detectConflicts({ ...input, nowMs });
    if (conflicts.length > 0) {
      return { acquired: false, conflicts };
    }
    const mode = ownField(input, "mode") ?? "exclusive";
    const ttlMs = ownField(input, "ttlMs") ?? this.defaultTtlMs;
    const symbols = [...(ownField(input, "symbols") ?? [])];
    const lease: FileLease = {
      leaseId: `lease_${randomUUID()}`,
      swarmId: input.swarmId,
      holderNodeId: input.holderNodeId,
      pathPattern: normalizePattern(input.pathPattern),
      symbols,
      mode,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + Math.max(1, ttlMs),
    };
    this.leases.set(lease.leaseId, lease);
    return { acquired: true, lease, conflicts: [] };
  }

  /** Extend the expiration timestamp of an active lease. */
  renew(leaseId: string, ttlMs = this.defaultTtlMs, nowMs = Date.now()): FileLease | null {
    this.sweepExpired(nowMs);
    const existing = this.leases.get(leaseId);
    if (existing === undefined) {
      return null;
    }
    const renewed: FileLease = {
      ...existing,
      expiresAtMs: nowMs + Math.max(1, ttlMs),
    };
    this.leases.set(leaseId, renewed);
    return renewed;
  }

  /** Release one lease by ID. */
  release(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }

  /** Release all active leases held by a specific worker node. */
  releaseAllForHolder(swarmId: string, holderNodeId: string): number {
    let released = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.swarmId === swarmId && lease.holderNodeId === holderNodeId) {
        this.leases.delete(id);
        released += 1;
      }
    }
    return released;
  }

  /** List active unexpired leases for a swarm (optionally filtered by holder). */
  listActive(swarmId: string, holderNodeId?: string, nowMs = Date.now()): readonly FileLease[] {
    this.sweepExpired(nowMs);
    const out: FileLease[] = [];
    for (const lease of this.leases.values()) {
      if (lease.swarmId !== swarmId) continue;
      if (holderNodeId !== undefined && lease.holderNodeId !== holderNodeId) continue;
      out.push(lease);
    }
    return out;
  }

  /**
   * Partition candidate patches into conflict-free speculative merge waves.
   * Only verified candidates are scheduled; higher priority merges earlier.
   */
  planMergeWaves(candidates: readonly MergeCandidate[]): readonly MergeWave[] {
    const eligible = candidates
      .filter((c) => c.verified)
      .slice()
      .sort(
        (a, b) =>
          (b.priority ?? 0) - (a.priority ?? 0) || a.candidateId.localeCompare(b.candidateId),
      );

    const waves: { candidates: MergeCandidate[]; paths: string[]; symbols: string[] }[] = [];

    for (const candidate of eligible) {
      const candPaths = candidate.touchedPaths.map(normalizePattern);
      const candSymbols = [...(candidate.touchedSymbols ?? [])];
      let placed = false;

      for (const wave of waves) {
        const hasPathCollision = candPaths.some((p) =>
          wave.paths.some((wp) => pathsOverlap(p, wp)),
        );
        if (!hasPathCollision) {
          wave.candidates.push(candidate);
          wave.paths.push(...candPaths);
          wave.symbols.push(...candSymbols);
          placed = true;
          break;
        }
        if (candSymbols.length > 0 && wave.symbols.length > 0) {
          const sym = symbolsOverlap(candSymbols, wave.symbols);
          if (!sym.overlaps) {
            wave.candidates.push(candidate);
            wave.paths.push(...candPaths);
            wave.symbols.push(...candSymbols);
            placed = true;
            break;
          }
        }
      }

      if (!placed) {
        waves.push({
          candidates: [candidate],
          paths: [...candPaths],
          symbols: [...candSymbols],
        });
      }
    }

    return waves.map((wave, index) => ({
      waveIndex: index,
      candidates: wave.candidates,
      touchedPaths: [...new Set(wave.paths)].sort(),
    }));
  }
}
