/**
 * evolutionary-round.ts — one round of the RSI evolutionary loop (Phase 5 assembler).
 *
 * Ties the proven pieces into the loop the owner specified: VARIATION (a few divergent variants per parent;
 * diversity sourced from the caller's `vary` — social/method design, not model-swap) → SELECTION (each variant
 * kept only if it beats its parent by execution-grounded fitness) → RECOMBINATION (the most divergent
 * high-fitness pair is crossed; the child kept only if it beats BOTH parents) → PROPAGATION (winners handed to
 * the caller to publish/adopt/migrate). Population entropy (entropyFromOutcomes) is the control read-out: low
 * entropy + no improvement = a converged, confident-wrong-risk round → inject more variation.
 *
 * Model-agnostic and benchmark-agnostic: `vary` / `evaluate` / `merge` / `distance` are injected, so the SAME
 * round serves any genome (a solution, a config, a code-set) and is framework-tested without a model. `evaluate`
 * MUST be the producer-independent held-out fitness — selection is downstream of reality, never of belief.
 */

import { recombineLineages, selectRecombinationPair, type Lineage } from "./recombination.js";
import { entropyFromOutcomes } from "./entropy-depth.js";

export interface EvolutionaryRoundOptions<G> {
  /** Produce divergent VARIANTS of a parent's candidate (variation; diversity from social/method design). */
  readonly vary: (parent: Lineage<G>) => Promise<readonly G[]> | readonly G[];
  /** EXECUTE-evaluate a candidate's fitness — the producer-independent held-out signal. */
  readonly evaluate: (genome: G) => Promise<number> | number;
  /** Cross two candidates (for recombination). */
  readonly merge: (a: G, b: G) => G | readonly G[] | Promise<G | readonly G[]>;
  /** Genome distance in [0,1] — to pick the most divergent high-fitness recombination pair. */
  readonly distance: (a: Lineage<G>, b: Lineage<G>) => number;
  /** Bucket key for population entropy (default: JSON of candidate). */
  readonly keyOf?: (genome: G) => string;
  /** Margin a variant/child must EXCEED its parent(s) by (default 0). */
  readonly margin?: number;
  /** PROPAGATE the round's winners (publish / adopt / migrate). Optional. */
  readonly propagate?: (winners: readonly Lineage<G>[]) => void | Promise<void>;
  readonly idgen?: () => string;
}

export interface EvolutionaryRoundResult<G> {
  /** Survivors (each parent's best improved variant) + any recombination child that beat both parents. */
  readonly population: readonly Lineage<G>[];
  readonly best: Lineage<G>;
  readonly variation: { readonly entropy: number; readonly evaluated: number; readonly improved: number };
  /** Present iff a recombination child beat both parents this round (a 2-parent lineage node). */
  readonly recombined?: Lineage<G>;
  /** New lineage nodes adopted this round (mutation: 1 parent; recombination: 2 parents) — for lineage recording. */
  readonly adopted: readonly { readonly id: string; readonly parents: readonly string[]; readonly fitness: number }[];
  /** best new fitness − best prior fitness (≥ 0; selection never regresses the best — keep-best). */
  readonly bestFitnessDelta: number;
  /** True when the population converged (low entropy) with no improvement — inject more variation next round. */
  readonly converged: boolean;
}

export async function runEvolutionaryRound<G>(
  population: readonly Lineage<G>[],
  options: EvolutionaryRoundOptions<G>,
): Promise<EvolutionaryRoundResult<G>> {
  if (population.length === 0) throw new Error("runEvolutionaryRound: empty population");
  const margin = options.margin ?? 0;
  const keyOf = options.keyOf ?? ((g: G) => JSON.stringify(g));
  let counter = 0;
  const idgen = options.idgen ?? (() => `v${++counter}`);
  const priorBest = population.reduce((m, l) => (l.fitness > m.fitness ? l : m), population[0]!);

  // VARIATION + SELECTION: each parent spawns variants; keep its best variant that beats it (else the parent — keep-best).
  const survivors: Lineage<G>[] = [];
  const variantGenomes: G[] = [];
  const adopted: { id: string; parents: readonly string[]; fitness: number }[] = [];
  let improved = 0;
  let evaluated = 0;
  for (const parent of population) {
    let best = parent;
    for (const genome of await options.vary(parent)) {
      variantGenomes.push(genome);
      const fitness = await options.evaluate(genome);
      evaluated += 1;
      if (fitness > best.fitness + margin) best = { id: idgen(), genome, fitness };
    }
    if (best !== parent) {
      improved += 1;
      adopted.push({ id: best.id, parents: [parent.id], fitness: best.fitness });
    }
    survivors.push(best);
  }
  const entropy = entropyFromOutcomes(variantGenomes, keyOf);

  // RECOMBINATION: cross the most divergent high-fitness pair; keep the child only if it beats BOTH.
  let recombined: Lineage<G> | undefined;
  const pair = selectRecombinationPair(survivors, options.distance);
  if (pair !== undefined) {
    const res = await recombineLineages(pair[0], pair[1], { merge: options.merge, evaluate: options.evaluate, margin });
    if (res.kept && res.child !== undefined) {
      recombined = res.child;
      survivors.push(res.child);
      adopted.push({ id: res.child.id, parents: [pair[0].id, pair[1].id], fitness: res.child.fitness });
    }
  }

  const best = survivors.reduce((m, l) => (l.fitness > m.fitness ? l : m), survivors[0]!);

  // PROPAGATION: hand the winners (anything beating the prior best) to the caller to publish/adopt/migrate.
  if (options.propagate !== undefined) {
    const winners = survivors.filter((l) => l.fitness > priorBest.fitness);
    if (winners.length > 0) await options.propagate(winners);
  }

  const bestFitnessDelta = best.fitness - priorBest.fitness;
  return {
    population: survivors,
    best,
    variation: { entropy, evaluated, improved },
    ...(recombined !== undefined ? { recombined } : {}),
    adopted,
    bestFitnessDelta,
    converged: entropy < 0.3 && improved === 0 && recombined === undefined,
  };
}
