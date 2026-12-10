/**
 * Multi-leg RANK FUSION: turn several independently-scored retrieval legs into one ordering, with a
 * per-document explanation of how that ordering was reached.
 *
 * ## The problem fusion solves, stated precisely
 *
 * Hybrid retrieval has four legs here — keyword/hybrid lexical, BM25, embedding cosine, graph
 * proximity — and their scores are NOT on the same scale. Cosine lives in [-1, 1]. BM25 is unbounded
 * above and depends on corpus size. Graph proximity is in (0, 1]. The hybrid law is a sum of counts
 * times weights and has no ceiling at all. Adding them and calling the result a ranking means the leg
 * with the largest numeric range silently dominates, and every "weight" is a fiction.
 *
 * Two principled answers exist, and this module ships both because they fail differently:
 *
 *  - **RRF (reciprocal rank fusion)** ignores score MAGNITUDE entirely and fuses RANKS:
 *    `score(d) = Σ_legs w_leg / (k + rank_leg(d))`. It is scale-free, needs no calibration, and is
 *    robust to a leg whose scores are wildly miscalibrated — which is why Letta's hybrid path and
 *    every serious search stack default to it (k = 60 is the standard constant from the original
 *    paper, and the value Letta uses). Its cost: it throws away the information that one document
 *    beat the next by a mile rather than a hair.
 *  - **Normalised linear fusion** min-max normalises each leg into [0, 1] and takes a weighted sum.
 *    It preserves margin, and it is fragile exactly where RRF is robust: one outlier compresses the
 *    whole leg toward zero.
 *
 * Neither is "the right one". RRF is the DEFAULT because an uncalibrated stack is the normal state of
 * the world, and because a ranking that cannot be destabilised by one weird score is the correct
 * default for a system whose scores users will never see.
 *
 * ## A document missing from a leg is missing, not zero
 *
 * A document a leg never returned gets NO contribution from that leg — it is not assigned rank
 * `last`, and it is not assigned score 0. That distinction matters: the graph leg returns nothing at
 * all when the query names no known entity, and treating that as "every document scored zero on
 * graph" would let an absent leg drag the whole ranking toward its own emptiness.
 *
 * ## Explainability is not optional here
 *
 * Every fused result carries its per-leg rank, raw score and contribution. That is the substrate a
 * ranking evaluation needs (which leg earned this hit?), the substrate a debugging session needs, and
 * the reason this is a separate module rather than three lines inside the scorer.
 */

/** The default RRF constant. 60 is the value from the original RRF paper and the field's convention. */
export const DEFAULT_RRF_K = 60;

/**
 * Whether a memory recall ORDERS its admitted set by rank fusion instead of by the additive law.
 *
 * PENDING MEASUREMENT. Set from the LoCoMo head-to-head at n=1527 by the run recorded in
 * `docs/programs/memory-eval/`; until that run lands this is `false` and the shipping ordering is
 * unchanged. `retrieval.rankFusion` switches it per query either way, so the arm is always
 * measurable without touching this line.
 */
export const DEFAULT_MEMORY_RANK_FUSION = false;

/** One leg's ranked output. */
export interface RankedLeg {
  /** Leg identity, echoed in every explanation. */
  readonly id: string;
  /** Documents this leg returned, BEST FIRST. Rank is derived from position, not from the score. */
  readonly hits: readonly RankedHit[];
  /** Relative weight. Default 1. */
  readonly weight?: number;
}

/** A document identity and its retrieval-leg score; position in the containing list supplies its rank. */
export interface RankedHit {
  readonly id: string;
  readonly score: number;
}

/** How one leg contributed to one document's fused score. */
export interface LegContribution {
  readonly leg: string;
  /** 1-based rank within the leg. */
  readonly rank: number;
  readonly rawScore: number;
  /** What this leg added to the fused score, after weighting. */
  readonly contribution: number;
}

/** One fused result. */
export interface FusedHit {
  readonly id: string;
  readonly score: number;
  /** Every leg that returned this document, best rank first. */
  readonly legs: readonly LegContribution[];
}

/** Reciprocal-rank fusion or a min-max-normalized weighted linear sum of retrieval legs. */
export type FusionMethod = "rrf" | "linear";

/**
 * How a leg's positions become RANKS when two documents scored IDENTICALLY inside that leg.
 *
 * - `"position"` (the pre-2026-07-29 behaviour): rank is the array index. Correct for a leg whose
 *   emitted order is itself a judgement.
 * - `"competition"`: equal scores share the BEST rank (1, 2, 2, 4 — standard competition ranking), so
 *   the leg contributes the same reciprocal to every document it could not tell apart.
 * - `"average"` (the DEFAULT): equal scores share the MEAN of the ranks the run occupies (1, 2.5,
 *   2.5, 4 — fractional ranking, the treatment ties get in every rank statistic). See below.
 *
 * The distinction is load-bearing for a leg whose score lands on a coarse lattice. Omega's keyword
 * leg is a sum of integer counts times fixed weights: on LoCoMo it produced ~15 distinct scores across
 * ~550 candidates. Under `"position"` that leg would hand RRF a fully-ordered list in which ~99% of
 * the order is the STORE'S INSERTION ORDER wearing a rank, and fusion would then treat insertion
 * order as evidence.
 *
 * ## Why `"competition"` is not the answer either, and `"average"` is
 *
 * Competition ranking hands the ENTIRE first tied run rank 1 — and therefore the MAXIMUM reciprocal a
 * leg can pay, `w/(k+1)` — to every document in it. On the LoCoMo keyword leg that run is ~37
 * documents wide. So the coarsest leg in the stack pays its top block exactly what a leg with 550
 * distinct scores pays its single best document, and it pays it 37 times. That is the same defect
 * this program already named twice — *a constant added to most of a corpus does not re-rank it, it
 * quantises it* — reappearing one layer up, inside the thing that was supposed to cure it.
 *
 * Fractional ranking says the honest thing instead: a document the leg placed somewhere in positions
 * 1..37 without preference has EXPECTED rank 19, so that is the rank it gets. The consequence is that
 * a leg's realised reciprocal range now falls out of its own RESOLUTION rather than being asserted —
 * a leg that can only tell 15 groups apart contributes a compressed range, a leg with 550 distinct
 * scores contributes the full one — and it does so with no per-leg constant anywhere. That is the
 * property the whole fusion path exists to buy, and `"competition"` silently gives it back.
 */
export type FusionTieRule = "position" | "competition" | "average";

/**
 * Tie rule when the caller names none.
 *
 * `"average"` rather than `"position"`: a fusion whose default reads the store's insertion order as
 * evidence is not a fusion. See {@link FusionTieRule}.
 */
export const DEFAULT_FUSION_TIES: FusionTieRule = "average";

/** Fusion method, reciprocal-rank constant, tie handling, and optional output-count limit. */
export interface FusionOptions {
  /**
   * `"rrf"` (reciprocal rank fusion) or `"linear"` (a min-max normalised weighted sum).
   *
   * @default "rrf"
   */
  readonly method?: FusionMethod;
  /**
   * The RRF constant. A larger value flattens the difference between top ranks. Ignored for `linear`.
   *
   * @default 60
   */
  readonly k?: number;
  /**
   * How one leg ranks records it scored identically: `"position"` keeps input order, `"competition"` gives the
   * whole tied block its best rank, and `"average"` gives each tied record the block's average rank.
   *
   * @default "average"
   */
  readonly ties?: FusionTieRule;
  /** Keep only the first `limit` fused results. When omitted, every fused result is returned. */
  readonly limit?: number;
  /**
   * Orders two ids whose fused scores are equal. When omitted, or when it returns 0, the ids are compared
   * as text. Give it a comparison of what the documents ARE, so the order does not follow a per-write id.
   */
  readonly tieBreak?: (left: string, right: string) => number;
}

/**
 * Fuse ranked legs into one ordering.
 *
 * Pure and total: no leg may be empty-checked by the caller, duplicate ids within a leg keep their
 * BEST rank, and ties break on id so the output is stable across runs and processes.
 */
export function fuseRankedLegs(legs: readonly RankedLeg[], options: FusionOptions = {}): FusedHit[] {
  const method = fusionMethod(options.method);
  const k = options.k ?? DEFAULT_RRF_K;
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`Fusion k must be a finite number >= 0; got ${String(k)}.`);
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 0)) {
    throw new RangeError(`Fusion limit must be an integer >= 0; got ${String(options.limit)}.`);
  }
  const ties = options.ties ?? DEFAULT_FUSION_TIES;
  const accumulated = new Map<string, { score: number; legs: LegContribution[] }>();

  for (const leg of legs) {
    if (leg === undefined || !Array.isArray(leg.hits) || leg.hits.length === 0) {
      continue;
    }
    const weight = leg.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`Fusion weight of leg "${leg.id}" must be a finite number >= 0; got ${String(weight)}.`);
    }
    const ranks = legRanks(leg.hits, ties);
    // Best rank wins for a duplicated id: a leg that returned the same document twice has not made
    // it twice as relevant.
    const bestRank = new Map<string, { rank: number; score: number }>();
    leg.hits.forEach((hit, position) => {
      if (typeof hit?.id !== "string" || hit.id.length === 0) {
        return;
      }
      const rank = ranks[position] as number;
      const existing = bestRank.get(hit.id);
      if (existing === undefined || rank < existing.rank) {
        bestRank.set(hit.id, { rank, score: hit.score });
      }
    });

    const normalize = method === "linear" ? minMaxNormalizer([...bestRank.values()].map((entry) => entry.score)) : undefined;
    for (const [id, entry] of bestRank) {
      const contribution =
        method === "rrf"
          ? weight / (k + entry.rank)
          : weight * (normalize === undefined ? 0 : normalize(entry.score));
      const bucket = accumulated.get(id);
      const record: LegContribution = {
        leg: leg.id,
        rank: entry.rank,
        rawScore: entry.score,
        contribution: Number(contribution.toFixed(8))
      };
      if (bucket === undefined) {
        accumulated.set(id, { score: contribution, legs: [record] });
      } else {
        bucket.score += contribution;
        bucket.legs.push(record);
      }
    }
  }

  const fused = [...accumulated.entries()]
    .map(([id, value]): FusedHit => ({
      id,
      score: Number(value.score.toFixed(8)),
      legs: [...value.legs].sort((a, b) => a.rank - b.rank || a.leg.localeCompare(b.leg))
    }))
    .sort((a, b) => b.score - a.score || options.tieBreak?.(a.id, b.id) || a.id.localeCompare(b.id));

  return options.limit === undefined ? fused : fused.slice(0, options.limit);
}

/**
 * The rank each POSITION in one leg's best-first list carries, under the chosen tie rule.
 *
 * Computed over the whole list rather than during the accumulating walk because a fractional rank
 * needs the run of equal scores that FOLLOWS a position as well as the one that precedes it — the
 * single-pass form `"competition"` used could not see it. The three rules differ only here; every
 * caller downstream reads a number.
 *
 * A hit with no usable id still OCCUPIES its position: dropping it would renumber the documents after
 * it and make a leg's ranks depend on the validity of its neighbours.
 */
function legRanks(hits: readonly RankedHit[], ties: FusionTieRule): number[] {
  const ranks = hits.map((_, position) => position + 1);
  if (ties === "position") {
    return ranks;
  }
  let runStart = 0;
  for (let position = 1; position <= hits.length; position += 1) {
    const same =
      position < hits.length && Object.is((hits[position] as RankedHit)?.score, (hits[runStart] as RankedHit)?.score);
    if (same) {
      continue;
    }
    // `[runStart, position)` is one run of identical scores. Competition ranking gives all of them the
    // run's FIRST rank; fractional ranking gives all of them the run's MEAN rank. A run of one is the
    // same number under both, which is why a leg with no ties is unaffected by this choice.
    const rank = ties === "competition" ? runStart + 1 : (runStart + 1 + position) / 2;
    for (let index = runStart; index < position; index += 1) {
      ranks[index] = rank;
    }
    runStart = position;
  }
  return ranks;
}

/**
 * Min-max normaliser over one leg's scores.
 *
 * A leg whose scores are all equal normalises to 1, not 0: "every candidate scored identically" means
 * the leg has no preference, not that it rejected everything. Mapping it to 0 would silently delete a
 * leg that is in fact unanimous.
 */
function minMaxNormalizer(scores: readonly number[]): (score: number) => number {
  const finite = scores.filter((score) => Number.isFinite(score));
  if (finite.length === 0) {
    return () => 0;
  }
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  if (max === min) {
    return () => 1;
  }
  return (score) => (Number.isFinite(score) ? (score - min) / (max - min) : 0);
}

/**
 * The fusion method, checked. TypeScript rejects anything but `"rrf"` and `"linear"`, but a method read
 * from JSON is not checked by the compiler, and an unknown one used to take the `linear` branch with no
 * normaliser: every contribution was 0, so the order fell back to the id tie-break with no error.
 */
function fusionMethod(value: FusionMethod | undefined): FusionMethod {
  if (value === undefined) {
    return "rrf";
  }
  if (value !== "rrf" && value !== "linear") {
    throw new TypeError(`Unknown fusion method ${JSON.stringify(value)}: expected "rrf" or "linear".`);
  }
  return value;
}
