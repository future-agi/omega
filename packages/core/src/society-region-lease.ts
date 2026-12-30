/**
 * Omega Society File-Region Lease Protocol (`omega-society-region-lease/v1`).
 *
 * Prevents 3-way git merge conflicts when multiple autonomous agents edit the same repository
 * concurrently. Each agent follows a structured 3-phase handshake:
 *   1. Read-only recon -> announce planned files, symbols, and line ranges (`plan`).
 *   2. Pre-edit boundary negotiation -> atomically acquire disjoint region leases (`lease` / `negotiate`),
 *      enforcing a configurable unified-diff context margin (default 5 lines) so adjacent hunks
 *      cannot collide during `git apply` / `git merge`.
 *   3. Pre-commit verification -> verify unified diff hunks stay strictly inside active leases
 *      before broadcasting completion (`done`) and releasing leases (`release`).
 *
 * Transport-agnostic: works over in-memory channels, Omega's `SocietyMeshBus`, Redis, or any
 * message board implementing `RegionLeaseTransport`.
 *
 * Pure & deterministic: supports injected clock (`now`) and id generator (`idFactory`).
 */

import type { SocietyMeshBus } from "./society-mesh-bus.js";

/** Protocol identifier stamped on every `RegionLeaseEnvelope`. */
export const OMEGA_SOCIETY_REGION_LEASE_PROTOCOL = "omega-society-region-lease/v1" as const;

/** Default lease TTL in milliseconds (10 minutes). */
export const DEFAULT_REGION_LEASE_TTL_MS = 10 * 60 * 1_000;

/**
 * Default safety margin (in lines) around leased line ranges.
 * Standard unified diffs include 3 lines of surrounding context, so a 5-line margin guarantees
 * two non-overlapping leases in the same file remain 3-way merge-clean under `git merge`.
 */
export const DEFAULT_REGION_CONTEXT_MARGIN_LINES = 5;

/** 1-indexed inclusive line range within a file. */
export interface FileLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

/** Placement hint for resolving shared-file additions between peers. */
export type RegionPlacementHint = "top" | "bottom" | "helper_module" | "inline";

/** Caller-supplied claim over a file, line range, and/or set of symbols. */
export interface FileRegionClaim {
  readonly path: string;
  readonly range?: FileLineRange;
  readonly symbols?: readonly string[];
  readonly placement?: RegionPlacementHint;
  readonly note?: string;
}

/** Canonicalized form of a `FileRegionClaim` stored on active leases. */
export interface NormalizedFileRegionClaim {
  readonly path: string;
  readonly range?: FileLineRange;
  readonly symbols: readonly string[];
  readonly wholeFile: boolean;
  readonly placement: RegionPlacementHint;
  readonly note?: string;
}

/** An active, time-bounded file-region lease held by one agent. */
export interface FileRegionLease {
  readonly leaseId: string;
  readonly agentId: string;
  readonly claim: NormalizedFileRegionClaim;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
  readonly renewedCount: number;
}

/** Machine-readable reason why a requested claim conflicted with an existing lease. */
export type RegionConflictReason =
  "whole_file" | "line_overlap" | "adjacent_context_overlap" | "symbol_overlap";

/** Structured conflict report with deterministic disjoint-region suggestion. */
export interface RegionConflict {
  readonly requested: NormalizedFileRegionClaim;
  readonly conflictingLease: FileRegionLease;
  readonly reason: RegionConflictReason;
  readonly suggestedRange?: FileLineRange;
  readonly suggestedPlacement: RegionPlacementHint;
}

/** Outcome of an atomic `FileRegionLeaseCoordinator.acquire` call. */
export type LeaseAcquireResult =
  | {
      readonly ok: true;
      readonly leases: readonly FileRegionLease[];
    }
  | {
      readonly ok: false;
      readonly conflicts: readonly RegionConflict[];
      readonly suggestion: string;
    };

/** Live telemetry event emitted by `FileRegionLeaseCoordinator` for TUI/Console swarm views. */
export interface RegionLeaseTelemetryEvent {
  readonly type: "lease:acquired" | "lease:conflict" | "lease:expired";
  readonly timestampMs: number;
  readonly agentId?: string;
  readonly leases?: readonly FileRegionLease[];
  readonly conflicts?: readonly RegionConflict[];
  readonly expiredLeaseId?: string;
}

export type RegionLeaseTelemetryListener = (event: RegionLeaseTelemetryEvent) => void;

/** Point-in-time summary of active leases and prevented conflicts for TUI/Console dashboards. */
export interface RegionLeaseTelemetrySnapshot {
  readonly timestampMs: number;
  readonly activeLeaseCount: number;
  readonly activeAgentCount: number;
  readonly conflictsPrevented: number;
  readonly leasesByAgent: Readonly<Record<string, number>>;
}

/** Configuration options for `FileRegionLeaseCoordinator`. */
export interface FileRegionLeaseCoordinatorOptions {
  /** Default lease duration in ms when `acquire`/`renew` omits `ttlMs`. Default: 600,000 ms. */
  readonly defaultTtlMs?: number;
  /** Minimum untouched line gap required between two agents' line ranges in the same file. Default: 5. */
  readonly contextMarginLines?: number;
  /** Deterministic clock hook (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Deterministic lease id generator. */
  readonly idFactory?: () => string;
  /** Optional live telemetry listener for TUI/Console swarm views. */
  readonly onEvent?: RegionLeaseTelemetryListener;
}

/** Single modified hunk parsed from a unified `git diff`. */
export interface ParsedDiffHunk {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly isNewFile: boolean;
}

/** One boundary violation detected during pre-commit diff verification. */
export interface DiffBoundaryViolation {
  readonly hunk: ParsedDiffHunk;
  readonly reason: "unleased_file" | "outside_leased_range" | "overlaps_peer_lease";
  readonly conflictingLease?: FileRegionLease;
  readonly message: string;
}

/** Outcome of `FileRegionLeaseCoordinator.verifyDiffBoundaries`. */
export interface DiffBoundaryCheckResult {
  readonly ok: boolean;
  readonly hunks: readonly ParsedDiffHunk[];
  readonly violations: readonly DiffBoundaryViolation[];
}

/** Lifecycle phase of a `RegionLeaseEnvelope`. */
export type RegionLeasePhase = "plan" | "lease" | "negotiate" | "done" | "release";

/** Transport-agnostic message envelope exchanged between cooperating agents. */
export interface RegionLeaseEnvelope {
  readonly protocol: typeof OMEGA_SOCIETY_REGION_LEASE_PROTOCOL;
  readonly phase: RegionLeasePhase;
  readonly from: string;
  readonly to: string;
  readonly timestampMs: number;
  readonly claims: readonly NormalizedFileRegionClaim[];
  readonly summary: string;
  readonly conflicts?: readonly RegionConflict[];
  readonly diffHunks?: readonly ParsedDiffHunk[];
}

/** Minimal transport contract (implemented by in-memory, `SocietyMeshBus`, Redis, or Swarm Board). */
export interface RegionLeaseTransport {
  send(envelope: RegionLeaseEnvelope): Promise<void> | void;
  receive(
    agentId: string,
  ): Promise<readonly RegionLeaseEnvelope[]> | readonly RegionLeaseEnvelope[];
}

/** Minimal subset of Omega's `SocietyMeshBus` required by `createMeshBusRegionLeaseTransport`. */
export type RegionLeaseMeshBus = Pick<SocietyMeshBus, "send" | "inbox">;

/** Options for `buildRegionLeasePrompt`. */
export interface RegionLeasePromptOptions {
  readonly agentId: string;
  readonly peers: readonly string[];
  readonly sendCommand?: string;
  readonly receiveCommand?: string;
  readonly contextMarginLines?: number;
}

/** Normalize and validate a repository-relative POSIX path. */
export function normalizeLeasePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed) {
    throw new TypeError("Region lease path must be a non-empty string.");
  }
  const stripped = trimmed.replace(/^(?:\.\/|\/)+/, "").replace(/\/+/g, "/");
  const segments = stripped.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new TypeError(`Invalid region lease path: "${rawPath}"`);
  }
  return stripped;
}

/** Normalize and validate a `FileRegionClaim`. */
export function normalizeFileRegionClaim(claim: FileRegionClaim): NormalizedFileRegionClaim {
  const path = normalizeLeasePath(claim.path);
  let range: FileLineRange | undefined;
  if (claim.range !== undefined) {
    const { startLine, endLine } = claim.range;
    if (
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine
    ) {
      throw new RangeError(
        `Invalid line range [${startLine}, ${endLine}] for "${path}": expected integers with 1 <= startLine <= endLine.`,
      );
    }
    range = { startLine, endLine };
  }
  const symbolSet = new Set<string>();
  for (const sym of claim.symbols ?? []) {
    const clean = sym.trim();
    if (clean.length > 0) symbolSet.add(clean);
  }
  const symbols = [...symbolSet].sort();
  const wholeFile = range === undefined && symbols.length === 0;
  return {
    path,
    ...(range !== undefined ? { range } : {}),
    symbols,
    wholeFile,
    placement: claim.placement ?? "inline",
    ...(claim.note !== undefined ? { note: claim.note } : {}),
  };
}

/**
 * Parse a standard unified `git diff` into file-level modified hunks (using the base/old line coordinates
 * so they map directly onto the shared repository snapshot prior to 3-way merge).
 */
export function parseUnifiedDiffHunks(unifiedDiff: string): readonly ParsedDiffHunk[] {
  const hunks: ParsedDiffHunk[] = [];
  const lines = unifiedDiff.split(/\r?\n/);
  let currentPath: string | undefined;
  let isNewFile = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      currentPath = undefined;
      isNewFile = false;
      const bIdx = line.indexOf(" b/", "diff --git a/".length);
      if (bIdx !== -1) {
        const bPath = line.slice(bIdx + 3).trim();
        if (bPath.length > 0) {
          currentPath = normalizeLeasePath(bPath);
        }
      }
      continue;
    }
    if (line.startsWith("--- /dev/null")) {
      isNewFile = true;
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentPath = normalizeLeasePath(line.slice(6));
      continue;
    }
    if (line.startsWith("@@ ") && currentPath !== undefined) {
      // Standard unified diff header: @@ -oldStart[,oldCount] +newStart[,newCount] @@
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const oldStart = Number.parseInt(match[1] ?? "1", 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3] ?? "1", 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;

      const baseStart = isNewFile ? Math.max(1, newStart) : Math.max(1, oldStart);
      const span = isNewFile ? Math.max(1, newCount) : Math.max(1, oldCount);
      const baseEnd = baseStart + span - 1;
      hunks.push({
        path: currentPath,
        startLine: baseStart,
        endLine: baseEnd,
        isNewFile,
      });
    }
  }

  return hunks;
}

function detectClaimConflict(
  requested: NormalizedFileRegionClaim,
  existing: FileRegionLease,
  contextMarginLines: number,
): RegionConflict | undefined {
  if (requested.path !== existing.claim.path) return undefined;

  // 1. Whole-file exclusivity check
  if (requested.wholeFile || existing.claim.wholeFile) {
    return {
      requested,
      conflictingLease: existing,
      reason: "whole_file",
      suggestedPlacement: "helper_module",
    };
  }

  // 2. Symbol-level collision check
  if (requested.symbols.length > 0 && existing.claim.symbols.length > 0) {
    const existingSet = new Set(existing.claim.symbols);
    const overlaps = requested.symbols.some((sym) => existingSet.has(sym));
    if (overlaps) {
      return {
        requested,
        conflictingLease: existing,
        reason: "symbol_overlap",
        suggestedPlacement: "helper_module",
      };
    }
  }

  // 3. Line-range direct & adjacent unified-diff context overlap check
  if (requested.range !== undefined && existing.claim.range !== undefined) {
    const a = requested.range;
    const b = existing.claim.range;
    const directOverlap = a.startLine <= b.endLine && b.startLine <= a.endLine;
    const adjacentOverlap =
      !directOverlap &&
      a.startLine - contextMarginLines <= b.endLine &&
      b.startLine - contextMarginLines <= a.endLine;

    if (directOverlap || adjacentOverlap) {
      const span = a.endLine - a.startLine;
      const suggestedStart = b.endLine + contextMarginLines + 1;
      return {
        requested,
        conflictingLease: existing,
        reason: directOverlap ? "line_overlap" : "adjacent_context_overlap",
        suggestedRange: {
          startLine: suggestedStart,
          endLine: suggestedStart + span,
        },
        suggestedPlacement: existing.claim.placement === "top" ? "bottom" : "helper_module",
      };
    }
  }

  return undefined;
}

function formatConflictSuggestion(conflicts: readonly RegionConflict[]): string {
  return conflicts
    .map((c) => {
      const holder = c.conflictingLease.agentId;
      const file = c.requested.path;
      if (c.suggestedRange !== undefined) {
        return (
          `${file} (${c.reason} with ${holder}): shift edit to lines ` +
          `${c.suggestedRange.startLine}-${c.suggestedRange.endLine} (placement=${c.suggestedPlacement}) ` +
          `or extract into a dedicated helper module.`
        );
      }
      return `${file} (${c.reason} with ${holder}): move new logic into a dedicated helper module (placement=${c.suggestedPlacement}).`;
    })
    .join(" ");
}

/**
 * Deterministic, atomic coordinator for multi-agent file-region leases.
 *
 * Guarantees:
 * - Atomic acquisition: if any claim in a batch conflicts with another active agent's lease,
 *   zero leases are granted and structured `RegionConflict[]` + disjoint suggestions are returned.
 * - Automatic TTL expiry: expired leases are swept before every conflict check so stalled agents
 *   never deadlock peers.
 * - Context-margin protection: enforces a configurable line margin (default 5 lines) so 3-way
 *   `git merge` succeeds without adjacent-hunk conflicts.
 */
export class FileRegionLeaseCoordinator {
  private readonly defaultTtlMs: number;
  private readonly contextMarginLines: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly leases = new Map<string, FileRegionLease>();
  private readonly listeners = new Set<RegionLeaseTelemetryListener>();
  private conflictsPrevented = 0;
  private seq = 0;

  constructor(options: FileRegionLeaseCoordinatorOptions = {}) {
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
    const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_REGION_LEASE_TTL_MS;
    if (!Number.isFinite(defaultTtlMs) || defaultTtlMs <= 0) {
      throw new RangeError(`defaultTtlMs must be a positive finite number, got ${defaultTtlMs}`);
    }
    const contextMarginLines = options.contextMarginLines ?? DEFAULT_REGION_CONTEXT_MARGIN_LINES;
    if (!Number.isInteger(contextMarginLines) || contextMarginLines < 0) {
      throw new RangeError(
        `contextMarginLines must be a non-negative integer, got ${contextMarginLines}`,
      );
    }
    this.defaultTtlMs = defaultTtlMs;
    this.contextMarginLines = contextMarginLines;
    this.now = options.now ?? (() => Date.now());
    this.idFactory =
      options.idFactory ??
      (() => {
        this.seq += 1;
        return `lease-${this.seq}`;
      });
  }

  /** Subscribe to live region-lease telemetry events. Returns an unsubscribe function. */
  subscribe(listener: RegionLeaseTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Return a point-in-time telemetry snapshot for TUI/Console swarm dashboards. */
  getTelemetrySnapshot(): RegionLeaseTelemetrySnapshot {
    const active = this.activeLeases();
    const leasesByAgent: Record<string, number> = {};
    for (const lease of active) {
      leasesByAgent[lease.agentId] = (leasesByAgent[lease.agentId] ?? 0) + 1;
    }
    return {
      timestampMs: this.now(),
      activeLeaseCount: active.length,
      activeAgentCount: Object.keys(leasesByAgent).length,
      conflictsPrevented: this.conflictsPrevented,
      leasesByAgent,
    };
  }

  private emitTelemetry(event: RegionLeaseTelemetryEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** Remove all expired leases at the current clock instant. Returns number of leases evicted. */
  sweepExpired(): number {
    const t = this.now();
    let evicted = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.expiresAtMs <= t) {
        this.leases.delete(id);
        evicted += 1;
        this.emitTelemetry({
          type: "lease:expired",
          timestampMs: t,
          agentId: lease.agentId,
          expiredLeaseId: id,
        });
      }
    }
    return evicted;
  }

  /** Return all currently active leases, optionally filtered by `agentId` and/or `path`. */
  activeLeases(filter?: {
    readonly agentId?: string;
    readonly path?: string;
  }): readonly FileRegionLease[] {
    this.sweepExpired();
    const filterAgentId =
      filter !== undefined && Object.hasOwn(filter, "agentId") ? filter.agentId : undefined;
    const filterPath =
      filter !== undefined && Object.hasOwn(filter, "path") ? filter.path : undefined;
    const normPath = filterPath !== undefined ? normalizeLeasePath(filterPath) : undefined;
    const out: FileRegionLease[] = [];
    for (const lease of this.leases.values()) {
      if (filterAgentId !== undefined && lease.agentId !== filterAgentId) continue;
      if (normPath !== undefined && lease.claim.path !== normPath) continue;
      out.push(lease);
    }
    return out;
  }

  /** Read-only dry-run check of conflicts for `agentId` against all other agents' active leases. */
  checkConflicts(agentId: string, claims: readonly FileRegionClaim[]): readonly RegionConflict[] {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) throw new TypeError("agentId must be a non-empty string.");
    this.sweepExpired();
    const normalized = claims.map(normalizeFileRegionClaim);
    const conflicts: RegionConflict[] = [];
    for (const req of normalized) {
      for (const existing of this.leases.values()) {
        if (existing.agentId === cleanAgent) continue;
        const conflict = detectClaimConflict(req, existing, this.contextMarginLines);
        if (conflict !== undefined) {
          conflicts.push(conflict);
        }
      }
    }
    return conflicts;
  }

  /**
   * Atomically acquire leases for all `claims` on behalf of `agentId`.
   * If any claim conflicts with another active agent, no leases are added and `ok: false` is returned.
   */
  acquire(
    agentId: string,
    claims: readonly FileRegionClaim[],
    options?: { readonly ttlMs?: number },
  ): LeaseAcquireResult {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) throw new TypeError("agentId must be a non-empty string.");
    const ttlMs = options?.ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ttlMs must be a positive finite number, got ${ttlMs}`);
    }

    this.sweepExpired();
    const normalized = claims.map(normalizeFileRegionClaim);
    const conflicts: RegionConflict[] = [];
    for (const req of normalized) {
      for (const existing of this.leases.values()) {
        if (existing.agentId === cleanAgent) continue;
        const conflict = detectClaimConflict(req, existing, this.contextMarginLines);
        if (conflict !== undefined) {
          conflicts.push(conflict);
        }
      }
    }

    if (conflicts.length > 0) {
      this.conflictsPrevented += 1;
      this.emitTelemetry({
        type: "lease:conflict",
        timestampMs: this.now(),
        agentId: cleanAgent,
        conflicts,
      });
      return {
        ok: false,
        conflicts,
        suggestion: formatConflictSuggestion(conflicts),
      };
    }

    const acquiredAtMs = this.now();
    const expiresAtMs = acquiredAtMs + ttlMs;
    const granted: FileRegionLease[] = [];
    for (const claim of normalized) {
      const lease: FileRegionLease = {
        leaseId: this.idFactory(),
        agentId: cleanAgent,
        claim,
        acquiredAtMs,
        expiresAtMs,
        renewedCount: 0,
      };
      this.leases.set(lease.leaseId, lease);
      granted.push(lease);
    }

    if (granted.length > 0) {
      this.emitTelemetry({
        type: "lease:acquired",
        timestampMs: acquiredAtMs,
        agentId: cleanAgent,
        leases: granted,
      });
    }

    return { ok: true, leases: granted };
  }

  /** Renew active leases owned by `agentId` (all of them if `leaseIds` is omitted). */
  renew(agentId: string, leaseIds?: readonly string[], ttlMs?: number): readonly FileRegionLease[] {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) throw new TypeError("agentId must be a non-empty string.");
    const duration = ttlMs ?? this.defaultTtlMs;
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new RangeError(`ttlMs must be a positive finite number, got ${duration}`);
    }
    this.sweepExpired();
    const targetIds = leaseIds !== undefined ? new Set(leaseIds) : undefined;
    const nowMs = this.now();
    const renewed: FileRegionLease[] = [];

    for (const [id, lease] of this.leases.entries()) {
      if (lease.agentId !== cleanAgent) continue;
      if (targetIds !== undefined && !targetIds.has(id)) continue;
      const updated: FileRegionLease = {
        ...lease,
        expiresAtMs: nowMs + duration,
        renewedCount: lease.renewedCount + 1,
      };
      this.leases.set(id, updated);
      renewed.push(updated);
    }
    return renewed;
  }

  /** Release leases owned by `agentId` (all of them if `leaseIds` is omitted). Returns count released. */
  release(agentId: string, leaseIds?: readonly string[]): number {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) throw new TypeError("agentId must be a non-empty string.");
    const targetIds = leaseIds !== undefined ? new Set(leaseIds) : undefined;
    let released = 0;
    for (const [id, lease] of this.leases.entries()) {
      if (lease.agentId !== cleanAgent) continue;
      if (targetIds !== undefined && !targetIds.has(id)) continue;
      this.leases.delete(id);
      released += 1;
    }
    return released;
  }

  /**
   * Verify that every hunk in `unifiedDiff` respects `agentId`'s active leases and does not overlap
   * any peer's leased region (within `contextMarginLines`). Newly created files are allowed unless
   * a peer explicitly holds a lease on that exact path.
   */
  verifyDiffBoundaries(agentId: string, unifiedDiff: string): DiffBoundaryCheckResult {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) throw new TypeError("agentId must be a non-empty string.");
    this.sweepExpired();

    const hunks = parseUnifiedDiffHunks(unifiedDiff);
    const ownLeases = this.activeLeases({ agentId: cleanAgent });
    const peerLeases = [...this.leases.values()].filter((l) => l.agentId !== cleanAgent);
    const violations: DiffBoundaryViolation[] = [];

    for (const hunk of hunks) {
      // 1. Check against peer leases first (strongest merge-conflict guarantee).
      let peerViolation = false;
      for (const peer of peerLeases) {
        if (peer.claim.path !== hunk.path) continue;
        if (peer.claim.wholeFile) {
          violations.push({
            hunk,
            reason: "overlaps_peer_lease",
            conflictingLease: peer,
            message: `Hunk ${hunk.path}:${hunk.startLine}-${hunk.endLine} overlaps whole-file lease held by ${peer.agentId}.`,
          });
          peerViolation = true;
          break;
        }
        if (peer.claim.range !== undefined) {
          const b = peer.claim.range;
          const collides =
            hunk.startLine - this.contextMarginLines <= b.endLine &&
            b.startLine - this.contextMarginLines <= hunk.endLine;
          if (collides) {
            violations.push({
              hunk,
              reason: "overlaps_peer_lease",
              conflictingLease: peer,
              message: `Hunk ${hunk.path}:${hunk.startLine}-${hunk.endLine} collides with ${peer.agentId}'s lease (${b.startLine}-${b.endLine} +/- ${this.contextMarginLines} lines).`,
            });
            peerViolation = true;
            break;
          }
        }
      }
      if (peerViolation) continue;

      // Newly created helper modules that no peer has leased are always merge-safe.
      if (hunk.isNewFile) continue;

      // 2. Verify hunk is covered by one of `agentId`'s own leases.
      const ownForFile = ownLeases.filter((l) => l.claim.path === hunk.path);
      if (ownForFile.length === 0) {
        violations.push({
          hunk,
          reason: "unleased_file",
          message: `Hunk modifies unleased file ${hunk.path}:${hunk.startLine}-${hunk.endLine}.`,
        });
        continue;
      }

      const covered = ownForFile.some((lease) => {
        if (lease.claim.wholeFile || lease.claim.range === undefined) return true;
        return (
          hunk.startLine >= lease.claim.range.startLine && hunk.endLine <= lease.claim.range.endLine
        );
      });
      if (!covered) {
        violations.push({
          hunk,
          reason: "outside_leased_range",
          message: `Hunk ${hunk.path}:${hunk.startLine}-${hunk.endLine} extends outside ${cleanAgent}'s leased line ranges.`,
        });
      }
    }

    return {
      ok: violations.length === 0,
      hunks,
      violations,
    };
  }
}

/** Deterministic in-memory `RegionLeaseTransport` for local societies and unit tests. */
export class InMemoryRegionLeaseTransport implements RegionLeaseTransport {
  private readonly mailboxes = new Map<string, RegionLeaseEnvelope[]>();
  private readonly transcriptLog: RegionLeaseEnvelope[] = [];

  send(envelope: RegionLeaseEnvelope): void {
    this.transcriptLog.push(envelope);
    const box = this.mailboxes.get(envelope.to) ?? [];
    box.push(envelope);
    this.mailboxes.set(envelope.to, box);
  }

  receive(agentId: string): readonly RegionLeaseEnvelope[] {
    const box = this.mailboxes.get(agentId) ?? [];
    this.mailboxes.set(agentId, []);
    return box;
  }

  /** Full ordered audit log of every envelope transmitted through this transport. */
  history(): readonly RegionLeaseEnvelope[] {
    return [...this.transcriptLog];
  }
}

/**
 * Adapt Omega's `SocietyMeshBus` into a `RegionLeaseTransport` so File-Region Lease handshakes
 * ride directly over the native society mesh channel with deduplicated per-agent reads.
 */
export function createMeshBusRegionLeaseTransport(bus: RegionLeaseMeshBus): RegionLeaseTransport {
  const seenMessageIds = new Set<string>();
  return {
    send(envelope: RegionLeaseEnvelope): void {
      bus.send(envelope.from, envelope.to, JSON.stringify(envelope));
    },
    receive(agentId: string): readonly RegionLeaseEnvelope[] {
      const deliveries = bus.inbox(agentId);
      const envelopes: RegionLeaseEnvelope[] = [];
      for (const msg of deliveries) {
        if (seenMessageIds.has(msg.id)) continue;
        try {
          const parsed = JSON.parse(msg.content) as RegionLeaseEnvelope;
          if (parsed && parsed.protocol === OMEGA_SOCIETY_REGION_LEASE_PROTOCOL) {
            seenMessageIds.add(msg.id);
            envelopes.push(parsed);
          }
        } catch {
          // Ignore non-JSON or unrelated mesh messages.
        }
      }
      return envelopes;
    },
  };
}

/**
 * High-level 3-phase File-Region Lease Protocol orchestrator pairing a `FileRegionLeaseCoordinator`
 * with any `RegionLeaseTransport` (in-memory, `SocietyMeshBus`, Redis, or Swarm Board).
 */
export class RegionLeaseProtocol {
  private readonly coordinator: FileRegionLeaseCoordinator;
  private readonly transport: RegionLeaseTransport;
  private readonly now: () => number;

  constructor(
    coordinator: FileRegionLeaseCoordinator,
    transport: RegionLeaseTransport,
    options?: { readonly now?: () => number },
  ) {
    this.coordinator = coordinator;
    this.transport = transport;
    this.now = options?.now ?? (() => Date.now());
  }

  /** Phase 1/2: Broadcast read-only recon plan (`PLAN`) to all peers before modifying any file. */
  async publishPlan(
    agentId: string,
    peers: readonly string[],
    claims: readonly FileRegionClaim[],
    summary?: string,
  ): Promise<readonly RegionLeaseEnvelope[]> {
    const normalized = claims.map(normalizeFileRegionClaim);
    const timestampMs = this.now();
    const sent: RegionLeaseEnvelope[] = [];
    const text =
      summary ??
      `PLAN (${agentId}): ${normalized.map((c) => `${c.path}${c.range ? `:${c.range.startLine}-${c.range.endLine}` : ""}`).join(", ")}`;

    for (const peer of peers) {
      if (peer === agentId) continue;
      const env: RegionLeaseEnvelope = {
        protocol: OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
        phase: "plan",
        from: agentId,
        to: peer,
        timestampMs,
        claims: normalized,
        summary: text,
      };
      await this.transport.send(env);
      sent.push(env);
    }
    return sent;
  }

  /**
   * Phase 2: Drain incoming peer envelopes, attempt atomic lease acquisition, and notify peers
   * with either `lease` (granted) or `negotiate` (conflict + disjoint suggestion).
   */
  async negotiateAndAcquire(
    agentId: string,
    peers: readonly string[],
    claims: readonly FileRegionClaim[],
    options?: { readonly ttlMs?: number },
  ): Promise<{
    readonly inbox: readonly RegionLeaseEnvelope[];
    readonly result: LeaseAcquireResult;
  }> {
    const inbox = await this.transport.receive(agentId);
    const result = this.coordinator.acquire(agentId, claims, options);
    const normalized = claims.map(normalizeFileRegionClaim);
    const timestampMs = this.now();

    for (const peer of peers) {
      if (peer === agentId) continue;
      if (result.ok) {
        await this.transport.send({
          protocol: OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
          phase: "lease",
          from: agentId,
          to: peer,
          timestampMs,
          claims: normalized,
          summary: `LEASE (${agentId}): acquired ${result.leases.length} disjoint region(s).`,
        });
      } else {
        await this.transport.send({
          protocol: OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
          phase: "negotiate",
          from: agentId,
          to: peer,
          timestampMs,
          claims: normalized,
          conflicts: result.conflicts,
          summary: `NEGOTIATE (${agentId}): ${result.suggestion}`,
        });
      }
    }

    return { inbox, result };
  }

  /**
   * Phase 3: Verify `unifiedDiff` stays strictly within `agentId`'s active leases, broadcast `DONE`
   * to peers, and optionally release leases when verification passes.
   */
  async completeAndVerify(
    agentId: string,
    peers: readonly string[],
    unifiedDiff: string,
    options?: { readonly releaseOnSuccess?: boolean },
  ): Promise<DiffBoundaryCheckResult> {
    const check = this.coordinator.verifyDiffBoundaries(agentId, unifiedDiff);
    const timestampMs = this.now();
    const ownClaims = this.coordinator.activeLeases({ agentId }).map((l) => l.claim);

    if (check.ok) {
      for (const peer of peers) {
        if (peer === agentId) continue;
        await this.transport.send({
          protocol: OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
          phase: "done",
          from: agentId,
          to: peer,
          timestampMs,
          claims: ownClaims,
          diffHunks: check.hunks,
          summary: `DONE (${agentId}): verified ${check.hunks.length} diff hunk(s) within leased boundaries.`,
        });
      }
      if (options?.releaseOnSuccess !== false) {
        const count = this.coordinator.release(agentId);
        for (const peer of peers) {
          if (peer === agentId) continue;
          await this.transport.send({
            protocol: OMEGA_SOCIETY_REGION_LEASE_PROTOCOL,
            phase: "release",
            from: agentId,
            to: peer,
            timestampMs,
            claims: ownClaims,
            summary: `RELEASE (${agentId}): released ${count} lease(s).`,
          });
        }
      }
    }

    return check;
  }
}

/**
 * Generate the deterministic 3-phase File-Region Lease Handshake prompt for cooperating agents.
 * Uses lexicographic agent-id tie-breaking to assign non-adjacent top vs bottom placement zones
 * whenever two agents must add symbols to the same shared file.
 */
export function buildRegionLeasePrompt(options: RegionLeasePromptOptions): string {
  const { agentId, peers } = options;
  const sendCmd = options.sendCommand ?? "send_message";
  const recvCmd = options.receiveCommand ?? "read_messages";
  const margin = options.contextMarginLines ?? DEFAULT_REGION_CONTEXT_MARGIN_LINES;
  const peerList = peers.filter((p) => p !== agentId);
  const peerStr = peerList.length > 0 ? peerList.join(", ") : "peer";
  const firstPeer = peerList[0] ?? "peer";
  const isFirst = peerList.length === 0 || agentId.localeCompare(firstPeer) < 0;

  const placementRule = isFirst
    ? `as \`${agentId}\` place new additions near the TOP of the relevant section (leaving >=${margin} untouched lines below for \`${firstPeer}\`).`
    : `as \`${agentId}\` place new additions at the VERY BOTTOM of the file or in a dedicated new helper module (leaving upper lines untouched for \`${firstPeer}\`).`;

  return [
    "## Mandatory Merge-Conflict Prevention Protocol (File-Region Lease Handshake)",
    "",
    `Your changes and your peer's changes (\`${peerStr}\`) will be 3-way merged by \`git merge\`.`,
    `Overlapping edits within ${margin} lines of each other in the same file cause a merge conflict.`,
    `Follow this strict 3-phase protocol using \`${sendCmd}\` and \`${recvCmd}\`:`,
    "",
    "1. **Phase 1 — Read-Only Recon (BEFORE editing any file):**",
    "   Inspect the repository and identify the exact files, symbols, and line ranges you plan to edit.",
    "",
    "2. **Phase 2 — Pre-Edit Boundary Handshake (MANDATORY before modifying shared files):**",
    `   - Send your plan: \`${sendCmd} ${firstPeer} "PLAN (${agentId}): files=[...], symbols/lines=[...], new_helpers=[...]"\``,
    `   - Check for your peer's plan with \`${recvCmd}\` before editing any shared file.`,
    "   - **Disjoint Region Rule:** Whenever both agents touch the same file:",
    "     - Prefer placing new logic in a dedicated new helper module so the shared file only needs a tiny, non-adjacent hook.",
    `     - When both agents must add functions/imports/exports to the same file, ${placementRule}`,
    "     - NEVER reformat, sort, or touch unrelated imports, docstrings, or lines outside your leased region.",
    `   - Send a short \`LEASE (${agentId}): ...\` confirmation stating your exact non-overlapping edit zones.`,
    "",
    "3. **Phase 3 — Verify & Final Diff Handshake:**",
    "   - Implement your changes strictly inside your leased regions and run unit tests.",
    `   - Run \`git diff --stat\` and send \`${sendCmd} ${firstPeer} "DONE (${agentId}): <files & line ranges touched>"\`.`,
    `   - Check \`${recvCmd}\` one final time; if a peer touched adjacent lines in a shared file, move your insertion cleanly to avoid a 3-way merge conflict.`,
  ].join("\n");
}
