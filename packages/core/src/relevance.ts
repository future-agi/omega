/**
 * Relevance component (`omega-relevance/v0`) — the attention-investment primitive.
 *
 * Raw vector similarity alone cannot answer "which pieces of information should I think about
 * RIGHT NOW given this goal?". A memory retrieved at high cosine similarity may be months stale,
 * sourced from an unreliable process, or carry very little new information for the current task.
 *
 * This module provides the composition layer between the upstream retrieval signal (similarity,
 * supplied by the caller — e.g. memory-embedding.ts) and the downstream attention-budget governor
 * (context-budget.ts). It does NOT embed, retrieve, or call any external service.
 *
 * RELEVANCE = f(similarity, reliability, recency, information-value)
 *
 *   relevance = sim^w_sim * rel^w_rel * rec^w_rec * (1 + iv * w_iv)
 *
 * where each factor is in [0, 1] and the weights are caller-configurable with sensible defaults.
 *
 * Design invariants (identical to entropy / context-rot / pre-action-auth components):
 *   - Protocol constant: OMEGA_RELEVANCE_PROTOCOL.
 *   - Default-OFF: nothing constructs this unless explicitly wired.
 *   - Pure / deterministic: no side effects, no Math.random, no wall-clock reads (clock injected
 *     via `now`). Every function with identical inputs produces identical outputs.
 *   - Advisory only: ranks and selects; does not write, delete, or mutate any store.
 *   - Fail-safe: missing optional fields degrade gracefully (not fail-open).
 */

export const OMEGA_RELEVANCE_PROTOCOL = "omega-relevance/v0" as const;

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

/**
 * A candidate information item submitted for relevance ranking.
 *
 * The caller (e.g. a memory retriever) injects the `similarity` score; this
 * module only computes the multi-factor RELEVANCE composition on top of it.
 *
 * Required:
 *   - `id`         — stable identifier; returned in ranked output.
 *   - `similarity` — raw retrieval signal in [0, 1] (cosine or hybrid score, normalised to [0,1]).
 *
 * Optional (degrade to neutral defaults when absent):
 *   - `reliability`      — operator/provenance confidence in [0, 1]. Default 1.0 (fully trusted).
 *   - `recencyScore`     — freshness in [0, 1]; 1 = just created/validated, 0 = infinitely stale.
 *                          Callers may compute this from age + half-life (see recencyFromAge helper).
 *   - `informationValue` — uncertainty-reduction toward the current goal in [0, 1]; 0 = no new
 *                          info, 1 = resolves all uncertainty. Maps onto Shannon information gain.
 *   - `tokenCost`        — estimated token cost when placed into context. Used by selectToInvest.
 *                          Defaults to 1 (all items equal cost) when absent.
 *   - `label`            — human-readable description for diagnostics.
 */
export interface RelevanceCandidate {
  readonly id: string;
  readonly similarity: number;
  readonly reliability?: number;
  readonly recencyScore?: number;
  readonly informationValue?: number;
  readonly tokenCost?: number;
  readonly label?: string;
}

/** A ranked candidate with its computed composite relevance score. */
export interface RankedCandidate {
  readonly id: string;
  readonly label?: string;
  /** Raw injected similarity (unchanged). */
  readonly similarity: number;
  /** Reliability factor used in computation (defaulted if absent from input). */
  readonly reliability: number;
  /** Recency factor used in computation (defaulted if absent from input). */
  readonly recencyScore: number;
  /** Information-value factor used in computation (defaulted if absent from input). */
  readonly informationValue: number;
  /** Token cost used in selectToInvest. */
  readonly tokenCost: number;
  /** Composite relevance score in [0, 1]. This is the ranking key. */
  readonly relevance: number;
  /** Breakdown of factor contributions for explainability. */
  readonly signals: RelevanceSignals;
}

/** Per-factor contribution breakdown for explainability / debugging. */
export interface RelevanceSignals {
  /** similarity^w_sim factor. */
  readonly similarityComponent: number;
  /** reliability^w_rel factor. */
  readonly reliabilityComponent: number;
  /** recencyScore^w_rec factor. */
  readonly recencyComponent: number;
  /** 1 + informationValue * w_iv additive boost. */
  readonly informationValueBoost: number;
  /** Product of the multiplicative components (before IV boost normalisation). */
  readonly multiplicativeScore: number;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * Weights and decay configuration for the relevance composition.
 *
 * The formula is:
 *
 *   raw = sim^w_sim * rel^w_rel * rec^w_rec * (1 + iv * w_iv)
 *   relevance = clamp(raw, 0, 1)
 *
 * The three multiplicative exponents govern how aggressively each factor
 * penalises a low value. An exponent of 1 means the factor contributes
 * linearly; >1 makes it a harder gate (low values penalised more steeply).
 *
 * The information-value weight is additive (boost, not gate) because IV is
 * usually sparse — most items have IV=0 — and we want it to LIFT highly
 * relevant items rather than to punish items with no IV estimate.
 */
export interface RankRelevanceOptions {
  /**
   * Exponent for the similarity factor. Default 1.0 (linear).
   * Higher values mean low-similarity items are penalised more steeply.
   */
  readonly similarityWeight?: number;
  /**
   * Exponent for the reliability factor. Default 1.5.
   * Slightly super-linear: an unreliable source is penalised more than its raw value.
   */
  readonly reliabilityWeight?: number;
  /**
   * Exponent for the recency factor. Default 1.0 (linear).
   */
  readonly recencyWeight?: number;
  /**
   * Additive coefficient for the information-value boost. Default 0.5.
   * A fully informative item (IV=1) multiplies the multiplicative score by 1.5.
   */
  readonly informationValueWeight?: number;
  /**
   * Default reliability when the candidate does not supply one. Default 1.0.
   * Set lower (e.g. 0.7) to apply a conservative prior on unattributed sources.
   */
  readonly defaultReliability?: number;
  /**
   * Default recency score when the candidate does not supply one. Default 1.0.
   * Set lower (e.g. 0.5) to conservatively discount items of unknown age.
   */
  readonly defaultRecencyScore?: number;
  /**
   * Default information-value when the candidate does not supply one. Default 0.0.
   * Keeps the IV boost inactive for items without an explicit IV estimate.
   */
  readonly defaultInformationValue?: number;
}

export interface SelectToInvestOptions {
  /**
   * Tie-breaking: when two items have equal relevance, prefer the one that
   * arrives earlier in the ranked array. Default behaviour — first in, first selected.
   */
  readonly tieBreakById?: boolean;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_SIMILARITY_WEIGHT = 1.0;
const DEFAULT_RELIABILITY_WEIGHT = 1.5;
const DEFAULT_RECENCY_WEIGHT = 1.0;
const DEFAULT_IV_WEIGHT = 0.5;
const DEFAULT_RELIABILITY = 1.0;
const DEFAULT_RECENCY = 1.0;
const DEFAULT_IV = 0.0;
const DEFAULT_TOKEN_COST = 1;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function safePow(base: number, exp: number): number {
  const b = clamp01(base);
  if (b === 0) return 0;
  if (exp === 0) return 1;
  return clamp01(Math.pow(b, exp));
}

// ---------------------------------------------------------------------------
// recencyFromAge — helper for callers computing recency from a timestamp
// ---------------------------------------------------------------------------

/**
 * Convert an item's age into a recency score using the same exponential decay
 * model as entropy.ts (`1 - 2^(-age / halfLife)`), inverted so that 0-age
 * items get recency 1 and infinitely-old items approach 0.
 *
 *   recency = 2^(-ageMs / halfLifeMs)
 *
 * Safe to pass directly as `recencyScore` in a {@link RelevanceCandidate}.
 *
 * @param ageMs       - Age of the item in milliseconds (>= 0).
 * @param halfLifeMs  - Half-life in milliseconds. Default: 7 days.
 */
export function recencyFromAge(ageMs: number, halfLifeMs = 7 * 24 * 60 * 60 * 1000): number {
  if (halfLifeMs <= 0) return ageMs > 0 ? 0 : 1;
  const raw = Math.pow(2, -Math.max(0, ageMs) / halfLifeMs);
  return clamp01(raw);
}

// ---------------------------------------------------------------------------
// rankRelevance
// ---------------------------------------------------------------------------

/**
 * Re-rank candidate information items by a composite RELEVANCE score.
 *
 * The composition is:
 *
 *   relevance = clamp(sim^w_sim * rel^w_rel * rec^w_rec * (1 + iv * w_iv), 0, 1)
 *
 * This ensures that a highly-similar-but-UNRELIABLE or STALE item ranks
 * below a slightly-less-similar-but-reliable-and-fresh one (the core
 * invariant of the relevance component), and that information-value (uncertainty
 * reduction toward the goal) provides an additive lift.
 *
 * PURE + DETERMINISTIC: no I/O, no randomness.
 *
 * @param query       - Query identifier or text (unused in score; carried for diagnostics only).
 * @param candidates  - Items with injected similarity scores and optional quality signals.
 * @param options     - Weight configuration.
 * @returns           - Candidates sorted descending by relevance, with full score breakdown.
 */
export function rankRelevance(
  query: string,
  candidates: readonly RelevanceCandidate[],
  options: RankRelevanceOptions = {}
): RankedCandidate[] {
  const wSim = options.similarityWeight ?? DEFAULT_SIMILARITY_WEIGHT;
  const wRel = options.reliabilityWeight ?? DEFAULT_RELIABILITY_WEIGHT;
  const wRec = options.recencyWeight ?? DEFAULT_RECENCY_WEIGHT;
  const wIV = options.informationValueWeight ?? DEFAULT_IV_WEIGHT;
  const defRel = clamp01(options.defaultReliability ?? DEFAULT_RELIABILITY);
  const defRec = clamp01(options.defaultRecencyScore ?? DEFAULT_RECENCY);
  const defIV = clamp01(options.defaultInformationValue ?? DEFAULT_IV);

  // suppress unused-parameter lint while keeping the API consistent with other organs
  void query;

  const ranked: RankedCandidate[] = candidates.map((c): RankedCandidate => {
    const similarity = clamp01(c.similarity);
    const reliability = clamp01(c.reliability ?? defRel);
    const recencyScore = clamp01(c.recencyScore ?? defRec);
    const informationValue = clamp01(c.informationValue ?? defIV);
    const tokenCost = Math.max(1, c.tokenCost ?? DEFAULT_TOKEN_COST);

    const simComp = safePow(similarity, wSim);
    const relComp = safePow(reliability, wRel);
    const recComp = safePow(recencyScore, wRec);
    const ivBoost = 1 + informationValue * wIV;

    const multiplicativeScore = simComp * relComp * recComp;
    const raw = multiplicativeScore * ivBoost;
    const relevance = Number(clamp01(raw).toFixed(6));

    const signals: RelevanceSignals = {
      similarityComponent: Number(simComp.toFixed(6)),
      reliabilityComponent: Number(relComp.toFixed(6)),
      recencyComponent: Number(recComp.toFixed(6)),
      informationValueBoost: Number(ivBoost.toFixed(6)),
      multiplicativeScore: Number(multiplicativeScore.toFixed(6))
    };

    const base: RankedCandidate = {
      id: c.id,
      similarity,
      reliability,
      recencyScore,
      informationValue,
      tokenCost,
      relevance,
      signals
    };

    // exactOptionalPropertyTypes: only set label when present
    if (c.label !== undefined) {
      return { ...base, label: c.label };
    }
    return base;
  });

  // Sort descending by relevance; ties broken by id (lexicographic) for full determinism.
  ranked.sort(
    (a, b) =>
      b.relevance - a.relevance || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );

  return ranked;
}

// ---------------------------------------------------------------------------
// selectToInvest
// ---------------------------------------------------------------------------

/** Result of a selectToInvest call. */
export interface InvestmentSelection {
  readonly protocol: typeof OMEGA_RELEVANCE_PROTOCOL;
  /** Items selected for context inclusion, in relevance-descending order. */
  readonly selected: RankedCandidate[];
  /** Items excluded because the budget was exhausted. */
  readonly excluded: RankedCandidate[];
  /** Token budget provided by the caller. */
  readonly attentionBudget: number;
  /** Total token cost of all selected items. */
  readonly tokensUsed: number;
  /** Remaining budget after selection. */
  readonly tokensRemaining: number;
  /** True when all candidates fit; false when budget was the binding constraint. */
  readonly budgetSufficient: boolean;
}

/**
 * Select the highest-relevance items that fit within an attention/token budget.
 *
 * Greedy algorithm: process candidates in descending relevance order; add each
 * one if its tokenCost fits in the remaining budget. Skip-and-continue (do NOT
 * skip all remaining) so that a large item cannot block smaller high-relevance
 * items that fit.
 *
 * Fail-safe: if `rankedCandidates` is empty or `attentionBudget` is <= 0, the
 * selection is empty (never throws).
 *
 * PURE + DETERMINISTIC: output depends only on inputs.
 *
 * @param rankedCandidates  - Output of {@link rankRelevance} (already sorted descending).
 * @param attentionBudget   - Maximum total token cost to admit.
 * @param options           - Selection configuration.
 */
export function selectToInvest(
  rankedCandidates: readonly RankedCandidate[],
  attentionBudget: number,
  options: SelectToInvestOptions = {}
): InvestmentSelection {
  void options; // reserved for future tie-breaking extensions

  const budget = Math.max(0, attentionBudget);
  const selected: RankedCandidate[] = [];
  const excluded: RankedCandidate[] = [];
  let tokensUsed = 0;

  for (const candidate of rankedCandidates) {
    const cost = Math.max(1, candidate.tokenCost);
    if (tokensUsed + cost <= budget) {
      selected.push(candidate);
      tokensUsed += cost;
    } else {
      excluded.push(candidate);
    }
  }

  return {
    protocol: OMEGA_RELEVANCE_PROTOCOL,
    selected,
    excluded,
    attentionBudget: budget,
    tokensUsed,
    tokensRemaining: Math.max(0, budget - tokensUsed),
    budgetSufficient: excluded.length === 0
  };
}
