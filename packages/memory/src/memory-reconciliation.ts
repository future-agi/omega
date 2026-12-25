/**
 * memory-reconciliation.ts
 *
 * Protocol: omega-memory-reconciliation/v0
 *
 * The RECONCILIATION organ — the governed "sleep" step that makes memory BETTER,
 * not just smaller.
 *
 * Biological grounding:
 *   Sleep does not merely prune — it RE-ORGANISES. Episodic memories are
 *   abstracted into semantic knowledge (systems consolidation), contradictions
 *   are resolved, important memories are strengthened and trivial ones weakened
 *   (synaptic homeostasis). This module implements the computational analogue:
 *   three governed proposal operations that improve the memory population.
 *
 * Design invariants (identical to entropy / context-rot organs):
 *   - Default-OFF: nothing constructs this unless explicitly wired. An unwired
 *     run is byte-identical to a build without this module.
 *   - Pure / deterministic: no side effects, no Math.random, no wall-clock reads
 *     (clock injected via `now`). Any injected clusterer/embedder must also be
 *     deterministic for the overall call to be deterministic.
 *   - Advisory / proposal-only: `reconcileMemory` PROPOSES changes; it mutates
 *     NOTHING. Every proposal carries `applied: false` and a `reversible: true`
 *     flag. The consolidation-apply step (`applyConsolidation`) is the gated
 *     enactor.
 *   - Composed, not reimplemented: imports MemoryRecord / MemoryScope / MemoryKind
 *     from types.ts (read-only) and is composable with the consolidation-apply
 *     layer. Does NOT import from or edit memory.ts, memory-consolidation-apply.ts,
 *     or index.ts.
 *   - A /vN constant so callers can detect schema evolution.
 *
 * Three proposal operations
 * ─────────────────────────
 * 1. ABSTRACTION  — cluster related episodic memories by tag/keyword similarity
 *    (injected clusterer, default = deterministic tag+keyword grouper), then propose
 *    a SEMANTIC summary memory (the gist) that subsumes the cluster and cites all
 *    source ids. The originals are NOT deleted — only a proposal to add the summary
 *    and optionally demote the sources is emitted.
 *
 * 2. CONTRADICTION RESOLUTION — detect pairs of conflicting memories (via the
 *    `contradicts` metadata flag or a content-level opposing-claim signal) and
 *    propose: keep the more reliable / more recent record, flag the less-reliable
 *    one as `conflictResolved`. Never silently deletes either record.
 *
 * 3. RE-WEIGHTING (synaptic homeostasis) — propose importance deltas: strengthen
 *    frequently-recalled / high-value memories; weaken trivial / stale ones.
 *    The output is a list of `{ id, currentImportance, proposedImportance, delta }`
 *    items — never a mutation.
 */

import { createHash } from "node:crypto";
import type { MemoryRecord, MemoryScope } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Version identifier stamped on memory reconciliation results. */
export const OMEGA_MEMORY_RECONCILIATION_PROTOCOL =
  "omega-memory-reconciliation/v0" as const;

// ---------------------------------------------------------------------------
// Injected clusterer interface (default: deterministic tag/keyword grouper)
// ---------------------------------------------------------------------------

/**
 * A memory clusterer groups a flat list of records into clusters of related
 * records.  The default implementation uses tag overlap + keyword co-occurrence
 * (fully deterministic, no external dependencies).  Callers may inject an
 * embedding-based clusterer for richer semantic grouping.
 */
export interface MemoryClusterer {
  /**
   * Partition `records` into clusters of related items.
   * Each cluster is a non-empty array of MemoryRecord references.
   * A record may appear in at most one cluster (hard partition, not soft).
   * Singleton clusters (one member) are valid and will be skipped by the
   * abstraction step (no summary needed for a lone record).
   * Deterministic for identical inputs.
   */
  cluster(records: readonly MemoryRecord[]): readonly (readonly MemoryRecord[])[];
}

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

/**
 * An ABSTRACTION proposal: a semantic summary memory that subsumes a cluster of
 * episodic records.  The summary is a new record (not yet written anywhere) whose
 * kind will be "semantic".
 */
export interface AbstractionProposal {
  /** Stable identifier for this proposal (injected deterministically). */
  readonly proposalId: string;
  readonly operation: "abstraction";
  /** The proposed new semantic summary memory. */
  readonly semanticSummary: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> & {
    /** Proposed id for the new record (injected; not yet written). */
    readonly id: string;
    /** The kind is always "semantic" for an abstraction. */
    readonly kind: "semantic";
    /** The scope inherited from the majority of cluster members. */
    readonly scope: MemoryScope;
    /** Human-readable gist synthesised from the cluster content. */
    readonly content: string;
    /** Union of all cluster member tags. */
    readonly tags: string[];
    /** Importance = mean of cluster member importances, clamped to [0, 1]. */
    readonly importance: number;
  };
  /** Ids of the episodic source records this summary subsumes. */
  readonly sourceIds: readonly string[];
  /** Number of records in the cluster. */
  readonly clusterSize: number;
  /** Proposal is a pure proposal — nothing has been written. */
  readonly applied: false;
  /** The proposal can be discarded without side-effects (nothing was mutated). */
  readonly reversible: true;
}

/**
 * A CONTRADICTION RESOLUTION proposal: one record is preferred over another
 * based on reliability / recency.  Neither record is deleted — the less-reliable
 * record is flagged with a `conflict_resolved` metadata annotation in the proposal.
 */
export interface ContradictionResolutionProposal {
  readonly proposalId: string;
  readonly operation: "contradiction_resolution";
  /** Id of the record to KEEP (more reliable / more recent). */
  readonly keepId: string;
  /** Id of the record to FLAG as superseded (not deleted). */
  readonly flagId: string;
  /** How the winner was chosen. */
  readonly resolution: "prefer_recent" | "prefer_reliable" | "prefer_reliable_then_recent";
  /** Importance of the kept record (unchanged). */
  readonly keepImportance: number;
  /** Proposed metadata annotation to write onto the flagged record. */
  readonly flagAnnotation: {
    readonly conflict_resolved: true;
    readonly resolved_in_favor_of: string;
    readonly resolution: string;
    readonly flaggedAt: string; // ISO-8601 of the reconciliation run
  };
  /** Human-readable conflict description. */
  readonly conflictDescription: string;
  readonly applied: false;
  readonly reversible: true;
}

/**
 * A RE-WEIGHTING (synaptic homeostasis) proposal for a single record.
 * Importance deltas are bounded: strengthening never exceeds 1.0;
 * weakening never goes below 0.0.
 */
export interface ReweightingProposal {
  readonly proposalId: string;
  readonly operation: "reweighting";
  readonly recordId: string;
  readonly currentImportance: number;
  readonly proposedImportance: number;
  /** Signed delta (positive = strengthen, negative = weaken). */
  readonly delta: number;
  readonly reason: "strengthen_frequent" | "weaken_stale" | "weaken_trivial";
  readonly applied: false;
  readonly reversible: true;
}

/** Union of all proposal kinds. */
export type ReconciliationProposal =
  | AbstractionProposal
  | ContradictionResolutionProposal
  | ReweightingProposal;

// ---------------------------------------------------------------------------
// Contradiction detection signal
// ---------------------------------------------------------------------------

/**
 * Optional per-record signals the caller can inject to guide contradiction
 * detection beyond the built-in heuristics.
 *
 * - `contradictsPeerId`: the other record's id that this record conflicts with.
 * - `reliabilityScore`: 0..1 confidence/reliability (default: derived from importance).
 */
export interface ReconciliationSignal {
  readonly recordId: string;
  /** Explicit contradiction link to another record by id. */
  readonly contradictsPeerId?: string;
  /** 0..1 reliability/confidence override (higher = more trustworthy). */
  readonly reliabilityScore?: number;
  /**
   * Access/recall count — used for re-weighting.  Records recalled frequently
   * are candidates for importance strengthening.
   */
  readonly recallCount?: number;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Clock, id generation, clustering, signals, and thresholds used to propose memory reconciliation changes. */
export interface ReconcileMemoryOptions {
  /**
   * ISO-8601 timestamp for the reconciliation run.  Injected for determinism.
   * Defaults to `new Date().toISOString()` if omitted.
   */
  readonly now?: string;

  /**
   * Builds the ids for proposals and for the new records that abstraction proposals suggest. When omitted, ids
   * are `<prefix>_<first 12 hex characters of sha256("<prefix>:<index>")>`, which are stable within a run;
   * supply your own to control them.
   */
  readonly idFactory?: (prefix: string, index: number) => string;

  /**
   * Injected clusterer.  Defaults to the built-in deterministic tag/keyword
   * grouper when omitted.
   */
  readonly clusterer?: MemoryClusterer;

  /**
   * Per-record reconciliation signals (contradiction links, recall counts,
   * reliability overrides).  Keyed by record id.  When omitted, no record has
   * signals, so no record qualifies for recall-based strengthening.
   */
  readonly signals?: ReadonlyMap<string, ReconciliationSignal>;

  /**
   * Minimum cluster size to emit an abstraction proposal.  Clusters with fewer
   * members are skipped.  Default: 2.
   *
   * @default 2
   */
  readonly minClusterSize?: number;

  /**
   * Minimum Jaccard tag-overlap coefficient for the default clusterer to
   * consider two records "related".  Default: 0.25.  Ignored when `clusterer`
   * is set.
   *
   * @default 0.25
   */
  readonly tagSimilarityThreshold?: number;

  /**
   * Recall-count threshold at or above which a record is eligible for importance
   * strengthening (by 0.05 per recall, capped at `maxImportanceDelta`).  Default: 3.
   *
   * @default 3
   */
  readonly strengthenRecallThreshold?: number;

  /**
   * Importance value below which a record is considered "trivial" (weakening
   * candidate), provided it also has a low recall count.  Default: 0.2.
   *
   * @default 0.2
   */
  readonly trivialImportanceThreshold?: number;

  /**
   * Age in milliseconds above which a record is considered "stale" (weakening
   * candidate).  Uses `createdAt` as the age anchor.  Default: 30 days.
   *
   * @default 2592000000
   */
  readonly staleAgeMs?: number;

  /**
   * Maximum absolute importance delta applied per re-weighting proposal.
   * Default: 0.15.
   *
   * @default 0.15
   */
  readonly maxImportanceDelta?: number;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/** Unapplied reconciliation proposals, fingerprint, timestamp, and summary counts; applied is always false. */
export interface ReconciliationResult {
  readonly protocol: typeof OMEGA_MEMORY_RECONCILIATION_PROTOCOL;
  /** Unique fingerprint of the inputs + options (SHA-256 first 32 hex chars). */
  readonly fingerprint: string;
  /** ISO-8601 timestamp of this reconciliation run. */
  readonly reconciledAt: string;
  /** Total number of input records. */
  readonly inputRecordCount: number;

  // --- Operation 1: abstraction ---
  readonly abstractionProposals: readonly AbstractionProposal[];

  // --- Operation 2: contradiction resolution ---
  readonly contradictionResolutionProposals: readonly ContradictionResolutionProposal[];

  // --- Operation 3: re-weighting ---
  readonly reweightingProposals: readonly ReweightingProposal[];

  /** All proposals in emission order (abstractions → contradictions → reweightings). */
  readonly allProposals: readonly ReconciliationProposal[];

  /**
   * Summary counts — a quick glance without iterating proposals.
   */
  readonly summary: {
    readonly abstractionCount: number;
    readonly contradictionCount: number;
    readonly reweightingCount: number;
    readonly totalProposals: number;
  };

  /**
   * INVARIANT: always false — reconcileMemory is a pure proposal component.
   * Nothing was mutated.
   */
  readonly applied: false;
  /**
   * INVARIANT: always true — no mutation means full reversibility at zero cost.
   */
  readonly reversible: true;
}

// ---------------------------------------------------------------------------
// Default deterministic tag/keyword clusterer
// ---------------------------------------------------------------------------

/**
 * Tokenise a string into lower-cased alphanumeric tokens (keywords).
 * Used by the default clusterer for keyword overlap scoring.
 */
function tokenize(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return new Set(tokens.filter((t) => t.length > 2)); // drop stop-word-length noise
}

/**
 * Jaccard similarity of two sets.
 */
function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1; // both empty → identical
  let intersection = 0;
  for (const v of a) {
    if (b.has(v)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** What two records are compared by. */
interface ComparedRecord {
  readonly tags: ReadonlySet<string>;
  readonly keywords: ReadonlySet<string>;
}

/**
 * Combined similarity score: average of tag-Jaccard and keyword-Jaccard.
 * Fully deterministic for identical inputs.
 */
function recordSimilarity(a: ComparedRecord, b: ComparedRecord): number {
  return (jaccard(a.tags, b.tags) + jaccard(a.keywords, b.keywords)) / 2;
}

/**
 * Default deterministic clusterer: single-link agglomerative with a
 * tag+keyword Jaccard threshold.  Stable across inputs (ties broken by id).
 */
class DefaultTagKeywordClusterer implements MemoryClusterer {
  constructor(private readonly threshold: number) {}

  cluster(records: readonly MemoryRecord[]): readonly (readonly MemoryRecord[])[] {
    return atOnce(this.inPieces(records));
  }

  *inPieces(records: readonly MemoryRecord[]): Pieces<readonly (readonly MemoryRecord[])[]> {
    // Work on a sorted copy so the output is order-independent.
    const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // Union-find for cluster assignment.
    const parent = new Map<string, string>();
    for (const r of sorted) parent.set(r.id, r.id);

    function find(id: string): string {
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      let root = parent.get(id)!;
      while (root !== id) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const grandparent = parent.get(root)!;
        parent.set(id, grandparent);
        id = root;
        root = grandparent;
      }
      return root;
    }

    function union(a: string, b: string): void {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        // Smaller id becomes root for determinism.
        if (ra < rb) {
          parent.set(rb, ra);
        } else {
          parent.set(ra, rb);
        }
      }
    }

    // Each record is read once: its text can be long, and it is compared with many others.
    const compared = yield* mapped(sorted, (r): ComparedRecord => ({ tags: new Set(r.tags), keywords: tokenize(r.content) }));

    // Compare candidate pairs and union those above threshold.
    // For large record sets, bound per-record comparisons via a tag/keyword inverted index
    // and skip pairs already in the same union-find component to avoid O(N^2) blowups.
    if (sorted.length <= 256) {
      for (let i = 0; i < sorted.length; i++) {
        const a = sorted[i]!;
        yield;
        for (let j = i + 1; j < sorted.length; j++) {
          const b = sorted[j]!;
          if (find(a.id) === find(b.id)) continue;
          if (recordSimilarity(compared[i]!, compared[j]!) >= this.threshold) {
            union(a.id, b.id);
          }
        }
      }
    } else {
      const postingLists = new Map<string, number[]>();
      const MAX_POSTING_NEIGHBORS = 32;
      for (let i = 0; i < sorted.length; i++) {
        const rec = sorted[i]!;
        const seen = new Set<number>(); // two records can share many words, and are compared once
        const tokens = new Set<string>();
        for (const tag of rec.tags) {
          const t = tag.trim().toLowerCase();
          if (t.length > 0) tokens.add(`tag:${t}`);
        }
        for (const word of rec.content.toLowerCase().split(/[^a-z0-9]+/)) {
          if (word.length >= 3) tokens.add(`kw:${word}`);
        }
        for (const tok of tokens) {
          yield;
          let list = postingLists.get(tok);
          if (list === undefined) {
            list = [];
            postingLists.set(tok, list);
          }
          // Compare against up to MAX_POSTING_NEIGHBORS recent entries sharing this token.
          const start = Math.max(0, list.length - MAX_POSTING_NEIGHBORS);
          for (let k = start; k < list.length; k++) {
            const otherIdx = list[k]!;
            if (seen.has(otherIdx)) continue;
            seen.add(otherIdx);
            const other = sorted[otherIdx]!;
            if (find(rec.id) === find(other.id)) continue;
            if (recordSimilarity(compared[otherIdx]!, compared[i]!) >= this.threshold) {
              union(other.id, rec.id);
            }
          }
          list.push(i);
        }
      }
    }

    // Group by root.
    const groups = new Map<string, MemoryRecord[]>();
    for (const [index, r] of sorted.entries()) {
      if (index % 200 === 0) yield;
      const root = find(r.id);
      const group = groups.get(root) ?? [];
      group.push(r);
      groups.set(root, group);
    }

    // Sort groups by root id for stable output.
    return [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, members]) => members);
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

/** The SHA-256 of the JSON of `{ memories, options }`. */
function* fingerprintOf(memories: readonly MemoryRecord[], options: ReconcileMemoryOptions): Pieces<string> {
  const hash = createHash("sha256").update('{"memories":[');
  for (const [index, record] of memories.entries()) {
    if (index % 50 === 0) yield;
    hash.update(`${index === 0 ? "" : ","}${JSON.stringify(ownJsonCopy(record))}`);
  }
  return hash.update(`],"options":${JSON.stringify(ownJsonCopy(options))}}`).digest("hex").slice(0, 32);
}

function majorityScope(records: readonly MemoryRecord[]): MemoryScope {
  const counts = new Map<MemoryScope, number>();
  for (const r of records) {
    counts.set(r.scope, (counts.get(r.scope) ?? 0) + 1);
  }
  let best: MemoryScope = "agent";
  let bestCount = 0;
  for (const [scope, count] of counts) {
    if (count > bestCount || (count === bestCount && scope < best)) {
      best = scope;
      bestCount = count;
    }
  }
  return best;
}

function gistContent(records: readonly MemoryRecord[]): string {
  // Build a gist by taking the most-important record's content as the lead,
  // then noting the count and common tags.  Fully deterministic.
  let lead = records[0];
  if (!lead) return "";
  for (const record of records) {
    const order =
      lead.importance - record.importance ||
      (lead.createdAt ?? "").localeCompare(record.createdAt ?? "") ||
      (record.id < lead.id ? -1 : 1);
    if (order < 0) lead = record;
  }
  const allTags = [...new Set(records.flatMap((r) => r.tags))].sort();
  const tagNote = allTags.length > 0 ? ` [topics: ${allTags.join(", ")}]` : "";
  return `[Abstract of ${records.length} related memories] ${lead.content}${tagNote}`;
}

function meanImportance(records: readonly MemoryRecord[]): number {
  if (records.length === 0) return 0;
  const sum = records.reduce((s, r) => s + r.importance, 0);
  return clamp01(sum / records.length);
}

function allTags(records: readonly MemoryRecord[]): string[] {
  return [...new Set(records.flatMap((r) => r.tags))].sort();
}

// ---------------------------------------------------------------------------
// Operation 1: Abstraction
// ---------------------------------------------------------------------------

function* buildAbstractionProposals(
  records: readonly MemoryRecord[],
  clusterer: MemoryClusterer,
  minClusterSize: number,
  now: string,
  idFactory: (prefix: string, index: number) => string
): Pieces<AbstractionProposal[]> {
  const clusters = clusterer instanceof DefaultTagKeywordClusterer ? yield* clusterer.inPieces(records) : clusterer.cluster(records);
  const proposals: AbstractionProposal[] = [];
  let idx = 0;

  for (const cluster of clusters) {
    yield;
    if (cluster.length < minClusterSize) continue;

    const scope = majorityScope(cluster);
    const content = gistContent(cluster);
    const importance = meanImportance(cluster);
    const tags = allTags(cluster);
    const sourceIds = cluster.map((r) => r.id).sort();
    const proposalId = idFactory("mrec_abs", idx);
    const summaryId = idFactory("mrec_sem", idx);
    idx++;

    proposals.push({
      proposalId,
      operation: "abstraction",
      semanticSummary: {
        id: summaryId,
        kind: "semantic" as const,
        scope,
        content,
        tags,
        importance,
        metadata: {
          _reconciliation: {
            protocol: OMEGA_MEMORY_RECONCILIATION_PROTOCOL,
            sourceIds,
            reconciledAt: now,
            clusterSize: cluster.length
          }
        }
      },
      sourceIds,
      clusterSize: cluster.length,
      applied: false,
      reversible: true
    });
  }

  return proposals;
}

// ---------------------------------------------------------------------------
// Operation 2: Contradiction resolution
// ---------------------------------------------------------------------------

/**
 * A "contradicts" signal may be:
 *   (a) An explicit `contradictsPeerId` in the caller-injected signals map.
 *   (b) A `contradicts: true` flag in the record's metadata (set by entropy.ts
 *       or similar organs).
 */
function extractContradictionPairs(
  records: readonly MemoryRecord[],
  signals: ReadonlyMap<string, ReconciliationSignal>
): Array<[MemoryRecord, MemoryRecord]> {
  const byId = new Map(records.map((r) => [r.id, r]));
  const seen = new Set<string>(); // "a:b" canonical pairs already emitted
  const pairs: Array<[MemoryRecord, MemoryRecord]> = [];

  // Explicit signal-based links
  for (const [recordId, sig] of signals) {
    if (!sig.contradictsPeerId) continue;
    const a = byId.get(recordId);
    const b = byId.get(sig.contradictsPeerId);
    if (!a || !b) continue;
    const key = [a.id, b.id].sort().join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([a, b]);
  }

  // Metadata-based contradiction flag (e.g. set by entropy organ or prior analysis)
  for (const r of records) {
    const meta = r.metadata ?? {};
    if (meta["contradicts"] !== true) continue;
    // Look for a peer via metadata.contradicts_peer_id
    const peerId = meta["contradicts_peer_id"];
    if (typeof peerId !== "string") continue;
    const peer = byId.get(peerId);
    if (!peer) continue;
    const key = [r.id, peerId].sort().join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([r, peer]);
  }

  return pairs;
}

function reliabilityOf(r: MemoryRecord, signals: ReadonlyMap<string, ReconciliationSignal>): number {
  const sig = signals.get(r.id);
  if (sig?.reliabilityScore !== undefined) return clamp01(sig.reliabilityScore);
  // Derive from importance as a reasonable default.
  return clamp01(r.importance);
}

function* buildContradictionProposals(
  records: readonly MemoryRecord[],
  signals: ReadonlyMap<string, ReconciliationSignal>,
  now: string,
  idFactory: (prefix: string, index: number) => string
): Pieces<ContradictionResolutionProposal[]> {
  const pairs = extractContradictionPairs(records, signals);
  const proposals: ContradictionResolutionProposal[] = [];

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    if (!pair) continue;
    yield;
    const [a, b] = pair;

    const relA = reliabilityOf(a, signals);
    const relB = reliabilityOf(b, signals);

    let keepId: string;
    let flagId: string;
    let resolution: ContradictionResolutionProposal["resolution"];

    if (Math.abs(relA - relB) > 0.01) {
      // Reliability differs meaningfully — prefer the more reliable record.
      if (relA >= relB) {
        keepId = a.id;
        flagId = b.id;
      } else {
        keepId = b.id;
        flagId = a.id;
      }
      resolution = "prefer_reliable";
    } else {
      // Reliability equal — fall back to recency (more recent updatedAt wins).
      const aTime = new Date(a.updatedAt).getTime();
      const bTime = new Date(b.updatedAt).getTime();
      if (aTime !== bTime) {
        if (aTime >= bTime) {
          keepId = a.id;
          flagId = b.id;
        } else {
          keepId = b.id;
          flagId = a.id;
        }
        resolution = "prefer_recent";
      } else {
        // Perfect tie — keep lexicographically smaller id for strict determinism.
        keepId = a.id < b.id ? a.id : b.id;
        flagId = keepId === a.id ? b.id : a.id;
        resolution = "prefer_reliable_then_recent";
      }
    }

    const keepRecord = records.find((r) => r.id === keepId);
    const proposalId = idFactory("mrec_con", i);

    proposals.push({
      proposalId,
      operation: "contradiction_resolution",
      keepId,
      flagId,
      resolution,
      keepImportance: keepRecord?.importance ?? 0,
      flagAnnotation: {
        conflict_resolved: true,
        resolved_in_favor_of: keepId,
        resolution,
        flaggedAt: now
      },
      conflictDescription:
        `Contradiction between records "${a.id}" and "${b.id}". ` +
        `Resolution: ${resolution} → keep "${keepId}", flag "${flagId}". ` +
        `Neither record is deleted (governed proposal only).`,
      applied: false,
      reversible: true
    });
  }

  return proposals;
}

// ---------------------------------------------------------------------------
// Operation 3: Re-weighting (synaptic homeostasis)
// ---------------------------------------------------------------------------

function* buildReweightingProposals(
  records: readonly MemoryRecord[],
  signals: ReadonlyMap<string, ReconciliationSignal>,
  now: string,
  strengthenRecallThreshold: number,
  trivialImportanceThreshold: number,
  staleAgeMs: number,
  maxDelta: number,
  idFactory: (prefix: string, index: number) => string
): Pieces<ReweightingProposal[]> {
  const nowMs = new Date(now).getTime();
  const proposals: ReweightingProposal[] = [];
  let idx = 0;

  for (const [index, r] of records.entries()) {
    if (index % 100 === 0) yield;
    const sig = signals.get(r.id);
    const recallCount = sig?.recallCount ?? 0;
    const ageMs = Math.max(0, nowMs - new Date(r.createdAt).getTime());

    // Strengthen: frequently-recalled records.
    if (recallCount >= strengthenRecallThreshold && r.importance < 1.0) {
      // Strengthen proportional to recall count, capped at maxDelta.
      const raw = Math.min(maxDelta, 0.05 * recallCount);
      const delta = Number(Math.min(maxDelta, raw).toFixed(4));
      const proposed = Number(clamp01(r.importance + delta).toFixed(4));
      if (proposed > r.importance) {
        proposals.push({
          proposalId: idFactory("mrec_rw", idx++),
          operation: "reweighting",
          recordId: r.id,
          currentImportance: r.importance,
          proposedImportance: proposed,
          delta: Number((proposed - r.importance).toFixed(4)),
          reason: "strengthen_frequent",
          applied: false,
          reversible: true
        });
        continue; // a record gets at most one reweighting proposal
      }
    }

    // Weaken stale records.
    if (ageMs > staleAgeMs && r.importance > 0) {
      const staleFraction = Math.min(1, ageMs / staleAgeMs - 1); // 0..1 beyond staleAgeMs
      const raw = staleFraction * maxDelta;
      const delta = -Number(Math.min(maxDelta, raw).toFixed(4));
      const proposed = Number(clamp01(r.importance + delta).toFixed(4));
      if (proposed < r.importance) {
        proposals.push({
          proposalId: idFactory("mrec_rw", idx++),
          operation: "reweighting",
          recordId: r.id,
          currentImportance: r.importance,
          proposedImportance: proposed,
          delta: Number((proposed - r.importance).toFixed(4)),
          reason: "weaken_stale",
          applied: false,
          reversible: true
        });
        continue;
      }
    }

    // Weaken trivial records (low importance + low recall).
    if (
      r.importance <= trivialImportanceThreshold &&
      recallCount < strengthenRecallThreshold &&
      r.importance > 0
    ) {
      const delta = -Number(Math.min(maxDelta, 0.05).toFixed(4));
      const proposed = Number(clamp01(r.importance + delta).toFixed(4));
      if (proposed < r.importance) {
        proposals.push({
          proposalId: idFactory("mrec_rw", idx++),
          operation: "reweighting",
          recordId: r.id,
          currentImportance: r.importance,
          proposedImportance: proposed,
          delta: Number((proposed - r.importance).toFixed(4)),
          reason: "weaken_trivial",
          applied: false,
          reversible: true
        });
      }
    }
  }

  return proposals;
}

// ---------------------------------------------------------------------------
// Default id factory
// ---------------------------------------------------------------------------

function defaultIdFactory(prefix: string, index: number): string {
  // Deterministic within a run: uses a SHA-256 of the prefix + index.
  const hash = createHash("sha256")
    .update(`${prefix}:${index}`)
    .digest("hex")
    .slice(0, 12);
  return `${prefix}_${hash}`;
}

// ---------------------------------------------------------------------------
// Main export: reconcileMemory
// ---------------------------------------------------------------------------

/**
 * Produce a governed RECONCILIATION PROPOSAL for a memory population.
 *
 * PURE / ADVISORY: this function NEVER mutates the input array or any external
 * store.  Every proposal in the result carries `applied: false` and
 * `reversible: true`.  The consolidation-apply layer (`applyConsolidation`) is
 * the gated enactor.
 *
 * Calling `reconcileMemory` is safe in any context (CI, test, read-only query)
 * without risk of side effects.
 *
 * @param memories - The memory population to reconcile.  Read-only; never mutated.
 * @param options  - Configuration (all fields optional).
 * @returns        - A ReconciliationResult containing all proposals.
 */
export function reconcileMemory(
  memories: readonly MemoryRecord[],
  options: ReconcileMemoryOptions = {}
): ReconciliationResult {
  return atOnce(reconcileMemoryInPieces(memories, options));
}

/** {@link reconcileMemory}, for a large population. */
export function* reconcileMemoryInPieces(
  memories: readonly MemoryRecord[],
  options: ReconcileMemoryOptions = {}
): Pieces<ReconciliationResult> {
  const now = options.now ?? new Date().toISOString();
  const idFactory = options.idFactory ?? defaultIdFactory;
  const minClusterSize = options.minClusterSize ?? 2;
  const tagSimilarityThreshold = options.tagSimilarityThreshold ?? 0.25;
  const signals = options.signals ?? new Map<string, ReconciliationSignal>();
  const strengthenRecallThreshold = options.strengthenRecallThreshold ?? 3;
  const trivialImportanceThreshold = options.trivialImportanceThreshold ?? 0.2;
  const staleAgeMs = options.staleAgeMs ?? 30 * 24 * 60 * 60 * 1000; // 30 days
  const maxImportanceDelta = options.maxImportanceDelta ?? 0.15;

  const clusterer =
    options.clusterer ?? new DefaultTagKeywordClusterer(tagSimilarityThreshold);

  const fingerprint = yield* fingerprintOf(memories, { ...options, now });

  // --- Operation 1: Abstraction ---
  const abstractionProposals = yield* buildAbstractionProposals(
    memories,
    clusterer,
    minClusterSize,
    now,
    idFactory
  );

  // --- Operation 2: Contradiction resolution ---
  const contradictionResolutionProposals = yield* buildContradictionProposals(
    memories,
    signals,
    now,
    idFactory
  );

  // --- Operation 3: Re-weighting ---
  const reweightingProposals = yield* buildReweightingProposals(
    memories,
    signals,
    now,
    strengthenRecallThreshold,
    trivialImportanceThreshold,
    staleAgeMs,
    maxImportanceDelta,
    idFactory
  );

  const allProposals: ReconciliationProposal[] = [
    ...abstractionProposals,
    ...contradictionResolutionProposals,
    ...reweightingProposals
  ];

  return {
    protocol: OMEGA_MEMORY_RECONCILIATION_PROTOCOL,
    fingerprint,
    reconciledAt: now,
    inputRecordCount: memories.length,
    abstractionProposals,
    contradictionResolutionProposals,
    reweightingProposals,
    allProposals,
    summary: {
      abstractionCount: abstractionProposals.length,
      contradictionCount: contradictionResolutionProposals.length,
      reweightingCount: reweightingProposals.length,
      totalProposals: allProposals.length
    },
    applied: false,
    reversible: true
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { atOnce, mapped, type Pieces } from "./internal/in-pieces.js";
import { ownJsonCopy } from "./internal/own-fields.js";
