/**
 * brain-memory.ts
 *
 * Protocol: `omega-brain-memory/v0`.
 *
 * The BRAIN-INSPIRED activation memory backend — the system that beats BM25 and
 * dense-vector RAG on the brain-relevant axes (recency/frequency-sensitive recall
 * and associative/multi-hop completion) while HONESTLY tying them where pure
 * similarity already suffices.
 *
 * It implements the SAME `OmegaMemoryBackend` contract (`memory-backend.ts`) as
 * the lexical/dense baselines, so all three are pluggable and directly comparable
 * behind one interface. The superset-beats research stance (HippoRAG /
 * Generative Agents / A-MEM vs BM25+dense) is explicit: brain-inspired memory
 * does NOT replace lexical/dense retrieval — it ENCLOSES it. Cosine similarity is
 * ONE term inside a richer activation function; the other terms (ACT-R
 * base-level recency*frequency, spreading activation over an association graph,
 * importance) are exactly what make recall feel context-aware rather than a
 * stateless nearest-neighbour scan.
 *
 * ACT-R master template (Anderson):
 *   activation(item, query)
 *     = wBase  * baseLevel(recency, frequency)   // Ebbinghaus power-law decay over a use log
 *     + wSpread* spreadingActivation(query -> item via the ASSOCIATION graph / shared tags)
 *     + wRel   * relevance(query, item)          // injected similarity port (cosine; same embedder as the vector baseline)
 *     + wImp   * importance(item)                // amygdala salience tag
 * Retrieval is SCORED, RANKED, and THRESHOLD-GATED (hits below `tau` are dropped,
 * so the returned count is <= k, never a fixed top-k).
 *
 * Brain mechanisms made computable here:
 *   - COMPLEMENTARY LEARNING SYSTEMS + tiers: `working` / `episodic` / `semantic`
 *     tiers. A `consolidate()` hook distils episodic traces into a reconciliation
 *     proposal (feeds `reconcileMemory`, episodic -> semantic), never an immediate
 *     overwrite.
 *   - HIPPOCAMPAL INDEXING: the sparse address layer (tags/entities) drives the
 *     association graph; spreading activation reinstates content through the index.
 *   - ACT-R ACTIVATION: base-level power-law decay (recency*frequency) + spreading +
 *     partial-match relevance + importance.
 *   - EBBINGHAUS + TESTING EFFECT: `reinforce(id)` appends a use-event (spaced
 *     repetition raises base-level toward permanence); `decay()` lets unrefreshed
 *     low-importance traces fade and be pruned (forgetting is a FEATURE).
 *   - PATTERN COMPLETION (Hopfield/Kanerva): a partial cue that shares no lexical/
 *     low-similarity overlap still retrieves the right item via spreading
 *     activation across the association graph (content-addressable completion).
 *   - HEBBIAN write-back: co-retrieved items strengthen their association edge.
 *
 * Design invariants (identical to the reconciliation / scheduler organs):
 *   - DETERMINISTIC: no Math.random, no wall-clock reads (the clock is injected via
 *     `now`); the similarity port is injected; identical inputs -> identical output.
 *   - DEFAULT-OFF: nothing constructs this unless explicitly wired. An unwired run
 *     is byte-identical to a build without this module.
 *   - ADDITIVE: imports the shared backend contract + reconciliation organ
 *     (read-only). Does NOT import from or edit `memory.ts` or `index.ts`.
 *   - A /vN protocol constant so callers can detect schema evolution.
 */

import { createId, nowIso } from "./id.js"; import { notYetSaid } from "./turn-recall-query.js";
import {
  OMEGA_MEMORY_BACKEND_PROTOCOL,
  type MemoryBackendHit,
  type MemoryBackendItem,
  type MemoryBackendStats,
  type MemoryScoreBreakdown,
  type OmegaMemoryBackend
} from "@omega/memory/machinery";
import { cosineSimilarity, type MemoryEmbedder } from "@omega/memory/machinery";
import {
  reconcileMemory,
  type ReconcileMemoryOptions,
  type ReconciliationResult
} from "@omega/memory/machinery";
import type { JsonObject, MemoryKind, MemoryRecord } from "./types.js";

/**
 * Refuse an item that would corrupt ranking or storage: importance is a [0, 1] salience (an out-of-range or
 * non-finite value would outrank or poison every other memory, and `Infinity` is stored as NULL), and a memory
 * with no content has nothing to recall.
 */
export function assertValidBackendItem(item: { readonly content: string; readonly importance?: number }): void {
  if (typeof item.content !== "string" || item.content.trim().length === 0) {
    throw new TypeError("memory content must be a non-empty string");
  }
  if (item.importance !== undefined && !(Number.isFinite(item.importance) && item.importance >= 0 && item.importance <= 1)) {
    throw new RangeError(`memory importance must be a finite number in [0, 1], got ${String(item.importance)}`);
  }
}


// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_BRAIN_MEMORY_PROTOCOL = "omega-brain-memory/v0" as const;

// ---------------------------------------------------------------------------
// Similarity port (the partial-match term; can be the same embedder as the
// vector baseline, for an apples-to-apples comparison).
// ---------------------------------------------------------------------------

/**
 * The injected similarity port (ACT-R partial-matching term). Returns a graded
 * similarity in [0, 1] between a query and an item's text. Two adapters are
 * provided below; callers may inject any deterministic function.
 */
export interface BrainSimilarityPort {
  /** Stable identity for diagnostics. */
  readonly id: string;
  /** Graded similarity in [0, 1]. Deterministic. */
  similarity(query: string, itemText: string): number;
}

/**
 * Embedding-backed similarity port: cosine over an injected {@link MemoryEmbedder}
 * (the SAME embedder the dense baseline uses, so the relevance term subsumes the
 * vector backend's whole signal). Cosine is clamped to >= 0.
 *
 * Embeddings are cached per text so retrieval over a static corpus is
 * deterministic and cheap. The embedder must be synchronous for this adapter (the
 * shared test embedder is); use {@link lexicalSimilarityPort} for an
 * embedding-free, dependency-free default.
 */
export function embeddingSimilarityPort(embedder: MemoryEmbedder): BrainSimilarityPort {
  const cache = new Map<string, number[]>();
  const embedSync = (text: string): number[] => {
    const cached = cache.get(text);
    if (cached !== undefined) {
      return cached;
    }
    const vector = embedder.embed(text);
    if (vector instanceof Promise) {
      throw new Error(
        "embeddingSimilarityPort requires a synchronous embedder; use an async pre-embed step or lexicalSimilarityPort."
      );
    }
    cache.set(text, vector);
    return vector;
  };
  return {
    id: embedder.id ?? "brain.embedding-similarity",
    similarity(query: string, itemText: string): number {
      const sim = cosineSimilarity(embedSync(query), embedSync(itemText));
      return sim > 0 ? sim : 0;
    }
  };
}

/**
 * Embedding-free default similarity port: Jaccard token overlap. Dependency-free
 * and deterministic, so the backend has a sane default with no embedder. This is
 * the honest floor for the relevance term — it is the lexical partial-match, not a
 * semantic one — and is exactly why the brain backend TIES (does not beat) the
 * dense vector baseline on pure-paraphrase queries when no embedder is injected.
 */
export const lexicalSimilarityPort: BrainSimilarityPort = {
  id: "brain.lexical-similarity",
  similarity(query: string, itemText: string): number {
    const q = new Set(tokenize(query));
    const d = new Set(tokenize(itemText));
    if (q.size === 0 || d.size === 0) {
      return 0;
    }
    let intersection = 0;
    for (const t of q) {
      if (d.has(t)) {
        intersection += 1;
      }
    }
    const union = q.size + d.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Activation-term weights. Defaults make all four terms contribute meaningfully. */
export interface BrainMemoryWeights {
  /** Weight on the ACT-R base-level (recency*frequency) term. Default 1. */
  readonly wBase?: number;
  /** Weight on the spreading-activation (association-graph) term. Default 1. */
  readonly wSpread?: number;
  /** Weight on the injected partial-match relevance term. Default 1. */
  readonly wRel?: number;
  /** Weight on the importance (salience) term. Default 0.5. */
  readonly wImp?: number;
}

export interface BrainMemoryOptions {
  /**
   * Injected similarity port (ACT-R partial-matching). Defaults to the
   * embedding-free {@link lexicalSimilarityPort}. Inject
   * {@link embeddingSimilarityPort} with the dense baseline's embedder for a
   * relevance term that subsumes the vector backend.
   */
  readonly similarity?: BrainSimilarityPort;
  /**
   * Injected clock (epoch ms). DETERMINISM: defaults read wall-clock only when
   * omitted. Tests inject a controllable clock so base-level decay is exact.
   */
  readonly now?: () => number;
  /** Activation-term weights. */
  readonly weights?: BrainMemoryWeights;
  /**
   * ACT-R base-level decay exponent `d` (power-law, NOT exponential). ~0.5 in the
   * literature. Higher = faster forgetting. Default 0.5.
   */
  readonly decayExponent?: number;
  /**
   * Retrieval threshold `tau`: candidates with activation <= tau are not hits.
   * Default 0 (any positive activation is a hit). Raise to be more selective.
   */
  readonly tau?: number;
  /**
   * Strength floor below which `decay()` prunes an item (Ebbinghaus self-prune).
   * Default 0.05.
   */
  readonly strengthFloor?: number;
  /**
   * Default tier for a stored item when `metadata.kind` is not one of
   * working/episodic/semantic. Default "episodic" (the fast write-log tier).
   */
  readonly defaultTier?: BrainMemoryTier;
  /**
   * Surprise-gated importance — the entropy seam (omega-brain-memory arch §4). When `true` AND a `store` item
   * provides no explicit `importance`, importance is derived from SURPRISE = novelty = `1 − the maximum
   * similarity to any existing memory` (a `−log p(event)` proxy via the existing similarity port). A
   * near-duplicate write is unsurprising → low importance → allowed to decay; a novel / model-violating write is
   * surprising → high importance → protected. Default `false` (byte-identical to the flat-0.5 default). It
   * reuses the injected {@link BrainSimilarityPort}.
   */
  readonly surpriseImportance?: boolean;
  /**
   * How long a tombstoned record stays restorable before the maintenance sweep ({@link BrainMemoryBackend.decay}
   * or {@link BrainMemoryBackend.purgeTombstones}) hard-deletes it, in milliseconds. `0` purges at the next sweep.
   *
   * @default 2592000000 (30 days)
   */
  readonly tombstoneRetentionMs?: number;
}

/** The three CLS tiers. */
export type BrainMemoryTier = "working" | "episodic" | "semantic";

// ---------------------------------------------------------------------------
// Internal per-item state
// ---------------------------------------------------------------------------

interface BrainEntry {
  readonly record: MemoryRecord;
  /** CLS tier. */
  tier: BrainMemoryTier;
  /** The sparse address layer (hippocampal index): tags/entities that co-occurred. */
  readonly tags: ReadonlySet<string>;
  /** Lower-cased token set of content+tags (used for the lexical relevance default). */
  readonly text: string;
  /**
   * The use log: epoch-ms timestamps of the write + every reinforcement. ACT-R
   * base-level is computed as ln(Σ (now - t)^-d) over this log — this is what
   * bakes in BOTH recency and frequency (power-law, not exponential).
   */
  readonly useLog: number[];
  /**
   * A decayed strength factor in (0, 1] that gates the score and governs pruning
   * (the stigmergic evaporation / Ebbinghaus self-prune). Reinforcement raises it;
   * `decay()` lowers it. Importance seeds it higher (amygdala tagging).
   */
  strength: number;
  /** Hebbian association edges: itemId -> co-occurrence/ co-retrieval weight. */
  readonly assoc: Map<string, number>;
}

// ---------------------------------------------------------------------------
// Full-state snapshot types (for exact export/import — the reversibility primitive)
// ---------------------------------------------------------------------------

/**
 * Serialisable snapshot of a single entry's FULL activation state: the record,
 * tier, ACT-R use-log, decayed strength, and all association edges with weights.
 * This is EVERYTHING needed to reconstruct the entry exactly — including the
 * histories that `restoreSnapshot` previously discarded.
 */
export interface BrainEntryState {
  readonly record: MemoryRecord;
  readonly tier: BrainMemoryTier;
  /** ACT-R use-log: epoch-ms timestamps of the write + all reinforcements. */
  readonly useLog: readonly number[];
  /** Current decayed strength (not re-seeded from importance — the exact live value). */
  readonly strength: number;
  /** Association edges: array of [peerId, weight] pairs. */
  readonly assocEdges: ReadonlyArray<readonly [string, number]>;
}

/**
 * One tombstoned (demoted, restorable) record as it travels with a saved state: the full entry, when it was
 * tombstoned (epoch-ms) and why. Produced by {@link BrainMemoryBackend.exportTombstones}.
 */
export interface BrainTombstoneState {
  readonly state: BrainEntryState;
  readonly tombstonedAt: number;
  readonly reason: string;
}

/**
 * Deep, serialisable capture of the ENTIRE backend population — every record, its
 * tier, its ACT-R activation state (useLog + strength), and ALL association edges
 * with weights. Produced by {@link BrainMemoryBackend.exportState} and consumed by
 * {@link BrainMemoryBackend.importState} for exact rollback.
 *
 * Deterministic: given the same population the export produces the same state
 * (no clock or RNG of its own — it snapshots values the backend already holds).
 */
export interface BrainMemoryState {
  /** Entries in stable insertion order so imports are reproducible. */
  readonly entries: readonly BrainEntryState[];
  /** Aggregate counters at snapshot time. */
  readonly totalWrites: number;
  readonly totalReinforcements: number;
  readonly totalForgotten: number;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_DECAY_EXPONENT = 0.5;
const DEFAULT_TAU = 0;
const DEFAULT_STRENGTH_FLOOR = 0.05;
/** How far ahead of the clock an imported tombstone time may be: 5 minutes of clock skew. */
const TOMBSTONE_IMPORT_SKEW_MS = 5 * 60 * 1000;
/** The Date range, in epoch ms: a time outside it cannot be shown as a date. */
const MAX_DATE_MS = 8.64e15;

const TOMBSTONE_FIELD_ERROR = "importTombstones:";
const TIERS: ReadonlySet<unknown> = new Set(["working", "episodic", "semantic"]);

/** Throw a `TypeError` for an entry whose fields have the wrong type; the message names the field and holds no value. */
function assertTombstoneFields(entry: BrainEntryState): void {
  const bad = (field: string): never => { throw new TypeError(`${TOMBSTONE_FIELD_ERROR} ${field} has the wrong type.`); };
  if (!entry.record.tags.every((tag) => typeof tag === "string")) bad("tags (every tag is a string)");
  if (typeof entry.record.content !== "string") bad("content");
  if (!TIERS.has(entry.tier)) bad("tier");
  if (!entry.useLog.every((at) => typeof at === "number" && Number.isFinite(at))) bad("useLog (finite numbers)");
  if (typeof entry.strength !== "number" || !Number.isFinite(entry.strength)) bad("strength");
  const edges: unknown = entry.assocEdges ?? [];
  if (!Array.isArray(edges) || !edges.every((edge) => Array.isArray(edge) && edge.length === 2 && typeof edge[0] === "string" && typeof edge[1] === "number" && Number.isFinite(edge[1]))) bad("assocEdges (pairs of id and finite weight)");
}
/** Whether a saved tombstone has the shape an import reads: a finite time inside the Date range, a string reason, and `useLog` and `tags` arrays. */
function tombstoneWellFormed(held: BrainTombstoneState, entry: BrainEntryState): boolean {
  return typeof held.tombstonedAt === "number" && Number.isFinite(held.tombstonedAt) && Math.abs(held.tombstonedAt) <= MAX_DATE_MS
    && typeof held.reason === "string" && Array.isArray(entry.useLog) && Array.isArray(entry.record.tags);
}
const DEFAULT_TOMBSTONE_RETENTION_MS = 30 * 86_400_000;
const DEFAULT_WEIGHTS: Required<BrainMemoryWeights> = {
  wBase: 1,
  wSpread: 1,
  wRel: 1,
  wImp: 0.5
};
/** Reinforcement strength bump per confirmed-useful recall (testing effect). */
const REINFORCE_BUMP = 0.25;
/** Multiplicative strength loss per `decay()` step on unreinforced items. */
const DECAY_FACTOR = 0.5;
/** Hebbian edge increment when two items are co-retrieved. */
const HEBBIAN_BUMP = 1;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/g)
    .filter(Boolean);
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function resolveTier(metadata: JsonObject | undefined, fallback: BrainMemoryTier): BrainMemoryTier {
  const kind = metadata?.["kind"];
  if (kind === "working" || kind === "episodic" || kind === "semantic") {
    return kind;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// The brain-inspired activation backend
// ---------------------------------------------------------------------------

export interface BrainMemoryConsolidation extends ReconciliationResult {
  /** The episodic source records that were fed into reconciliation. */
  readonly episodicSourceCount: number;
}

export class BrainMemoryBackend implements OmegaMemoryBackend {
  readonly backend = "brain";

  private readonly entries = new Map<string, BrainEntry>();
  /** Inverted index from tag -> ids carrying that tag (drives spreading activation). */
  private readonly tagIndex = new Map<string, Set<string>>();

  private readonly similarity: BrainSimilarityPort;
  private readonly clock: () => number;
  private readonly weights: Required<BrainMemoryWeights>;
  private readonly decayExponent: number;
  private readonly tau: number;
  private readonly strengthFloor: number;
  private readonly defaultTier: BrainMemoryTier;
  private readonly surpriseImportance: boolean;

  private totalWrites = 0;
  private totalReinforcements = 0;
  private totalForgotten = 0;

  /**
   * Records removed by an automatic path (consolidation demote), held out of every read, export and count until
   * restored, erased or purged past the retention horizon. Never part of {@link exportState}.
   */
  private readonly tombstones = new Map<string, { readonly state: BrainEntryState; readonly tombstonedAt: number; readonly reason: string }>();
  private clampedTombstones = 0;
  private readonly tombstoneRetentionMs: number;

  constructor(options: BrainMemoryOptions = {}) {
    this.similarity = options.similarity ?? lexicalSimilarityPort;
    this.clock = options.now ?? (() => Date.now());
    this.weights = { ...DEFAULT_WEIGHTS, ...stripUndefined(options.weights) };
    this.decayExponent = options.decayExponent ?? DEFAULT_DECAY_EXPONENT;
    this.tau = options.tau ?? DEFAULT_TAU;
    this.strengthFloor = options.strengthFloor ?? DEFAULT_STRENGTH_FLOOR;
    this.defaultTier = options.defaultTier ?? "episodic";
    this.surpriseImportance = options.surpriseImportance ?? false;
    const retention = options.tombstoneRetentionMs ?? DEFAULT_TOMBSTONE_RETENTION_MS;
    if (!Number.isFinite(retention) || retention < 0) {
      throw new RangeError("tombstoneRetentionMs must be a finite number >= 0");
    }
    this.tombstoneRetentionMs = retention;
  }

  /**
   * Surprise-gated importance (the entropy seam): novelty = `1 − max similarity to any existing memory`
   * (a `−log p(event)` proxy via nearest-neighbour distance, using the EXISTING similarity port — no new organ).
   * No existing memory ⇒ maximal surprise (1). Only consulted when `surpriseImportance` is on AND the caller gave
   * no explicit `importance`.
   */
  private surpriseFor(content: string): number {
    let nearest = 0;
    for (const entry of this.entries.values()) {
      const s = this.similarity.similarity(content, entry.record.content);
      if (s > nearest) nearest = s;
    }
    return clamp01(1 - nearest);
  }

  // --- store --------------------------------------------------------------

  async store(item: MemoryBackendItem): Promise<MemoryRecord> {
    assertValidBackendItem(item);
    const nowMs = this.clock();
    const ts = item.createdAt ?? new Date(nowMs).toISOString();
    const tags = item.tags ? [...item.tags] : [];
    // Importance: caller-supplied wins; else surprise-gated novelty when enabled (entropy seam); else the flat
    // 0.5 default (byte-identical when surpriseImportance is off).
    const importance = item.importance ?? (this.surpriseImportance ? this.surpriseFor(item.content) : 0.5);
    const tier = resolveTier(item.metadata, this.defaultTier);
    const record: MemoryRecord = {
      id: item.id ?? createId("mem"),
      kind: tier,
      scope: "agent",
      content: item.content,
      tags,
      importance,
      createdAt: ts,
      updatedAt: ts,
      ...(item.metadata !== undefined ? { metadata: item.metadata } : {})
    };

    // `store` is also the backend's same-id replacement primitive. Tear down
    // the old sparse-address and reciprocal association indexes before the new
    // entry is installed; otherwise an old tag can continue seeding the
    // replacement, and neighbours can continue spreading activation into it.
    this.removeEntry(record.id);

    const tagSet = new Set(tags.map((t) => t.toLowerCase()));
    const entry: BrainEntry = {
      record,
      tier,
      tags: tagSet,
      text: tokenize([record.content, ...record.tags].join(" ")).join(" "),
      // First use-event = the write itself (encoding is a retrieval-able event).
      useLog: [nowMs],
      // Importance (amygdala tagging) seeds encoding strength: salient items start
      // higher, so they survive more decay rounds before pruning.
      strength: clamp01(0.5 + importance * 0.5),
      assoc: new Map<string, number>()
    };
    this.entries.set(record.id, entry);

    // Hippocampal index maintenance: register the sparse address (tags) and wire
    // a co-occurrence association edge to every other item sharing a tag.
    for (const tag of tagSet) {
      let ids = this.tagIndex.get(tag);
      if (ids === undefined) {
        ids = new Set<string>();
        this.tagIndex.set(tag, ids);
      }
      for (const otherId of ids) {
        if (otherId === record.id) continue;
        this.associate(record.id, otherId, HEBBIAN_BUMP);
      }
      ids.add(record.id);
    }

    this.totalWrites += 1;
    return record;
  }

  /**
   * Declare an explicit association edge between two items (e.g. "A is about the
   * same incident as B" even with no shared tag). This is the load-bearing
   * associative link that powers multi-hop pattern completion when lexical/dense
   * overlap is absent. Bidirectional and additive. Returns false if either id is
   * unknown.
   */
  associate(idA: string, idB: string, weight = HEBBIAN_BUMP): boolean {
    if (idA === idB) return false;
    const a = this.entries.get(idA);
    const b = this.entries.get(idB);
    if (a === undefined || b === undefined) {
      return false;
    }
    a.assoc.set(idB, (a.assoc.get(idB) ?? 0) + weight);
    b.assoc.set(idA, (b.assoc.get(idA) ?? 0) + weight);
    return true;
  }

  // --- retrieve -----------------------------------------------------------

  async retrieve(query: string, k: number): Promise<MemoryBackendHit[]> {
    if (k <= 0 || this.entries.size === 0) {
      return [];
    }
    const nowMs = this.clock();
    const scored = notYetSaid(this.scoreAll(query, nowMs)); // before the cut to k: what a request has already takes no place

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // deterministic tiebreak
    });
    const hits = scored.slice(0, k);

    // Hebbian write-back: co-retrieved items strengthen their mutual association
    // (the testing effect at the edge level). This is a use-as-write so future
    // spreading activation surfaces this neighbourhood more readily.
    for (let i = 0; i < hits.length; i += 1) {
      for (let j = i + 1; j < hits.length; j += 1) {
        this.associate(hits[i]!.id, hits[j]!.id, HEBBIAN_BUMP);
      }
    }
    return hits;
  }

  private scoreAll(query: string, nowMs: number): MemoryBackendHit[] {
    const queryTags = new Set(tokenize(query));
    // Spreading-activation sources: items whose sparse address (tags) overlaps the
    // query terms. These are the "active context elements" that pump activation
    // along the association graph to associatively-linked items.
    const sources = new Map<string, number>(); // sourceId -> attention weight W_j
    for (const term of queryTags) {
      const ids = this.tagIndex.get(term);
      if (ids === undefined) continue;
      // Fan-based attenuation: a term linking to many items spreads less per item.
      const fan = ids.size;
      const wj = 1 / (1 + Math.log(1 + fan));
      for (const id of ids) {
        sources.set(id, Math.max(sources.get(id) ?? 0, wj));
      }
    }

    const out: MemoryBackendHit[] = [];
    for (const entry of this.entries.values()) {
      const baseLevel = this.baseLevel(entry, nowMs);
      const spreading = this.spreading(entry, sources);
      const relevance = this.similarity.similarity(query, entry.record.content + " " + [...entry.tags].join(" "));
      const importance = entry.record.importance;

      const composite =
        this.weights.wBase * baseLevel +
        this.weights.wSpread * spreading +
        this.weights.wRel * relevance +
        this.weights.wImp * importance;

      // Strength gates the activation (Ebbinghaus / stigmergic evaporation): a
      // faded trace contributes less even if it once matched.
      const score = composite * entry.strength;
      if (score <= this.tau) {
        continue; // THRESHOLD-GATE at tau.
      }

      const breakdown: MemoryScoreBreakdown = {
        baseLevel: round6(this.weights.wBase * baseLevel),
        spreading: round6(this.weights.wSpread * spreading),
        partialMatch: round6(this.weights.wRel * relevance),
        importance: round6(this.weights.wImp * importance),
        strength: round6(entry.strength)
      };
      out.push({
        id: entry.record.id,
        content: entry.record.content,
        tags: entry.record.tags,
        importance: entry.record.importance,
        score,
        breakdown,
        ...(entry.record.metadata !== undefined ? { metadata: entry.record.metadata } : {})
      });
    }
    return out;
  }

  /**
   * ACT-R base-level: B_i = ln(Σ_k (Δt_k)^-d), power-law (NOT exponential) decay
   * over every use-event, normalised to [0, 1) via a logistic squash so it
   * combines cleanly with the other [0, 1] terms. Recency*frequency: many recent
   * uses -> high; one old use -> low.
   */
  private baseLevel(entry: BrainEntry, nowMs: number): number {
    let sum = 0;
    for (const t of entry.useLog) {
      // Age in "ticks": milliseconds + 1 so a same-instant use is finite (Δt>=1).
      const ageMs = Math.max(1, nowMs - t);
      sum += Math.pow(ageMs, -this.decayExponent);
    }
    if (sum <= 0) {
      return 0;
    }
    const b = Math.log(sum);
    // Logistic squash to [0,1): keeps base-level on the same scale as cosine/Jaccard
    // so weights are interpretable. Monotonic in b, so ordering is preserved.
    return 1 / (1 + Math.exp(-b));
  }

  /**
   * Spreading activation: Σ_j W_j * S_ji over query-seeded source items j that are
   * associatively linked to candidate i. S_ji is fan-attenuated (a source linking
   * to many things spreads less). This is the associative, NON-similarity signal —
   * it surfaces items connected to what's active even with zero text overlap
   * (pattern completion).
   */
  private spreading(entry: BrainEntry, sources: ReadonlyMap<string, number>): number {
    let total = 0;
    // Direct seeding: if the candidate is itself a source (its own tags matched the
    // query), it gets the source weight.
    const selfWeight = sources.get(entry.record.id);
    if (selfWeight !== undefined) {
      total += selfWeight;
    }
    // One-hop spread along association edges from each source into this candidate.
    for (const [sourceId, wj] of sources) {
      if (sourceId === entry.record.id) continue;
      const edge = entry.assoc.get(sourceId);
      if (edge === undefined) continue;
      const fan = this.entries.get(sourceId)?.assoc.size ?? 1;
      const sji = edge / (1 + Math.log(1 + fan)); // S - ln(fan)
      total += wj * sji;
    }
    // Squash to [0,1) so it shares scale with the other terms.
    return total <= 0 ? 0 : total / (1 + total);
  }

  // --- reinforce / forget / decay ----------------------------------------

  async reinforce(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return false;
    }
    // Testing effect / spaced repetition: append a use-event (raises base-level)
    // and bump strength toward permanence (bends the decay curve).
    entry.useLog.push(this.clock());
    entry.strength = clamp01(entry.strength + REINFORCE_BUMP);
    this.totalReinforcements += 1;
    return true;
  }

  /**
   * Explicit forget: a permanent delete. A tombstone of the same id goes too, so an erased record cannot be restored.
   */
  async forget(id: string): Promise<boolean> {
    const removed = this.removeEntry(id);
    if (removed) {
      this.totalForgotten += 1;
    }
    const tombstoned = this.tombstones.delete(id);
    return removed || tombstoned;
  }

  /**
   * Permanently erase records, live or tombstoned. Returns how many of each were removed, so an erase receipt can
   * count the tombstones it took with it.
   */
  erase(ids: readonly string[]): { readonly live: number; readonly tombstones: number } {
    let live = 0;
    let tombstones = 0;
    for (const id of ids) {
      if (this.removeEntry(id)) {
        this.totalForgotten += 1;
        live += 1;
      }
      if (this.tombstones.delete(id)) tombstones += 1;
    }
    return { live, tombstones };
  }

  /**
   * Soft-delete for an automatic path: capture the full entry (record, tier, use-log, strength, edges), then remove
   * it from the live population. The record is invisible to recall, stats, tiers and {@link exportState} until
   * {@link restore}d; {@link decay} / {@link purgeTombstones} hard-delete it past the retention horizon.
   */
  tombstone(id: string, reason: string): boolean {
    const entry = this.entries.get(id);
    if (entry === undefined) return false;
    this.tombstones.set(id, {
      state: {
        record: cloneRecord(entry.record),
        tier: entry.tier,
        useLog: [...entry.useLog],
        strength: entry.strength,
        assocEdges: [...entry.assoc.entries()].map(([k, v]) => [k, v] as const)
      },
      tombstonedAt: this.clock(),
      reason
    });
    this.removeEntry(id);
    this.totalForgotten += 1;
    return true;
  }

  /** Bring a tombstoned record back, with its activation state. False when there is no such tombstone. */
  restore(id: string): boolean {
    const held = this.tombstones.get(id);
    if (held === undefined || this.entries.has(id)) return false;
    this.tombstones.delete(id);
    this.insertEntry(held.state);
    for (const [peerId, weight] of held.state.assocEdges) {
      const peer = this.entries.get(peerId);
      if (peer !== undefined) {
        this.entries.get(id)?.assoc.set(peerId, weight);
        peer.assoc.set(id, weight);
      }
    }
    return true;
  }

  /**
   * Every held tombstone with its full entry, so a host that saves state can carry demoted records across a restart.
   * Kept apart from {@link exportState}: the live export does not list a tombstone among its entries.
   */
  exportTombstones(): readonly BrainTombstoneState[] {
    return [...this.tombstones.values()].map((held) => ({
      state: {
        record: cloneRecord(held.state.record),
        tier: held.state.tier,
        useLog: [...held.state.useLog],
        strength: held.state.strength,
        assocEdges: held.state.assocEdges.map(([k, v]) => [k, v] as const)
      },
      tombstonedAt: held.tombstonedAt,
      reason: held.reason
    }));
  }

  /**
   * Replace the held tombstones with a saved set. Every entry is checked, and copied, before any is applied, so the held
   * set is replaced once or not at all. An entry is skipped when it is not well formed (no record id, no `useLog` or `tags`
   * array, a reason that is not a string), when its record is live here (live wins), or when its `tombstonedAt` is not a
   * time a clock could have given: not finite or outside the Date range. A `tombstonedAt` more than 5 minutes ahead of this
   * backend's clock (the stamping clock ran ahead and was corrected, or an injected clock restarted) is kept and clamped to
   * this clock, so the record is not lost and its retention counts from the import; {@link tombstonesClamped} counts those, with no
   * id or time. An entry whose fields have the wrong type (a tag that is not a string, a tier that is not a tier, a
   * `useLog` item, `strength` or edge weight that is not a finite number, an edge that is not a pair) rejects the import with a `TypeError`
   * before any change, so the held tombstones stay as they were. Otherwise the original tombstone time is kept, so the retention horizon still
   * counts from the demotion.
   */
  importTombstones(saved: readonly BrainTombstoneState[]): void {
    const nowMs = this.clock();
    const horizon = nowMs + TOMBSTONE_IMPORT_SKEW_MS;
    const accepted = new Map<string, BrainTombstoneState>();
    let clamped = 0;
    for (const held of saved) {
      let entry: BrainEntryState | undefined;
      try {
        entry = held?.state;
        if (entry === undefined || entry === null || typeof entry.record?.id !== "string" || this.entries.has(entry.record.id)
          || !tombstoneWellFormed(held, entry)) continue;
        assertTombstoneFields(entry);
        const ahead = held.tombstonedAt > horizon;
        accepted.set(entry.record.id, {
          state: {
            record: cloneRecord(entry.record),
            tier: entry.tier,
            useLog: [...entry.useLog],
            strength: entry.strength,
            assocEdges: (entry.assocEdges ?? []).map(([k, v]) => [k, v] as const)
          },
          tombstonedAt: ahead ? nowMs : held.tombstonedAt,
          reason: held.reason
        });
        if (ahead) clamped += 1;
      } catch (error) {
        if (error instanceof TypeError && error.message.startsWith(TOMBSTONE_FIELD_ERROR)) throw error;
        continue; // an entry that cannot be read or copied is not well formed
      }
    }
    this.tombstones.clear();
    for (const [id, held] of accepted) this.tombstones.set(id, held);
    this.clampedTombstones += clamped;
  }

  /**
   * Run the field checks {@link importTombstones} runs, and change nothing: throws the same `TypeError` for the first entry whose fields
   * have the wrong type, and returns when the import would not reject. A caller that replaces other state before it imports tombstones
   * calls this first, so a rejected set leaves that state as it was. An entry the import would skip as not well formed is skipped here too.
   * An entry whose record is live here is checked as well, because the state imported before the tombstones can remove that record.
   */
  validateTombstones(saved: readonly BrainTombstoneState[]): void {
    for (const held of saved) {
      try {
        const entry = held?.state;
        if (entry === undefined || entry === null || typeof entry.record?.id !== "string" || !tombstoneWellFormed(held, entry)) continue;
        assertTombstoneFields(entry);
      } catch (error) {
        if (error instanceof TypeError && error.message.startsWith(TOMBSTONE_FIELD_ERROR)) throw error;
        continue; // an entry that cannot be read is not well formed
      }
    }
  }

  /** How many imported tombstones had a time ahead of this clock and were clamped to it. A count only: no id, no time. */
  get tombstonesClamped(): number {
    return this.clampedTombstones;
  }

  /** What is tombstoned: ids, reasons and times only, never content. */
  listTombstones(): ReadonlyArray<{ readonly id: string; readonly reason: string; readonly tombstonedAt: string }> {
    return [...this.tombstones].map(([id, held]) => ({ id, reason: held.reason, tombstonedAt: new Date(held.tombstonedAt).toISOString() }));
  }

  /** Hard-delete every tombstone past the retention horizon. Returns how many were removed. */
  purgeTombstones(): number {
    const nowMs = this.clock();
    let purged = 0;
    for (const [id, held] of this.tombstones) {
      if (nowMs - held.tombstonedAt >= this.tombstoneRetentionMs) {
        this.tombstones.delete(id);
        purged += 1;
      }
    }
    return purged;
  }

  /**
   * Ebbinghaus / stigmergic-evaporation decay: every item loses a fraction of
   * strength; any item falling below the floor is pruned (forgetting is a FEATURE —
   * it prevents context rot and unbounded growth). Returns the ids pruned.
   * Importance-seeded and recently-reinforced items survive longer.
   */
  async decay(_elapsedMs?: number): Promise<string[]> {
    const pruned: string[] = [];
    for (const [id, entry] of this.entries) {
      entry.strength *= DECAY_FACTOR;
      if (entry.strength < this.strengthFloor) {
        this.removeEntry(id);
        this.totalForgotten += 1;
        pruned.push(id);
      }
    }
    this.purgeTombstones();
    return pruned;
  }

  /** Put one entry back WITHOUT its association edges (those need every peer present first). */
  private insertEntry(es: BrainEntryState): void {
    const record = cloneRecord(es.record);
    const tags = record.tags ? new Set(record.tags.map((t) => t.toLowerCase())) : new Set<string>();
    const entry: BrainEntry = {
      record,
      tier: es.tier,
      tags,
      text: tokenize([record.content, ...record.tags].join(" ")).join(" "),
      useLog: [...es.useLog],
      strength: es.strength,
      assoc: new Map<string, number>()
    };
    this.entries.set(record.id, entry);
    for (const tag of tags) {
      let ids = this.tagIndex.get(tag);
      if (ids === undefined) {
        ids = new Set<string>();
        this.tagIndex.set(tag, ids);
      }
      ids.add(record.id);
    }
  }

  private removeEntry(id: string): boolean {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return false;
    }
    // Tear down the hippocampal index + association edges so spreading is clean.
    for (const tag of entry.tags) {
      const ids = this.tagIndex.get(tag);
      if (ids !== undefined) {
        ids.delete(id);
        if (ids.size === 0) {
          this.tagIndex.delete(tag);
        }
      }
    }
    for (const otherId of entry.assoc.keys()) {
      this.entries.get(otherId)?.assoc.delete(id);
    }
    this.entries.delete(id);
    return true;
  }

  // --- stats --------------------------------------------------------------

  async stats(): Promise<MemoryBackendStats> {
    let strengthSum = 0;
    for (const entry of this.entries.values()) {
      strengthSum += entry.strength;
    }
    const count = this.entries.size;
    return {
      protocol: OMEGA_MEMORY_BACKEND_PROTOCOL,
      backend: this.backend,
      count,
      totalWrites: this.totalWrites,
      totalReinforcements: this.totalReinforcements,
      totalForgotten: this.totalForgotten,
      meanStrength: count === 0 ? 0 : strengthSum / count
    };
  }

  /** Per-tier live counts (CLS observability). */
  tierCounts(): Record<BrainMemoryTier, number> {
    const counts: Record<BrainMemoryTier, number> = { working: 0, episodic: 0, semantic: 0 };
    for (const entry of this.entries.values()) {
      counts[entry.tier] += 1;
    }
    return counts;
  }

  // --- consolidation hook (CLS: episodic -> semantic) ---------------------

  /**
   * The "sleep" consolidation hook. Distils the EPISODIC tier into a governed
   * reconciliation PROPOSAL via `reconcileMemory` (episodic -> semantic
   * abstraction, contradiction resolution, re-weighting). Like reconciliation,
   * this is advisory: it proposes changes and does not change this store. The
   * caller decides whether to enact the abstraction (e.g. write the semantic
   * summary back via `store({ metadata: { kind: "semantic" } })`).
   *
   * Interleaved replay, NOT immediate overwrite — the originals stay live until a
   * separate gated apply step.
   */
  consolidate(options: ReconcileMemoryOptions = {}): BrainMemoryConsolidation {
    const episodic: MemoryRecord[] = [];
    for (const entry of this.entries.values()) {
      if (entry.tier === "episodic") {
        episodic.push(entry.record);
      }
    }
    const now = options.now ?? new Date(this.clock()).toISOString();
    const result = reconcileMemory(episodic, { ...options, now });
    return { ...result, episodicSourceCount: episodic.length };
  }

  // --- full-state export / import (exact rollback primitive) --------------

  /**
   * Deep, serialisable capture of the ENTIRE backend population: every record +
   * its tier + its ACT-R activation state (useLog + strength) + ALL association
   * edges with weights. This is everything needed for exact rollback — including
   * histories and edges that a record-only snapshot loses.
   *
   * Off by default: nothing calls this unless a caller that needs exact rollback
   * (for example, the lifecycle hook) asks for it. Deterministic, with no clock or RNG of
   * its own; snapshots values the backend already holds.
   */
  exportState(): BrainMemoryState {
    const entries: BrainEntryState[] = [];
    for (const entry of this.entries.values()) {
      entries.push({
        record: cloneRecord(entry.record),
        tier: entry.tier,
        useLog: [...entry.useLog],
        strength: entry.strength,
        assocEdges: [...entry.assoc.entries()].map(([k, v]) => [k, v] as const)
      });
    }
    return {
      entries,
      totalWrites: this.totalWrites,
      totalReinforcements: this.totalReinforcements,
      totalForgotten: this.totalForgotten
    };
  }

  /**
   * Hard-replace the live population with a previously exported state. Restores
   * EVERY record, tier, ACT-R use-log, decayed strength, and association edge
   * exactly — including all history that `store()` would re-seed fresh. This is
   * the guaranteed-exact rollback primitive: activation ranking (hit.score),
   * associative completion (spreading), and any records written directly through
   * the backend are all restored without loss.
   *
   * Callers should hold the state from {@link exportState} and call this only when
   * a genuine rollback is needed. This method is INTENTIONALLY destructive to the
   * current live population.
   */
  importState(state: BrainMemoryState): void {
    // Clear the live population without touching the aggregate counters yet —
    // we'll restore them from the snapshot at the end.
    for (const id of [...this.entries.keys()]) {
      this.removeEntry(id);
    }
    this.tagIndex.clear();

    // Restore aggregate counters first so they're exact even if no entries follow.
    this.totalWrites = state.totalWrites;
    this.totalReinforcements = state.totalReinforcements;
    this.totalForgotten = state.totalForgotten;

    // First pass: restore all entries WITHOUT association edges (edges reference
    // peer ids that may not exist yet on the first pass).
    for (const es of state.entries) {
      this.insertEntry(es);
      // A record put back live is no longer tombstoned.
      this.tombstones.delete(es.record.id);
    }

    // Second pass: restore association edges now that all peer entries exist.
    for (const es of state.entries) {
      const entry = this.entries.get(es.record.id);
      if (entry === undefined) continue;
      for (const [peerId, weight] of es.assocEdges) {
        entry.assoc.set(peerId, weight);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round6(n: number): number {
  return Number(n.toFixed(6));
}

function cloneRecord(record: MemoryRecord): MemoryRecord {
  return {
    ...record,
    tags: [...record.tags],
    ...(record.metadata !== undefined
      ? { metadata: JSON.parse(JSON.stringify(record.metadata)) as JsonObject }
      : {})
  };
}

function stripUndefined<T extends object>(obj: T | undefined): Partial<T> {
  if (obj === undefined) {
    return {};
  }
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

// Re-export for callers that want the canonical "now" formatter without importing id.ts.
export { nowIso };

// Re-export the tier/kind alignment so callers can map a MemoryKind to a tier.
export type { MemoryKind };
