/**
 * 4D.7 bounded compaction: a capped, provenance-preserving eviction of LOW-VALUE memory so the
 * event log does not grow without bound.
 *
 * "Low-value" is a conjunction, never a single axis: an event is a compaction candidate only when
 * it is BOTH decayed (older than `decayAgeMs` vs the run's `now`) AND never-validated (still tier
 * `unverified` - it never earned durability through the promotion gate) AND unused (not cited by
 * any live consolidation summary, so a rest cycle never found it worth consolidating). Validated
 * (durable) events are ALWAYS preserved - housekeeping must never outrank verification, mirroring
 * the retention lane's promoted-exempt law. Derived summaries (anything carrying `consolidatedFrom`)
 * are outputs, not inputs, and are never evicted here.
 *
 * ## Bounded + deterministic
 *
 * Each run evicts at most `maxEvictions` candidates, oldest first (by `recordedAt`, then `seq`), so
 * one sweep can never tombstone an unbounded slice and the newest low-value memory survives longest.
 * Every disposition is decided FIRST on an immutable snapshot, then applied exclusively through the
 * log's own tombstone verb (`append({kind:"delete", ...})`) - never file surgery. The eviction thus
 * becomes part of the hash-chained, auditable record: a compacted event leaves a tombstone with a
 * reason, never a silent drop, and the tombstone (the compliance trail) outlives the content it
 * removed. `dryRun` reports the identical partition without appending anything.
 *
 * WHY this is distinct from 4D.6 retention: retention sweeps on ANY satisfied per-scope-kind rule
 * (age OR overflow OR tier floor). Compaction is the narrower, self-bounding janitor: it targets
 * only memory that is decayed AND unverified AND unused, capped per run, to keep the log's size in
 * check without ever touching earned or still-fresh knowledge.
 */

import { nowIso } from "../internal/id.js";
import type { OmegaMemoryScopeRef } from "../contracts.js";
import type { MemoryEvent, MemoryEventKind, MemoryEventLog } from "../event-log/index.js";
import { CONSOLIDATED_FROM_KEY, failMgmt } from "./types.js";

/** Content kinds a compaction run may examine. Control events (the audit trail) are never touched. */
const CONTENT_KINDS: readonly MemoryEventKind[] = ["observe", "claim", "lesson", "consolidate"];

/** Stable producer identity for the tombstones a compaction run appends. */
const COMPACTION_PRODUCER = { id: "memory-mgmt/compaction", source: "runtime" as const };

/** Policy for one bounded compaction run. */
export interface MemoryCompactionPolicy {
  /**
   * Optional scope filter (matched by exact `scope.id`). Omit to compact across every scope in the
   * log (the daemon poller passes one scope per tick).
   */
  readonly scope?: OmegaMemoryScopeRef;
  /**
   * Age in milliseconds, measured to the run's `now`, after which an event counts as decayed and may be
   * evicted. Must be finite and not negative.
   */
  readonly decayAgeMs: number;
  /** Maximum evictions in one run, oldest first. Must be a non-negative integer. */
  readonly maxEvictions: number;
  /**
   * Keep unverified events that a live consolidation summary cites, treating them as used. Set `false` to
   * compact them too: the summaries still cite them, and the tombstone keeps the provenance.
   *
   * @default true
   */
  readonly protectConsolidatedSources?: boolean;
}

/** Options for {@link compactLowValueMemories}. */
export interface MemoryCompactionRunOptions {
  /**
   * A clock returning an ISO-8601 timestamp, used for age checks and tombstone times. Defaults to the system
   * clock.
   */
  readonly now?: () => string;
  /**
   * Report what would be evicted without writing any tombstones.
   *
   * @default false
   */
  readonly dryRun?: boolean;
}

/** Receipt of one compaction run. All arrays hold event ids in `seq` order. */
export interface MemoryCompactionReport {
  readonly dryRun: boolean;
  /** The scope id filter applied, or `undefined` when the run spanned every scope. */
  readonly scopeId?: string;
  /** Live content events examined (in scope, not deleted, not a derived summary). */
  readonly examined: readonly string[];
  /** Low-value events tombstoned this run (or that WOULD be, under `dryRun`), capped at `maxEvictions`. */
  readonly evicted: readonly string[];
  /** Validated (durable) events past decay that were preserved: verification outranks housekeeping. */
  readonly protected: readonly string[];
  /** Examined but not evicted: still fresh, still used, or beyond the per-run cap. */
  readonly retained: readonly string[];
  /** Tombstone (delete) event ids appended this run. Empty under `dryRun`. */
  readonly tombstones: readonly string[];
}

/**
 * Apply a bounded compaction pass to `log`: tombstone at most `policy.maxEvictions` low-value
 * (decayed + unverified + unused) content events via the log's own `delete` verb, oldest first,
 * always preserving validated (durable) knowledge. Decide-then-apply over an immutable snapshot; a
 * `dryRun` returns the identical partition without appending. See the module header for the law.
 */
export function compactLowValueMemories(
  log: MemoryEventLog,
  policy: MemoryCompactionPolicy,
  options: MemoryCompactionRunOptions = {}
): MemoryCompactionReport {
  validatePolicy(policy);
  const dryRun = ownField(options, "dryRun") ?? false; // the run's own options and policy (P-POLL PP-32)
  const protectSources = policy.protectConsolidatedSources ?? true;
  const now = options.now ?? nowIso;
  const nowMs = Date.parse(now());
  if (Number.isNaN(nowMs)) {
    failMgmt("MMG_INVALID_POLICY", "compactLowValueMemories requires a clock that yields a parseable ISO timestamp.");
  }
  const scopeId = ownField(policy, "scope")?.id?.trim();

  // Snapshot first: every decision is made against one immutable view, so this run's own tombstones
  // can never feed back into its eligibility math.
  const events = [...log.list()].sort((a, b) => a.seq - b.seq);
  const cited = protectSources ? citedSources(log, events) : new Set<string>();

  const examined: MemoryEvent[] = [];
  const protectedIds: string[] = [];
  const retained: string[] = [];
  const candidates: MemoryEvent[] = [];

  for (const event of events) {
    if (!CONTENT_KINDS.includes(event.kind) || log.isDeleted(event.id)) {
      continue;
    }
    if (scopeId !== undefined && event.scope.id !== scopeId) {
      continue;
    }
    // Derived summaries are outputs, not inputs: they carry the consolidated value, never evicted here.
    if (event.metadata?.[CONSOLIDATED_FROM_KEY] !== undefined) {
      continue;
    }
    examined.push(event);
    const tier = log.effectiveTier(event.id) ?? "unverified";
    if (tier === "durable") {
      protectedIds.push(event.id); // Validated: preserved regardless of age.
      continue;
    }
    if (!isDecayed(event, nowMs, policy.decayAgeMs) || cited.has(event.id)) {
      retained.push(event.id); // Still fresh, or used (cited by a live summary).
      continue;
    }
    candidates.push(event);
  }

  // Bounded, oldest first: keep the newest low-value memory longest; anything over the cap is retained.
  const ordered = [...candidates].sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt) || a.seq - b.seq);
  const evictSet = new Set(ordered.slice(0, policy.maxEvictions).map((event) => event.id));
  for (const event of ordered.slice(policy.maxEvictions)) {
    retained.push(event.id);
  }

  const tombstones: string[] = [];
  if (!dryRun) {
    for (const event of events) {
      if (!evictSet.has(event.id)) {
        continue;
      }
      const tombstone = log.append({
        kind: "delete",
        scope: event.scope,
        producer: COMPACTION_PRODUCER,
        recordedAt: now(),
        targetEventId: event.id,
        reason: `compaction: decayed (> ${policy.decayAgeMs}ms) + never-validated + unused`
      });
      tombstones.push(tombstone.id);
    }
  }

  return {
    dryRun,
    ...(scopeId !== undefined ? { scopeId } : {}),
    examined: examined.map((event) => event.id),
    evicted: events.filter((event) => evictSet.has(event.id)).map((event) => event.id),
    protected: protectedIds,
    retained: retained.sort(bySeq(events)),
    tombstones
  };
}

/** Ids cited by the `consolidatedFrom` lineage of every LIVE (non-deleted) event: the used set. */
function citedSources(log: MemoryEventLog, events: readonly MemoryEvent[]): Set<string> {
  const cited = new Set<string>();
  for (const event of events) {
    if (log.isDeleted(event.id)) {
      continue;
    }
    const lineage = event.metadata?.[CONSOLIDATED_FROM_KEY];
    if (Array.isArray(lineage)) {
      for (const id of lineage) {
        if (typeof id === "string") {
          cited.add(id);
        }
      }
    }
  }
  return cited;
}

/** Fail closed AGAINST deletion: an unparseable `recordedAt` is never treated as decayed. */
function isDecayed(event: MemoryEvent, nowMs: number, decayAgeMs: number): boolean {
  const recordedMs = Date.parse(event.recordedAt);
  return !Number.isNaN(recordedMs) && nowMs - recordedMs > decayAgeMs;
}

/** A comparator that orders ids by their event `seq`, for stable `seq`-ordered report arrays. */
function bySeq(events: readonly MemoryEvent[]): (a: string, b: string) => number {
  const seqOf = new Map(events.map((event) => [event.id, event.seq]));
  return (a, b) => (seqOf.get(a) ?? 0) - (seqOf.get(b) ?? 0);
}

function validatePolicy(policy: MemoryCompactionPolicy): void {
  if (policy === undefined || typeof policy !== "object") {
    failMgmt("MMG_INVALID_POLICY", "compactLowValueMemories requires a policy object.");
  }
  if (!Number.isFinite(policy.decayAgeMs) || policy.decayAgeMs < 0) {
    failMgmt("MMG_INVALID_POLICY", "Compaction policy: decayAgeMs must be a non-negative finite number.");
  }
  if (!Number.isInteger(policy.maxEvictions) || policy.maxEvictions < 0) {
    failMgmt("MMG_INVALID_POLICY", "Compaction policy: maxEvictions must be a non-negative integer.");
  }
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../internal/own-fields.js";
