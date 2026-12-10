import { createHash } from "node:crypto";

/**
 * Entropy component (`omega-entropy/v0`) — the second-law governance primitive.
 *
 * Nature's second law: entropy always rises without work. The same principle governs knowledge
 * and memory inside a long-running agent system:
 *
 *   - Knowledge/memory/skills DECAY (staleness, confidence drift, contradiction) unless the system
 *     spends energy — negentropic work — to maintain order.
 *   - Shannon entropy = uncertainty = exactly where curiosity should focus: reducing uncertainty IS
 *     learning, and the highest-entropy (most-uncertain / most-stale) items are the correct
 *     curiosity targets.
 *   - Maintenance debt accumulates the same way physical systems accrue disorder — quantifying it
 *     turns a vague feeling of "things are getting stale" into a governed, actionable number.
 *
 * Design invariants (identical to context-rot / survival-pressure components):
 *   - Default-OFF: nothing constructs this unless explicitly wired; an unwired run is byte-identical
 *     to a tree without this module.
 *   - Pure / deterministic: no side effects, no Math.random, no wall-clock reads (clock injected via
 *     `now`). Every function with identical inputs produces identical outputs.
 *   - Advisory only: quantifies and surfaces disorder; does not write, delete, or mutate any store.
 *   - A /vN protocol constant so callers can detect schema evolution.
 */

export const OMEGA_ENTROPY_PROTOCOL = "omega-entropy/v0" as const;

// ---------------------------------------------------------------------------
// Shannon entropy
// ---------------------------------------------------------------------------

/**
 * Compute the Shannon entropy of a probability distribution.
 *
 *   H(X) = -∑ p_i * log2(p_i)   (bits; 0*log(0) := 0 by convention)
 *
 * The input may be an un-normalised frequency vector (any non-negative numbers); the function
 * normalises them to probabilities internally.  Negative values are treated as 0.
 *
 * Returns 0 for a point distribution (complete certainty) and log2(N) for a uniform one (maximum
 * uncertainty over N equally-likely outcomes).
 *
 * @param distribution - Array of non-negative probability masses or raw counts.
 * @returns Entropy in bits (>= 0).
 */
export function shannonEntropy(distribution: readonly number[]): number {
  const counts = distribution.map((v) => (v > 0 ? v : 0));
  const total = counts.reduce((s, v) => s + v, 0);
  if (total === 0) return 0; // degenerate: no information at all → 0

  let h = 0;
  for (const c of counts) {
    if (c === 0) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return h < 0 ? 0 : h; // guard floating-point underflow
}

/**
 * Normalised Shannon entropy — Shannon entropy divided by log2(N), yielding a 0..1 value.
 *
 *   0 = perfectly certain (one outcome has all probability mass)
 *   1 = maximally uncertain (uniform distribution)
 *
 * Returns 0 for distributions of length <= 1 (no uncertainty possible).
 *
 * @param distribution - Array of non-negative probability masses or raw counts.
 * @returns Entropy in [0, 1].
 */
export function normalizedEntropy(distribution: readonly number[]): number {
  const n = distribution.filter((v) => v > 0).length;
  if (n <= 1) return 0;
  const maxH = Math.log2(n);
  if (maxH === 0) return 0;
  return Math.min(1, shannonEntropy(distribution) / maxH);
}

// ---------------------------------------------------------------------------
// Knowledge-disorder assessment
// ---------------------------------------------------------------------------

/**
 * A single knowledge or memory item submitted for disorder assessment.
 *
 * Required:
 *   - `id`             — stable identifier (used in priority output + fingerprint)
 *   - `lastValidatedAt` — ms-epoch timestamp of the last successful validation/refresh;
 *                         the further in the past, the more it contributes to disorder.
 *   - `confidence`     — operator's confidence in the item's current accuracy, in [0, 1];
 *                        lower confidence → more disorder.
 *
 * Optional:
 *   - `contradicts`    — true if this item is known to contradict another record in the store;
 *                        contradictions are a hard disorder signal.
 *   - `label`          — human-readable description (passed through in priority output).
 */
export interface KnowledgeItem {
  readonly id: string;
  readonly lastValidatedAt: number; // ms epoch
  readonly confidence: number;      // 0..1
  readonly contradicts?: boolean;
  readonly label?: string;
}

export interface AssessKnowledgeDisorderOptions {
  /**
   * Wall-clock "now" in ms epoch. Defaults to Date.now() if omitted, but callers are encouraged
   * to inject it for full determinism in tests.
   */
  readonly now?: number;
  /**
   * Half-life for freshness decay in milliseconds.  An item last validated one half-life ago
   * contributes 0.5 staleness; two half-lives → 0.75 staleness; etc.
   * Default: 7 days (604_800_000 ms).
   */
  readonly freshnessHalfLifeMs?: number;
  /**
   * Weight of the staleness component in the per-item disorder score.
   * Must be in [0, 1]; complementary weight applied to confidence disorder.
   * Default: 0.5.
   */
  readonly stalenessWeight?: number;
  /**
   * Extra additive disorder penalty per item flagged as contradictory.
   * Default: 0.3 (clamped so total item disorder never exceeds 1).
   */
  readonly contradictionPenalty?: number;
  /**
   * How many of the highest-disorder items to return as curiosity targets (priority list).
   * Default: 5.
   */
  readonly topK?: number;
}

/** A per-item breakdown of disorder contributors — aids explainability. */
export interface ItemDisorder {
  readonly itemId: string;
  readonly label?: string;
  /** Staleness in [0, 1]: 0 = just validated, 1 = infinitely stale. */
  readonly staleness: number;
  /** Confidence disorder in [0, 1]: 1 - confidence. */
  readonly confidenceDisorder: number;
  /** True if flagged as contradicting another item. */
  readonly contradicts: boolean;
  /** Composite disorder score for this item in [0, 1]. */
  readonly disorder: number;
}

/** The full knowledge-disorder assessment result. */
export interface KnowledgeDisorderReport {
  readonly protocol: typeof OMEGA_ENTROPY_PROTOCOL;
  /** Population-level disorder in [0, 1] — 0 = perfect order, 1 = complete chaos. */
  readonly disorder: number;
  /**
   * Maintenance debt in [0, 1] — the total negentropic work still outstanding, normalised by
   * population size.  Rises as items accumulate staleness/drift/contradictions; falls as work is
   * done (re-validation, consolidation, pruning).
   *
   * Concretely: the mean of per-item disorder weighted by item count; identical to `disorder` at
   * the population level but phrased as "work owed" rather than "current state of decay".
   */
  readonly maintenanceDebt: number;
  /**
   * The highest-disorder items, sorted descending — these are the curiosity targets.  The component
   * that surfaces these is by definition doing the Shannon-optimal thing: reducing uncertainty
   * fastest by attending to the most-uncertain items first.
   */
  readonly priorityItems: readonly ItemDisorder[];
  /** All per-item breakdowns (unsorted, preserves input order). */
  readonly itemBreakdowns: readonly ItemDisorder[];
  /** SHA-256 fingerprint (first 32 hex chars) of the input items + options, for caching. */
  readonly fingerprint: string;
  /** ISO-8601 string of the evaluation timestamp. */
  readonly evaluatedAt: string;
  /**
   * Shannon entropy (in bits) of the per-item disorder distribution.
   * High entropy here means disorder is spread uniformly across items (no obvious single target);
   * low entropy means one item dominates (curiosity should focus there immediately).
   */
  readonly disorderDistributionEntropy: number;
  /** Normalised [0..1] version of disorderDistributionEntropy. */
  readonly disorderDistributionEntropyNormalized: number;
  /** Second-law note: encoded as a protocol-level invariant. */
  readonly secondLawNote: string;
}

// ---------------------------------------------------------------------------
// Core assessment function
// ---------------------------------------------------------------------------

const SECOND_LAW_NOTE =
  "Disorder rises without negentropic work (re-validation / consolidation / pruning). " +
  "This report quantifies the accumulated decay and the work required to restore order. " +
  "Protocol: omega-entropy/v0.";

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

/**
 * Compute per-item staleness using exponential decay (half-life model).
 *
 *   staleness = 1 - 2^(-age / halfLife)
 *
 * This is bounded in [0, 1): an item validated "now" has staleness 0; one validated infinitely
 * long ago asymptotes to 1.  The half-life controls how fast decay accumulates: at exactly one
 * half-life, staleness = 0.5.
 */
function computeStaleness(lastValidatedAt: number, now: number, halfLifeMs: number): number {
  const ageMs = Math.max(0, now - lastValidatedAt);
  if (halfLifeMs <= 0) return ageMs > 0 ? 1 : 0;
  return clamp01(1 - Math.pow(2, -ageMs / halfLifeMs));
}

/**
 * Assess the disorder of a knowledge/memory population.
 *
 * PURE: no network, no filesystem, no side effects. Deterministic for identical inputs (when
 * `options.now` is explicitly provided; if omitted, Date.now() is called once, which makes the
 * result time-dependent — always inject `now` in tests).
 *
 * The second-law framing:
 *   - Each item's disorder accumulates from two independent decay channels: staleness (time-domain
 *     decay from lack of re-validation) and confidence drift (the operator's stated uncertainty).
 *   - Contradiction is a hard additive penalty — a contradicted fact is actively harmful, not merely
 *     stale.
 *   - The population-level disorder is the mean per-item disorder (bounded 0..1).
 *   - Maintenance debt = the same number, phrased as "work owed" (negentropic effort to return to order).
 *   - Priority items = the highest-disorder items (the curiosity targets that reduce uncertainty fastest).
 *
 * @param items   - The knowledge/memory items to assess. Empty array yields zero disorder.
 * @param options - Configuration (see AssessKnowledgeDisorderOptions). All fields optional.
 * @returns       - A KnowledgeDisorderReport.
 */
export function assessKnowledgeDisorder(
  items: readonly KnowledgeItem[],
  options: AssessKnowledgeDisorderOptions = {}
): KnowledgeDisorderReport {
  const now = options.now ?? Date.now();
  const halfLifeMs = options.freshnessHalfLifeMs ?? 7 * 24 * 60 * 60 * 1000; // 7 days
  const stalenessWeight = clamp01(options.stalenessWeight ?? 0.5);
  const confidenceWeight = 1 - stalenessWeight;
  const contradictionPenalty = clamp01(options.contradictionPenalty ?? 0.3);
  const topK = Math.max(0, Math.floor(options.topK ?? 5));

  const evaluatedAt = new Date(now).toISOString();
  const fp = fingerprintOf({ items, options: { ...options, now } });

  if (items.length === 0) {
    return {
      protocol: OMEGA_ENTROPY_PROTOCOL,
      disorder: 0,
      maintenanceDebt: 0,
      priorityItems: [],
      itemBreakdowns: [],
      fingerprint: fp,
      evaluatedAt,
      disorderDistributionEntropy: 0,
      disorderDistributionEntropyNormalized: 0,
      secondLawNote: SECOND_LAW_NOTE
    };
  }

  const breakdowns: ItemDisorder[] = items.map((item) => {
    const staleness = computeStaleness(item.lastValidatedAt, now, halfLifeMs);
    const confidenceDisorder = clamp01(1 - clamp01(item.confidence));
    const contradicts = item.contradicts === true;

    const baseDisorder = stalenessWeight * staleness + confidenceWeight * confidenceDisorder;
    const disorder = clamp01(baseDisorder + (contradicts ? contradictionPenalty : 0));

    const entry: ItemDisorder = {
      itemId: item.id,
      staleness: Number(staleness.toFixed(6)),
      confidenceDisorder: Number(confidenceDisorder.toFixed(6)),
      contradicts,
      disorder: Number(disorder.toFixed(6))
    };
    // exactOptionalPropertyTypes: only set label when it is actually present
    if (item.label !== undefined) {
      return { ...entry, label: item.label };
    }
    return entry;
  });

  const totalDisorder = breakdowns.reduce((s, b) => s + b.disorder, 0) / breakdowns.length;
  const disorderScore = Number(clamp01(totalDisorder).toFixed(6));

  // Maintenance debt = same as disorder but semantically framed as work owed.
  const maintenanceDebt = disorderScore;

  // Priority items: highest-disorder first; ties broken by itemId (lexicographic) for determinism.
  const sorted = [...breakdowns].sort(
    (a, b) => b.disorder - a.disorder || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0)
  );
  const priorityItems = sorted.slice(0, topK);

  // Shannon entropy of the disorder distribution — how concentrated vs spread is the uncertainty?
  const disorderValues = breakdowns.map((b) => b.disorder);
  const distEntropy = shannonEntropy(disorderValues);
  const distEntropyNorm = normalizedEntropy(disorderValues);

  return {
    protocol: OMEGA_ENTROPY_PROTOCOL,
    disorder: disorderScore,
    maintenanceDebt,
    priorityItems,
    itemBreakdowns: breakdowns,
    fingerprint: fp,
    evaluatedAt,
    disorderDistributionEntropy: Number(distEntropy.toFixed(6)),
    disorderDistributionEntropyNormalized: Number(distEntropyNorm.toFixed(6)),
    secondLawNote: SECOND_LAW_NOTE
  };
}
