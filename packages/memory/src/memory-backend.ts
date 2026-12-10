import { createId, nowIso } from "./internal/id.js";
import { cosineSimilarity, type MemoryEmbedder } from "./embedding.js";
import type { JsonObject, MemoryRecord } from "./types.js";

/**
 * Common memory-backend connector protocol.
 *
 * Protocol: `omega-memory-backend/v0`.
 *
 * GOAL (owner: "connectors for memory with common interfaces"): give BM25,
 * dense-vector, and the brain-inspired activation store a SINGLE pluggable
 * interface so they are comparable head-to-head behind one contract. The
 * superset-beats research (HippoRAG / Generative Agents / A-MEM vs BM25+dense)
 * is explicit that brain-inspired memory does not REPLACE lexical/dense
 * retrieval — it ENCLOSES them: relevance scoring inside an activation function
 * IS cosine similarity, and graph walks SEED from lexical/entity matches. So the
 * honest framing is a shared interface where each backend is a strategy, and the
 * cheap lexical/dense baselines remain the fast path for the single-hop factual /
 * entity / paraphrase queries where they provably win.
 *
 * This module is ADDITIVE, deterministic, default-OFF, and introduces no
 * external dependency: the vector backend's embedder is an INJECTED port (a
 * deterministic in-process embedder is sufficient for tests). It does NOT touch
 * the existing `MemoryStore`/`MemoryConnector` runtime path in `stores/memory.ts`; it is
 * a comparison-and-baseline surface that any production store can implement.
 *
 * The retrieval contract is the ACT-R master template (Anderson): a SCORED,
 * RANKED, THRESHOLD-GATED retrieval where similarity is ONE term inside a richer
 * activation function, not a stateless top-k cosine. Each hit carries a numeric
 * SCORE plus a per-component BREAKDOWN so backends are diagnosable and
 * comparable. `reinforce` (the testing-effect / pheromone-reinforcement
 * write-back: a use IS a write) and `forget`/`decay` (the Ebbinghaus /
 * stigmergic-evaporation prune) are first-class so the store self-tunes over a
 * lifetime instead of growing unbounded.
 */
export const OMEGA_MEMORY_BACKEND_PROTOCOL = "omega-memory-backend/v0" as const;

/** A memory item to store. Aligns with `MemoryRecord` but accepts a partial id/timestamps. */
export interface MemoryBackendItem {
  /** Stable id. When omitted, the backend mints one. */
  readonly id?: string;
  /** Full text / content of the memory (the "fat value"). */
  readonly content: string;
  /** Sparse address-layer tags (hippocampal index: entities/slots that co-occurred). */
  readonly tags?: readonly string[];
  /**
   * Salience / importance in [0, 1] (amygdala emotional tagging): boosts encoding
   * strength, slows decay, and prioritizes consolidation. Defaults to 0.5.
   */
  readonly importance?: number;
  /** ISO timestamp the item was created. Defaults to now. */
  readonly createdAt?: string;
  /** Optional opaque metadata, carried verbatim. */
  readonly metadata?: JsonObject;
}

/**
 * One component of an activation/score breakdown. Each backend names the terms it
 * actually computed so two backends' scores are diagnosable side-by-side. A pure
 * lexical backend reports a `lexical` term; a dense backend reports `cosine`; an
 * activation store reports `baseLevel`/`spreading`/`partialMatch`/`importance`.
 */
export interface MemoryScoreBreakdown {
  /** TF/IDF lexical overlap term (BM25-style). 0 when not computed. */
  readonly lexical?: number;
  /** Cosine similarity term (dense vector). 0 when not computed. */
  readonly cosine?: number;
  /** ACT-R base-level recency*frequency term (power-law decay over use log). */
  readonly baseLevel?: number;
  /** ACT-R spreading-activation term (association graph from active context). */
  readonly spreading?: number;
  /** ACT-R partial-match / graded-similarity term. */
  readonly partialMatch?: number;
  /** Salience / importance term (amygdala tagging). */
  readonly importance?: number;
  /** Current decayed strength factor applied to the score (forgetting curve). */
  readonly strength?: number;
}

/** A ranked retrieval hit: the item, a single numeric score, and the per-term breakdown. */
export interface MemoryBackendHit {
  readonly id: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly importance: number;
  /** The single composite score the backend ranked by (higher = more relevant). */
  readonly score: number;
  /** Per-component breakdown of how `score` was assembled (diagnostic + comparable). */
  readonly breakdown: MemoryScoreBreakdown;
  readonly metadata?: JsonObject;
}

/** Aggregate health of a backend (decay must be OBSERVABLE — ecological resilience debt). */
export interface MemoryBackendStats {
  /** Protocol version implemented. */
  readonly protocol: typeof OMEGA_MEMORY_BACKEND_PROTOCOL;
  /** Backend strategy id (e.g. `"bm25"`, `"vector"`). */
  readonly backend: string;
  /** Number of live (non-forgotten) items. */
  readonly count: number;
  /** Total `store` writes observed over the backend's lifetime. */
  readonly totalWrites: number;
  /** Total successful `retrieve` reinforcement events (use-as-write). */
  readonly totalReinforcements: number;
  /** Total items forgotten/pruned over the lifetime. */
  readonly totalForgotten: number;
  /** Mean current strength across live items (decay health; 0..1). */
  readonly meanStrength: number;
}

/**
 * Common memory-backend connector. Any memory system — BM25, dense vector, or the
 * brain-inspired activation store — implements this so they are pluggable and
 * directly comparable behind ONE interface.
 *
 * All methods are async to admit file/DB/index-backed implementations without a
 * contract change; the in-memory baselines resolve synchronously.
 */
export interface OmegaMemoryBackend {
  /** Stable backend strategy id (matches `stats().backend`). */
  readonly backend: string;
  /** Store an item; returns the canonical record (with minted id/timestamps). */
  store(item: MemoryBackendItem): Promise<MemoryRecord>;
  /**
   * Retrieve up to `k` ranked hits. Retrieval is SCORED, RANKED, and
   * THRESHOLD-GATED: hits below the backend's floor are dropped, so the returned
   * count is <= k (variable, not a fixed top-k). Higher score = more relevant.
   */
  retrieve(query: string, k: number): Promise<MemoryBackendHit[]>;
  /**
   * Reinforce an item on confirmed-useful recall (testing effect / pheromone
   * reinforcement): appends a use-event that raises base-level strength and bends
   * the decay curve toward permanence. Returns false if the id is unknown.
   */
  reinforce(id: string): Promise<boolean>;
  /** Forget (hard-prune) an item. Returns false if the id was already absent. */
  forget(id: string): Promise<boolean>;
  /**
   * Apply time/pressure-based decay to all items, pruning any whose strength
   * falls below the floor. Returns the ids pruned. Forgetting is a FEATURE
   * (prevents context rot / unbounded growth), and it is observable via `stats`.
   */
  decay(elapsedMs?: number): Promise<string[]>;
  /** Observable health roll-up (decay must never be silent). */
  stats(): Promise<MemoryBackendStats>;
}

/** Shared per-item lifecycle state every baseline tracks (use log + decaying strength). */
interface BackendEntry {
  readonly record: MemoryRecord;
  /** Reinforcement count (number of confirmed-useful recalls). */
  uses: number;
  /** Current decayed strength in (0, 1]; reinforcement raises it, decay lowers it. */
  strength: number;
}

/** Strength floor below which `decay` prunes an item. */
const STRENGTH_FLOOR = 0.05;
/** Multiplicative strength loss per `decay()` step (Ebbinghaus-style; gentle default). */
const DECAY_FACTOR = 0.5;
/** Reinforcement bump per confirmed-useful recall (capped at 1; testing effect). */
const REINFORCE_BUMP = 0.25;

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

function toRecord(item: MemoryBackendItem): MemoryRecord {
  const ts = item.createdAt ?? nowIso();
  return {
    id: item.id ?? createId("mem"),
    scope: "agent",
    content: item.content,
    tags: item.tags ? [...item.tags] : [],
    importance: item.importance ?? 0.5,
    createdAt: ts,
    updatedAt: ts,
    ...(item.metadata !== undefined ? { metadata: item.metadata } : {})
  };
}

function toHit(entry: BackendEntry, score: number, breakdown: MemoryScoreBreakdown): MemoryBackendHit {
  const { record } = entry;
  return {
    id: record.id,
    content: record.content,
    tags: record.tags,
    importance: record.importance,
    score,
    breakdown,
    ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
  };
}

/**
 * Shared lifecycle base for the in-memory baselines. Owns `store`/`reinforce`/
 * `forget`/`decay`/`stats` and the use-log/strength bookkeeping; subclasses
 * supply only the scoring (`scoreEntry`) and any per-query setup.
 */
abstract class BaseInMemoryBackend implements OmegaMemoryBackend {
  abstract readonly backend: string;
  protected readonly entries = new Map<string, BackendEntry>();
  private totalWrites = 0;
  private totalReinforcements = 0;
  private totalForgotten = 0;

  protected onStore(_entry: BackendEntry): void {
    // hook for index-maintaining subclasses
  }

  async store(item: MemoryBackendItem): Promise<MemoryRecord> {
    const record = toRecord(item);
    // Importance (amygdala tagging) seeds encoding strength: salient items start
    // higher, so they survive more decay rounds before pruning.
    const entry: BackendEntry = {
      record,
      uses: 0,
      strength: clamp01(0.5 + record.importance * 0.5)
    };
    this.entries.set(record.id, entry);
    this.onStore(entry);
    this.totalWrites += 1;
    return record;
  }

  protected abstract scoreEntry(
    queryTokens: readonly string[],
    query: string,
    entry: BackendEntry
  ): { score: number; breakdown: MemoryScoreBreakdown } | undefined;

  /** Hook invoked once per `retrieve` before scoring (e.g. to build IDF). */
  protected prepareQuery(_queryTokens: readonly string[], _query: string): void {
    // default no-op
  }

  async retrieve(query: string, k: number): Promise<MemoryBackendHit[]> {
    if (k <= 0 || this.entries.size === 0) {
      return [];
    }
    const queryTokens = tokenize(query);
    this.prepareQuery(queryTokens, query);
    const scored: MemoryBackendHit[] = [];
    for (const entry of this.entries.values()) {
      const result = this.scoreEntry(queryTokens, query, entry);
      if (result === undefined || result.score <= 0) {
        continue; // THRESHOLD-GATE: a non-positive score is not a hit.
      }
      scored.push(toHit(entry, result.score, result.breakdown));
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // deterministic tiebreak
    });
    return scored.slice(0, k);
  }

  async reinforce(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      return false;
    }
    entry.uses += 1;
    entry.strength = clamp01(entry.strength + REINFORCE_BUMP);
    this.totalReinforcements += 1;
    return true;
  }

  async forget(id: string): Promise<boolean> {
    const existed = this.entries.delete(id);
    if (existed) {
      this.totalForgotten += 1;
      this.onForget(id);
    }
    return existed;
  }

  protected onForget(_id: string): void {
    // hook for index-maintaining subclasses
  }

  async decay(_elapsedMs?: number): Promise<string[]> {
    const pruned: string[] = [];
    for (const [id, entry] of this.entries) {
      entry.strength *= DECAY_FACTOR;
      if (entry.strength < STRENGTH_FLOOR) {
        this.entries.delete(id);
        this.totalForgotten += 1;
        this.onForget(id);
        pruned.push(id);
      }
    }
    return pruned;
  }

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
}

/**
 * Lexical TF/IDF baseline (BM25-style ranking) implementing the common interface.
 *
 * This is the honest FLOOR, not a ceiling: it dominates exactly when query and
 * memory share rare surface tokens — named entities, file paths, error codes,
 * command strings, IDs, jargon — the single-hop entity/exact-token recall where
 * dense methods (and graph walks) add nothing. It is fully deterministic.
 *
 * Scoring is classic Okapi BM25 over the live corpus (IDF * saturated TF with
 * length normalization), multiplied by the item's current decayed strength so
 * reinforcement/forgetting modulate the lexical floor too.
 */
export class Bm25MemoryBackend extends BaseInMemoryBackend {
  readonly backend = "bm25";
  private readonly k1: number;
  private readonly b: number;
  // Per-item token frequencies + length, maintained on store/forget.
  private readonly docs = new Map<string, { tf: Map<string, number>; length: number }>();
  // Document frequency per term across the live corpus.
  private readonly df = new Map<string, number>();
  private totalLength = 0;

  constructor(opts?: { readonly k1?: number; readonly b?: number }) {
    super();
    this.k1 = opts?.k1 ?? 1.2;
    this.b = opts?.b ?? 0.75;
  }

  protected override onStore(entry: BackendEntry): void {
    const tokens = tokenize([entry.record.content, ...entry.record.tags].join(" "));
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    for (const term of tf.keys()) {
      this.df.set(term, (this.df.get(term) ?? 0) + 1);
    }
    this.docs.set(entry.record.id, { tf, length: tokens.length });
    this.totalLength += tokens.length;
  }

  protected override onForget(id: string): void {
    const doc = this.docs.get(id);
    if (doc === undefined) {
      return;
    }
    for (const term of doc.tf.keys()) {
      const next = (this.df.get(term) ?? 0) - 1;
      if (next <= 0) {
        this.df.delete(term);
      } else {
        this.df.set(term, next);
      }
    }
    this.totalLength -= doc.length;
    this.docs.delete(id);
  }

  protected scoreEntry(
    queryTokens: readonly string[],
    _query: string,
    entry: BackendEntry
  ): { score: number; breakdown: MemoryScoreBreakdown } | undefined {
    const doc = this.docs.get(entry.record.id);
    if (doc === undefined || doc.length === 0) {
      return undefined;
    }
    const docCount = this.docs.size;
    const avgdl = docCount === 0 ? 1 : this.totalLength / docCount;
    let lexical = 0;
    for (const term of new Set(queryTokens)) {
      const termFreq = doc.tf.get(term);
      if (termFreq === undefined) {
        continue;
      }
      const n = this.df.get(term) ?? 0;
      // BM25 IDF with the +1 inside the log so it is always non-negative.
      const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
      const norm = termFreq * (this.k1 + 1);
      const denom = termFreq + this.k1 * (1 - this.b + (this.b * doc.length) / avgdl);
      lexical += idf * (norm / denom);
    }
    if (lexical <= 0) {
      return undefined;
    }
    const score = lexical * entry.strength;
    return { score, breakdown: { lexical, strength: entry.strength } };
  }
}

/**
 * Dense-vector cosine-similarity baseline implementing the common interface.
 *
 * The embedder is an INJECTED port (`MemoryEmbedder`) — no real model and no
 * network: a deterministic in-process embedder is the default for tests. This is
 * the paraphrase / semantic-relatedness path BM25 misses, and the honest
 * partial-match term inside the broader research stance: cosine is ONE signal,
 * not the whole story. Reinforcement/decay strength multiplies the cosine score
 * so the dense baseline self-tunes on the same lifecycle as every other backend.
 */
export class VectorMemoryBackend extends BaseInMemoryBackend {
  readonly backend = "vector";
  private readonly embedder: MemoryEmbedder;
  private readonly vectors = new Map<string, number[]>();
  /** Minimum cosine to count as a hit (threshold-gate). */
  private readonly minCosine: number;
  // Per-query embedded vector, computed once per retrieve (in the async override).
  private queryVector: number[] = [];

  constructor(opts: { readonly embedder: MemoryEmbedder; readonly minCosine?: number }) {
    super();
    this.embedder = opts.embedder;
    this.minCosine = opts.minCosine ?? 0;
  }

  override async store(item: MemoryBackendItem): Promise<MemoryRecord> {
    const record = await super.store(item);
    // Embed the same text BM25 indexes (content + tags) for a fair comparison.
    const vector = await this.embedder.embed([record.content, ...record.tags].join(" "));
    this.vectors.set(record.id, [...vector]);
    return record;
  }

  protected override onForget(id: string): void {
    this.vectors.delete(id);
  }

  override async retrieve(query: string, k: number): Promise<MemoryBackendHit[]> {
    if (k <= 0 || this.entries.size === 0) {
      return [];
    }
    this.queryVector = [...(await this.embedder.embed(query))];
    return super.retrieve(query, k);
  }

  protected scoreEntry(
    _queryTokens: readonly string[],
    _query: string,
    entry: BackendEntry
  ): { score: number; breakdown: MemoryScoreBreakdown } | undefined {
    const vector = this.vectors.get(entry.record.id);
    if (vector === undefined) {
      return undefined;
    }
    const cosine = cosineSimilarity(this.queryVector, vector);
    if (cosine <= this.minCosine) {
      return undefined; // THRESHOLD-GATE on semantic relatedness.
    }
    const score = cosine * entry.strength;
    return { score, breakdown: { cosine, partialMatch: cosine, strength: entry.strength } };
  }
}
