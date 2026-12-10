/**
 * recombination.ts — SEXUAL recombination of two lineages (Phase 5; the owner's "merge two lineages").
 *
 * The population already has asexual reproduction (`survival-pressure.reproduceSurvivor`, one parent) and elite
 * MIGRATION (`distributed-rsi`, seed an island from one migrated elite). Missing is true CROSSOVER: when TWO
 * separate lineages have each evolved DIFFERENT good changes, merge them to seek a child that carries both
 * advantages. A merge is a HYPOTHESIS, not a guarantee ("not true always" — Hill-Robertson; bad epistasis), so
 * the child is EXECUTE-evaluated and KEPT ONLY IF IT BEATS BOTH PARENTS (fail-closed; both parents survive a
 * failed merge). Grounded in Fisher-Muller (1932), Maynard Smith *Evolution of Sex* (1978), and Holland's
 * building-block recombination (1975): combine proven partial solutions; let reality keep the wins.
 *
 * Domain-agnostic: the caller supplies `merge` (how to cross two genomes) and `evaluate` (the held-out / executed
 * fitness — NEVER the producer's opinion). The kept child records BOTH parents → a two-parent lineage-DAG node.
 */

/** A lineage = heritable material + its EXECUTED fitness (from the producer-independent grader). */
export interface Lineage<G> {
  readonly id: string;
  readonly genome: G;
  readonly fitness: number;
}

export interface RecombineOptions<G> {
  /** Cross two parents' candidates → one or more candidate children. Domain-supplied (git-merge, param-blend, …). */
  readonly merge: (a: G, b: G) => G | readonly G[] | Promise<G | readonly G[]>;
  /** EVALUATE a child by EXECUTION against reality (the held-out grader). Must be producer-independent. */
  readonly evaluate: (child: G) => number | Promise<number>;
  /** A child must EXCEED both parents by this margin (default 0 = strictly greater). */
  readonly margin?: number;
  /** Override the "beats a parent" test (e.g. a Bayesian probBetter for noisy fitness). Default: strict + margin. */
  readonly betterThan?: (childFitness: number, parentFitness: number) => boolean;
  /** Build the merged child's lineage id from both parents (records the 2-parent merge node). */
  readonly childId?: (a: Lineage<G>, b: Lineage<G>, index: number) => string;
}

export interface RecombineCandidate<G> {
  readonly genome: G;
  readonly fitness: number;
  readonly beatsBoth: boolean;
}

export interface RecombineResult<G> {
  /** The kept child — present ONLY if it beats BOTH parents by the margin (a two-parent lineage node). */
  readonly child?: Lineage<G>;
  readonly kept: boolean;
  /** Every evaluated candidate (for the lineage DAG / audit), best first. */
  readonly candidates: readonly RecombineCandidate<G>[];
  readonly parents: readonly [string, string];
  readonly reason: string;
}

/**
 * Recombine two lineages: merge → execute-evaluate the child(ren) → keep one ONLY if it beats BOTH parents.
 * Fail-closed: if no candidate beats both, `kept` is false, no child is returned, and both parents survive.
 */
export async function recombineLineages<G>(
  a: Lineage<G>,
  b: Lineage<G>,
  options: RecombineOptions<G>,
): Promise<RecombineResult<G>> {
  const margin = options.margin ?? 0;
  const beats = options.betterThan ?? ((child: number, parent: number) => child > parent + margin);
  const childId = options.childId ?? ((pa, pb, i) => `${pa.id}+${pb.id}#${i}`);

  const merged = await options.merge(a.genome, b.genome);
  const genomes = Array.isArray(merged) ? merged : [merged as G];
  if (genomes.length === 0) {
    return { kept: false, candidates: [], parents: [a.id, b.id], reason: "merge produced no candidates" };
  }

  const candidates: RecombineCandidate<G>[] = [];
  for (const genome of genomes) {
    const fitness = await options.evaluate(genome);
    const beatsBoth = beats(fitness, a.fitness) && beats(fitness, b.fitness);
    candidates.push({ genome, fitness, beatsBoth });
  }
  candidates.sort((x, y) => y.fitness - x.fitness);

  const winnerIndex = candidates.findIndex((c) => c.beatsBoth);
  if (winnerIndex < 0) {
    return {
      kept: false,
      candidates,
      parents: [a.id, b.id],
      reason: `no child beat both parents (best=${candidates[0]?.fitness.toFixed(3)}, parents=${a.fitness.toFixed(3)}/${b.fitness.toFixed(3)}) — discarded, both parents survive`,
    };
  }
  const winner = candidates[winnerIndex]!;
  return {
    child: { id: childId(a, b, winnerIndex), genome: winner.genome, fitness: winner.fitness },
    kept: true,
    candidates,
    parents: [a.id, b.id],
    reason: `child beat both parents (${winner.fitness.toFixed(3)} > ${Math.max(a.fitness, b.fitness).toFixed(3)})`,
  };
}

/**
 * Pick the best PAIR of lineages to recombine: high COMBINED fitness × high DIVERGENCE (distant lineages carry
 * different building blocks — the pairs where crossover pays off; identical lineages gain nothing). `distance`
 * in [0,1]; returns undefined for a population of < 2. Greedy over all pairs (fine for modest populations).
 */
export function selectRecombinationPair<G>(
  population: readonly Lineage<G>[],
  distance: (a: Lineage<G>, b: Lineage<G>) => number,
): readonly [Lineage<G>, Lineage<G>] | undefined {
  if (population.length < 2) return undefined;
  let best: { score: number; pair: [Lineage<G>, Lineage<G>] } | undefined;
  for (let i = 0; i < population.length; i += 1) {
    for (let j = i + 1; j < population.length; j += 1) {
      const a = population[i]!;
      const b = population[j]!;
      const score = (a.fitness + b.fitness) * distance(a, b);
      if (best === undefined || score > best.score) best = { score, pair: [a, b] };
    }
  }
  return best?.pair;
}
