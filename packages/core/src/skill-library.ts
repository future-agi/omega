/**
 * `omega-skill-library/v0` — Append-only, embedding-indexed, lineage-parented skill archive.
 *
 * Implements the S2 design from docs/programs/omega-deep-embodiment/00-design.md:
 * a VOYAGER-style skill library (Wang et al. 2023, arXiv:2305.16291) combined with the
 * ADAS growing archive (Hu et al. 2024, arXiv:2408.08435) and Darwin–Gödel Machine
 * lineage tracking (Zhang et al. 2025, arXiv:2505.22954).
 *
 * ## Core invariants
 *
 * - APPEND-ONLY: prior entries are never mutated. A duplicate `libraryKey` is REJECTED
 *   (returned as a versioned conflict result) rather than silently overwritten — callers
 *   must supply a new key (e.g. append a version suffix) and wire `lineageParentKey`.
 * - EMBEDDING-INDEXED: each entry stores a pre-computed embedding of its description.
 *   `retrieveTopK` embeds the query, ranks by cosine similarity, and breaks ties by key
 *   (lexicographic, ascending) for determinism.
 * - LINEAGE-PARENTED: every entry may reference `lineageParentKey`, forming a traceable
 *   improvement chain. `lineageOf(key)` walks the chain to the root.
 * - PERFORMANCE-BIASED RETRIEVAL: `recordPerf` accumulates outcomes in `perfStats` and
 *   `retrieveTopK` can optionally apply a score multiplier so proven skills surface first.
 * - PURE + DETERMINISTIC: no model calls, no I/O, no Math.random / Date.now. Clock and
 *   ID generation are injected ports. Identical ports + inputs → identical archive state.
 * - DEFAULT-OFF: nothing in the existing runtime constructs this archive automatically.
 *
 * ## Composed primitives (not reimplemented)
 *
 * - `MemoryEmbedder` from `memory-embedding.ts` — the text-embedding port.
 * - `cosineSimilarity` from `memory-embedding.ts` — the ranking kernel.
 *
 * The entry shape mirrors what `tool-forge.ts` / `tool-self-extension.ts` carries:
 * `toolName`, `description`, `implementationRef`, `inputSchema`, and optional
 * `signature` from `skill-artifact.ts`.
 */

import { cosineSimilarity } from "@omega/memory/machinery";
import type { MemoryEmbedder } from "@omega/memory/machinery";
import type { JsonObject } from "./types.js";

export const OMEGA_SKILL_LIBRARY_PROTOCOL = "omega-skill-library/v0" as const;

// ---------------------------------------------------------------------------
// Core entry type
// ---------------------------------------------------------------------------

/**
 * One skill entry in the library. All fields are read-only; the archive never mutates them.
 *
 * - `libraryKey`: unique, stable identifier for this entry (e.g. `"parse_csv:v1"`).
 * - `toolName`: the canonical name of the forged tool (matches `ToolDefinition.name`).
 * - `description`: human-readable description embedded for semantic retrieval.
 * - `implementationRef`: opaque reference to the code (mirrors `ToolSynthesisProposal.implementationRef`).
 * - `inputSchema`: the tool's JSON Schema (mirrors `ProposedToolInputSchema`).
 * - `embedding`: pre-computed dense vector of `description` (via injected `MemoryEmbedder`).
 * - `signature`: optional provenance signature from `skill-artifact.ts`.
 * - `lineageParentKey`: optional key of the entry this was improved/derived from (DGM lineage).
 * - `perfStats`: optional accumulated performance data (updated via `recordPerf`).
 * - `createdAtRef`: an opaque creation reference (injected clock/ID — never Date.now here).
 * - `scope`: visibility scope — `'private'` (default, per-agent), `'society'` (team-shared),
 *   or `'shared'` (cross-society). Default: `'private'`. NEVER auto-promoted.
 * - `authorAgentId`: the agent that forged/published this entry. Required for provenance.
 * - `societyId`: the society this entry belongs to (present when scope !== 'private').
 */
export interface SkillLibraryEntry {
  readonly protocol: typeof OMEGA_SKILL_LIBRARY_PROTOCOL;
  readonly libraryKey: string;
  readonly toolName: string;
  readonly description: string;
  readonly implementationRef: string;
  readonly inputSchema: JsonObject;
  readonly embedding: readonly number[];
  readonly signature?: string;
  readonly lineageParentKey?: string;
  readonly perfStats?: SkillPerfStats;
  readonly createdAtRef: string;
  /** Visibility scope. Default: 'private'. NEVER auto-promoted. */
  readonly scope: "private" | "society" | "shared";
  /** The agent that created this entry (provenance). */
  readonly authorAgentId: string;
  /** The society this entry belongs to (set when scope !== 'private'). */
  readonly societyId?: string;
}

/**
 * Accumulated performance statistics for a skill. Updated only via `recordPerf`; never
 * derived from the entry's own fields. The archive stores them as a separate tracked
 * record keyed by `libraryKey` (see `SkillLibraryPerfRecord`) and exposes them on
 * retrieval results.
 */
export interface SkillPerfStats {
  /** Total number of times this skill was executed (retrieved + used). */
  readonly totalUses: number;
  /** Number of successful uses. */
  readonly successes: number;
  /** Number of failed uses. */
  readonly failures: number;
  /** Empirical success rate (successes / totalUses), or 1.0 when totalUses === 0. */
  readonly successRate: number;
  /** Timestamp reference of the last outcome recorded (injected; opaque). */
  readonly lastUpdatedRef: string;
}

// ---------------------------------------------------------------------------
// Append input (entry without the computed embedding field)
// ---------------------------------------------------------------------------

/**
 * Input for `append`. The caller supplies all fields except `embedding`, which the library
 * computes via the injected `MemoryEmbedder`.
 */
export interface SkillLibraryAppendInput {
  readonly libraryKey: string;
  readonly toolName: string;
  readonly description: string;
  readonly implementationRef: string;
  readonly inputSchema: JsonObject;
  readonly signature?: string;
  readonly lineageParentKey?: string;
  readonly createdAtRef: string;
  /**
   * Visibility scope. Default: `'private'`. Callers that do not pass scope get 'private'
   * (byte-identical to the pre-scope behaviour — no existing caller is broken).
   */
  readonly scope?: "private" | "society" | "shared";
  /** The agent that created this entry. Required for provenance. Defaults to '' when omitted. */
  readonly authorAgentId?: string;
  /** The society this entry belongs to. Only meaningful when scope !== 'private'. */
  readonly societyId?: string;
}

// ---------------------------------------------------------------------------
// Append result
// ---------------------------------------------------------------------------

/** The result of an `append` call. */
export type SkillLibraryAppendResult =
  | { readonly ok: true; readonly entry: SkillLibraryEntry }
  | {
      readonly ok: false;
      readonly reason: "duplicate_key";
      /** The already-present entry (for the caller to inspect lineage / derive a new key). */
      readonly existing: SkillLibraryEntry;
    };

// ---------------------------------------------------------------------------
// Retrieval result
// ---------------------------------------------------------------------------

/** A single result from `retrieveTopK`. */
export interface SkillLibraryRetrievalResult {
  readonly entry: SkillLibraryEntry;
  /** Raw cosine similarity in [−1, 1]. */
  readonly cosine: number;
  /**
   * Final ranking score. When `applyPerfBias` is true in options, this is
   * `cosine * performanceMultiplier(successRate)` so proven skills surface higher.
   * When `applyPerfBias` is false (default) this equals `cosine`.
   */
  readonly score: number;
  /** Aggregated performance stats at retrieval time (null if never recorded). */
  readonly perfStats: SkillPerfStats | null;
}

// ---------------------------------------------------------------------------
// Library options
// ---------------------------------------------------------------------------

export interface SkillLibraryOptions {
  /**
   * When true, `retrieveTopK` multiplies cosine by a performance multiplier derived
   * from `perfStats.successRate`. Default: false (pure cosine ranking).
   */
  readonly applyPerfBias?: boolean;
  /**
   * The exponent applied to successRate when computing the performance multiplier.
   * multiplier = successRate ^ perfBiasExponent. Default: 1 (linear).
   */
  readonly perfBiasExponent?: number;
}

// ---------------------------------------------------------------------------
// The archive class
// ---------------------------------------------------------------------------

/**
 * The append-only, embedding-indexed skill library.
 *
 * Instantiate with an injected `MemoryEmbedder`. The archive is synchronous-safe once
 * entries are appended (all retrieval, lineage, and perf methods are synchronous);
 * `append` is async because embedding may be async.
 *
 * Usage:
 * ```ts
 * const lib = new SkillLibrary(myEmbedder);
 * const result = await lib.append({ libraryKey: "parse_csv:v1", toolName: "parse_csv", ... });
 * if (result.ok) {
 *   const topK = await lib.retrieveTopK("parse comma-separated data");
 * }
 * ```
 */
export class SkillLibrary {
  /** Ordered list of entries (insertion order). NEVER mutated after append. */
  private readonly entries: SkillLibraryEntry[] = [];
  /** Fast lookup by libraryKey. */
  private readonly byKey = new Map<string, SkillLibraryEntry>();
  /** Performance records keyed by libraryKey. Separate from entries to preserve append-only guarantee. */
  private readonly perfRecords = new Map<string, MutablePerfRecord>();

  constructor(
    private readonly embedder: MemoryEmbedder,
    private readonly options: SkillLibraryOptions = {}
  ) {}

  /**
   * Append a new entry to the library. NEVER overwrites an existing entry.
   *
   * If `input.libraryKey` is already present, returns `{ ok:false, reason:'duplicate_key' }` with the
   * existing entry. The caller must supply a new, versioned key (e.g. `"parse_csv:v2"`) and set
   * `lineageParentKey` to the old key to maintain lineage.
   *
   * The description is embedded via the injected `MemoryEmbedder`; the embedding is stored immutably
   * in the entry. This is the ONLY async operation.
   */
  async append(input: SkillLibraryAppendInput): Promise<SkillLibraryAppendResult> {
    const existing = this.byKey.get(input.libraryKey);
    if (existing !== undefined) {
      return { ok: false, reason: "duplicate_key", existing };
    }

    // Compute embedding via injected port (no model call in core; port is injected).
    const rawEmbedding = await this.embedder.embed(input.description);
    const embedding: readonly number[] = rawEmbedding;

    const entry: SkillLibraryEntry = {
      protocol: OMEGA_SKILL_LIBRARY_PROTOCOL,
      libraryKey: input.libraryKey,
      toolName: input.toolName,
      description: input.description,
      implementationRef: input.implementationRef,
      inputSchema: input.inputSchema,
      embedding,
      createdAtRef: input.createdAtRef,
      // New scope/provenance fields — default 'private' so all existing callers are unaffected.
      scope: input.scope ?? "private",
      authorAgentId: input.authorAgentId ?? "",
      ...(input.signature !== undefined ? { signature: input.signature } : {}),
      ...(input.lineageParentKey !== undefined ? { lineageParentKey: input.lineageParentKey } : {}),
      ...(input.societyId !== undefined ? { societyId: input.societyId } : {})
    };

    this.entries.push(entry);
    this.byKey.set(entry.libraryKey, entry);

    return { ok: true, entry };
  }

  /**
   * Retrieve the top-K entries by semantic similarity to `queryText`.
   *
   * Pure (synchronous after embedding the query). Deterministic for a fixed embedder:
   * - If `visibility` is supplied, it is applied BEFORE the cosine ranking step to
   *   filter the candidate set. This is the ONLY filtering hook; it does not alter
   *   the sort order or tie-break of the surviving entries (determinism preserved).
   * - Ranks by cosine similarity (descending).
   * - When `applyPerfBias` is enabled, multiplies by `successRate ^ perfBiasExponent`.
   * - Ties broken by `libraryKey` ascending (lexicographic), so the order is stable
   *   across runs given identical inputs.
   *
   * @param queryText - Natural-language description of the capability sought.
   * @param k - Maximum number of results to return. Default: 5.
   * @param visibility - Optional predicate applied BEFORE ranking. Only entries for which
   *   `visibility(entry)` returns true are included. Omitting this parameter is
   *   byte-identical to the pre-scope behaviour (no filtering).
   * @returns Array of up to `k` results, ordered by descending score.
   */
  async retrieveTopK(
    queryText: string,
    k = 5,
    visibility?: (entry: SkillLibraryEntry) => boolean
  ): Promise<SkillLibraryRetrievalResult[]> {
    if (this.entries.length === 0) {
      return [];
    }

    const queryEmbedding = await this.embedder.embed(queryText);
    const applyPerfBias = this.options.applyPerfBias ?? false;
    const perfBiasExponent = this.options.perfBiasExponent ?? 1;

    // Apply the visibility predicate BEFORE scoring (filter, then sort — determinism untouched).
    const visibleEntries =
      visibility !== undefined ? this.entries.filter(visibility) : this.entries;

    const scored: Array<{ entry: SkillLibraryEntry; cosine: number; score: number }> =
      visibleEntries.map((entry) => {
        const cosine = cosineSimilarity(queryEmbedding, entry.embedding);
        let score = cosine;
        if (applyPerfBias) {
          const perf = this.perfRecords.get(entry.libraryKey);
          const successRate = perf !== undefined ? perf.successRate() : 1.0;
          // Clamp to [0, 1] for the exponent to be meaningful.
          const safeRate = Math.max(0, Math.min(1, successRate));
          score = cosine * Math.pow(safeRate, perfBiasExponent);
        }
        return { entry, cosine, score };
      });

    // Sort: descending score; ties broken by libraryKey ascending (deterministic).
    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      // Stable tie-break: lexicographic ascending by key.
      return a.entry.libraryKey < b.entry.libraryKey ? -1 : a.entry.libraryKey > b.entry.libraryKey ? 1 : 0;
    });

    const top = scored.slice(0, k);

    return top.map(({ entry, cosine, score }) => {
      const perf = this.perfRecords.get(entry.libraryKey);
      const perfStats: SkillPerfStats | null =
        perf !== undefined
          ? {
              totalUses: perf.totalUses,
              successes: perf.successes,
              failures: perf.failures,
              successRate: perf.successRate(),
              lastUpdatedRef: perf.lastUpdatedRef
            }
          : null;
      return { entry, cosine, score, perfStats };
    });
  }

  /**
   * Walk the `lineageParentKey` chain from `key` to the root, returning entries in
   * root-first order (oldest ancestor first, `key` last).
   *
   * If `key` is not found, returns an empty array. Cycles are detected: if the chain
   * visits a key already seen, the walk stops at the repeated key (without emitting it).
   */
  lineageOf(key: string): SkillLibraryEntry[] {
    const chain: SkillLibraryEntry[] = [];
    const seen = new Set<string>();

    // First, collect from leaf to root.
    let current: string | undefined = key;
    while (current !== undefined && !seen.has(current)) {
      const entry = this.byKey.get(current);
      if (entry === undefined) {
        break;
      }
      seen.add(current);
      chain.push(entry);
      current = entry.lineageParentKey;
    }

    // Reverse to root-first order.
    chain.reverse();
    return chain;
  }

  /**
   * Record a performance outcome for a skill.
   *
   * PURE: this updates an internal mutable record keyed by `libraryKey` but does NOT
   * mutate any `SkillLibraryEntry` (entries remain immutable / append-only). The stats
   * surface on the next `retrieveTopK` call and can enable performance-biased ranking.
   *
   * @param key - The `libraryKey` of the skill that was used.
   * @param outcome - Whether the skill execution succeeded.
   * @param updatedAtRef - An injected opaque reference (clock/ID) for the update timestamp.
   * @returns The updated stats, or null if `key` is not in the library.
   */
  recordPerf(key: string, outcome: "success" | "failure", updatedAtRef: string): SkillPerfStats | null {
    if (!this.byKey.has(key)) {
      return null;
    }
    let record = this.perfRecords.get(key);
    if (record === undefined) {
      record = new MutablePerfRecord(updatedAtRef);
      this.perfRecords.set(key, record);
    }
    record.record(outcome, updatedAtRef);
    return {
      totalUses: record.totalUses,
      successes: record.successes,
      failures: record.failures,
      successRate: record.successRate(),
      lastUpdatedRef: record.lastUpdatedRef
    };
  }

  /**
   * Look up a single entry by its `libraryKey`. Returns undefined if not present.
   * Entries are immutable: the returned object is the exact object stored in the archive.
   */
  get(key: string): SkillLibraryEntry | undefined {
    return this.byKey.get(key);
  }

  /** Returns all entries in insertion order (snapshot; not a live view). */
  all(): readonly SkillLibraryEntry[] {
    return [...this.entries];
  }

  /** Returns the number of entries in the library. */
  get size(): number {
    return this.entries.length;
  }
}

// ---------------------------------------------------------------------------
// Internal mutable perf record (not exported; stays inside the archive)
// ---------------------------------------------------------------------------

class MutablePerfRecord {
  totalUses = 0;
  successes = 0;
  failures = 0;
  lastUpdatedRef: string;

  constructor(createdRef: string) {
    this.lastUpdatedRef = createdRef;
  }

  record(outcome: "success" | "failure", updatedAtRef: string): void {
    this.totalUses += 1;
    if (outcome === "success") {
      this.successes += 1;
    } else {
      this.failures += 1;
    }
    this.lastUpdatedRef = updatedAtRef;
  }

  successRate(): number {
    if (this.totalUses === 0) {
      return 1.0;
    }
    return this.successes / this.totalUses;
  }
}

// ---------------------------------------------------------------------------
// Convenience factory
// ---------------------------------------------------------------------------

/** Factory following the house `create*` style. */
export function createSkillLibrary(
  embedder: MemoryEmbedder,
  options?: SkillLibraryOptions
): SkillLibrary {
  return new SkillLibrary(embedder, options);
}
