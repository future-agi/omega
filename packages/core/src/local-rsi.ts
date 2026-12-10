/**
 * local-rsi.ts — the M1 capstone: the local recursive-self-improvement loop, end to end.
 *
 * Repeated evolutionary rounds (variation → HELD-OUT selection → recombination → propagation) drive a seed
 * population up the fitness landscape, and EVERY adopted change — each mutation (1 parent) and each recombination
 * (a 2-parent merge that beat both) — is recorded into a TAMPER-EVIDENT lineage DAG. The improvement is
 * attributable to the RSI (no human in the loop) and verified HELD-OUT (`evaluate` is the producer-independent
 * grader, never the producer's opinion). This is the framework backbone of "give Omega a goal; it improves
 * itself over time, with a merge-able lineage" — model-agnostic, framework-tested without a model.
 */

import { runEvolutionaryRound, type EvolutionaryRoundOptions } from "./evolutionary-round.js";
import { createLineageDag, type LineageDag } from "./lineage-dag.js";
import type { Lineage } from "./recombination.js";

export interface RunLocalRsiOptions<G> extends EvolutionaryRoundOptions<G> {
  /** Maximum rounds to run. */
  readonly rounds: number;
  /** Stop early when a round converges (low entropy + no improvement + no recombination). Default true. */
  readonly stopOnConverged?: boolean;
  readonly summaryOf?: (lineage: Lineage<G>) => string;
}

export interface RunLocalRsiResult<G> {
  readonly best: Lineage<G>;
  readonly initialBest: Lineage<G>;
  /** Held-out fitness gained over the seed (≥ 0; the best never regresses — keep-best). */
  readonly totalDelta: number;
  /** True iff held-out fitness rose AND it came from an adopted lineage node (attributable to self-improvement, not a human). */
  readonly improvedByRsi: boolean;
  readonly roundsRun: number;
  /** Tamper-evident lineage DAG: genesis seeds + every adopted mutation + 2-parent recombination node. */
  readonly lineage: LineageDag;
}

const bestOf = <G>(pop: readonly Lineage<G>[]): Lineage<G> => pop.reduce((m, l) => (l.fitness > m.fitness ? l : m), pop[0]!);

export async function runLocalRsi<G>(seed: readonly Lineage<G>[], options: RunLocalRsiOptions<G>): Promise<RunLocalRsiResult<G>> {
  if (seed.length === 0) throw new Error("runLocalRsi: empty seed population");
  const stopOnConverged = options.stopOnConverged ?? true;
  const lineage = createLineageDag();
  for (const s of seed) {
    lineage.add({ id: s.id, parents: [], fitness: s.fitness, ...(options.summaryOf !== undefined ? { summary: options.summaryOf(s) } : {}) });
  }
  const initialBest = bestOf(seed);

  // A SHARED id generator across rounds so variant ids never collide (the per-round default would reset).
  let counter = 0;
  const idgen = options.idgen ?? (() => `g${++counter}`);

  let population = seed;
  let roundsRun = 0;
  let adoptedAny = false;
  for (let r = 0; r < options.rounds; r += 1) {
    const res = await runEvolutionaryRound(population, { ...options, idgen });
    roundsRun += 1;
    for (const node of res.adopted) {
      if (lineage.get(node.id) === undefined) {
        lineage.add({ id: node.id, parents: node.parents, fitness: node.fitness });
        adoptedAny = true;
      }
    }
    population = res.population;
    if (stopOnConverged && res.converged) break;
  }

  const best = bestOf(population);
  const totalDelta = best.fitness - initialBest.fitness;
  return {
    best,
    initialBest,
    totalDelta,
    improvedByRsi: totalDelta > 0 && adoptedAny,
    roundsRun,
    lineage,
  };
}
