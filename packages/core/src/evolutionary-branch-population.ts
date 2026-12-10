/**
 * Evolutionary branch population (`omega-evolutionary-branch-population/v0`).
 *
 * Your idea, made concrete: keep MANY branches of the codebase — one per agent-type VARIANT — and evolve
 * them. Each `BranchVariant` is a whole-agent variant materialized as a code branch; its GENOME is the set
 * of capability ids it carries (the heritable traits / forged tools / config). A generation:
 *
 *   evaluate every branch  →  cull the unfit (survival-pressure)  →  the survivors REPRODUCE
 *   (offspring fork off a parent branch, INHERITING its genome + a mutation)  →  repeat.
 *
 * This is NOT the single-code merge-back loop (that just commits ONE verified artifact). This is the OUTER
 * improvement cycle: a POPULATION search where whole agent variants compete, the fittest survive and breed,
 * and beneficial traits spread. It composes the existing engine unchanged — `selectSurvivors` /
 * `reproduceSurvivor` for cull+breed, the shared capability plane for CROSS-LINEAGE transfer (a trait one
 * agent type evolves becomes available to another). Branch materialization is a port (`BranchStore`):
 * in-memory for tests, git-backed (a real branch per variant) in production, with the merge-back gate
 * ensuring only VERIFIED traits propagate. Pure / deterministic / fail-soft.
 */

import {
  reproduceSurvivor,
  selectSurvivors,
  type SurvivalEntity,
  type SurvivalSelectionOptions
} from "./survival-pressure.js";
import type { MultiGoalCapabilityPlane } from "./multi-goal-rsi.js";

export const OMEGA_EVOLUTIONARY_BRANCH_POPULATION_PROTOCOL = "omega-evolutionary-branch-population/v0" as const;

/** A variant of the agent, materialized as a code branch. Genome = the capability ids it carries. */
export interface BranchVariant {
  readonly id: string;
  /** The lineage — which agent type this variant belongs to (e.g. "tb-coder", "chat"). */
  readonly agentType: string;
  /** Git ref / materialization handle for this variant's code. */
  readonly branchRef: string;
  /** Heritable traits: capability ids forged/carried on this branch. */
  readonly genome: readonly string[];
  readonly generation: number;
  readonly parentId?: string;
}

export interface BranchFitness {
  /** 0..1 success of this branch on its goal's evaluation (e.g. TB-2 pass rate). */
  readonly successRate: number;
  readonly sampleSize: number;
  readonly costEfficiency?: number;
}

export interface BranchEvaluator {
  evaluate(variant: BranchVariant): Promise<BranchFitness> | BranchFitness;
}

/** Materializes branches. In-memory for tests; git-backed (fork a real branch + merge-back verified traits) in prod. */
export interface BranchStore {
  /** Fork a child branch off `parent`, grafting `addedCapabilities` into it; return the child's branchRef. */
  fork(parent: BranchVariant, childId: string, addedCapabilities: readonly string[]): Promise<string> | string;
}

export interface EvolveBranchPopulationOptions {
  readonly generations: number;
  readonly evaluator: BranchEvaluator;
  readonly branchStore: BranchStore;
  /** Max surviving variants per generation (carrying capacity). Default = seed size. */
  readonly carryingCapacity?: number;
  readonly survival?: SurvivalSelectionOptions;
  /** Mutation: capability ids a freshly-forged offspring gains beyond what it inherits. Default none. */
  readonly mutate?: (parent: BranchVariant, generation: number) => readonly string[];
  /** Offspring per surviving parent each generation. Default 1. */
  readonly offspringPerParent?: number;
  /** Shared capability plane — inherited/forged traits are published for CROSS-LINEAGE transfer. */
  readonly capabilityPlane?: MultiGoalCapabilityPlane;
}

export interface EvaluatedBranchVariant extends BranchVariant {
  readonly successRate: number;
  readonly fitness: number;
}

export interface BranchPopulationResult {
  readonly protocol: typeof OMEGA_EVOLUTIONARY_BRANCH_POPULATION_PROTOCOL;
  readonly population: readonly EvaluatedBranchVariant[];
  readonly best: EvaluatedBranchVariant | null;
  /** Population MEAN composite fitness per generation — proof the population improves (or doesn't). */
  readonly meanFitnessByGeneration: readonly number[];
  readonly bestFitnessByGeneration: readonly number[];
  readonly culledByGeneration: ReadonlyArray<readonly string[]>;
  readonly offspringByGeneration: ReadonlyArray<readonly string[]>;
  readonly generationsRun: number;
}

// Composite fitness mirrors survival-pressure's weighting (success, lightly weighted by efficiency).
function compositeFitness(f: BranchFitness): number {
  const eff = f.costEfficiency ?? 1;
  return Math.max(0, Math.min(1, f.successRate)) * (0.8 + 0.2 * Math.max(0, Math.min(1, eff)));
}

/**
 * Evolve a population of agent-type branch variants for `generations`. Composes survival-pressure for
 * cull+breed and the shared capability plane for cross-lineage trait transfer. Deterministic; never throws.
 */
export async function evolveBranchPopulation(
  seed: readonly BranchVariant[],
  opts: EvolveBranchPopulationOptions
): Promise<BranchPopulationResult> {
  const cap = Math.max(0, Math.floor(opts.carryingCapacity ?? seed.length));
  const offspringPer = Math.max(0, Math.floor(opts.offspringPerParent ?? 1));
  let population: BranchVariant[] = [...seed];

  const meanFitnessByGeneration: number[] = [];
  const bestFitnessByGeneration: number[] = [];
  const culledByGeneration: string[][] = [];
  const offspringByGeneration: string[][] = [];
  let evaluated: EvaluatedBranchVariant[] = [];
  let counter = 0;

  for (let gen = 0; gen < opts.generations; gen += 1) {
    // 1) EVALUATE every branch — concurrently (evaluations are independent; on the fleet this means one
    //    variant per node in parallel). Results are reassembled in population order ⇒ still deterministic.
    const fitnessById = new Map<string, BranchFitness>();
    const fitnesses = await Promise.all(
      population.map((v) => Promise.resolve(opts.evaluator.evaluate(v)).catch(() => ({ successRate: 0, sampleSize: 1 })))
    );
    evaluated = population.map((v, i) => {
      const f = fitnesses[i]!;
      fitnessById.set(v.id, f);
      return { ...v, successRate: f.successRate, fitness: compositeFitness(f) };
    });
    const mean = evaluated.length === 0 ? 0 : evaluated.reduce((s, v) => s + v.fitness, 0) / evaluated.length;
    meanFitnessByGeneration.push(Number(mean.toFixed(4)));
    bestFitnessByGeneration.push(Number((evaluated.reduce((m, v) => Math.max(m, v.fitness), 0)).toFixed(4)));

    // 2) CULL via survival-pressure.
    const entities: SurvivalEntity[] = population.map((v) => {
      const f = fitnessById.get(v.id)!;
      return {
        id: v.id,
        kind: v.agentType,
        successRate: f.successRate,
        sampleSize: f.sampleSize,
        ...(f.costEfficiency !== undefined ? { costEfficiency: f.costEfficiency } : {})
      };
    });
    const selection = selectSurvivors(entities, cap, opts.survival ?? {});
    culledByGeneration.push(selection.culled.map((c) => c.entityId));
    const survivorIds = new Set(selection.survivors);
    const survivors = population.filter((v) => survivorIds.has(v.id));

    // last generation: report on the survivors (no need to breed past the horizon).
    if (gen === opts.generations - 1) {
      population = survivors;
      break;
    }

    // 3) REPRODUCE: each survivor breeds offspring that INHERIT its genome + a mutation, forked as a branch.
    const offspring: BranchVariant[] = [];
    const bornThisGen: string[] = [];
    for (const parent of survivors) {
      for (let k = 0; k < offspringPer; k += 1) {
        const mutated = [...(opts.mutate?.(parent, gen + 1) ?? [])];
        const childId = `${parent.agentType}-g${gen + 1}-${counter}`;
        counter += 1;
        const childGenome = [...new Set([...parent.genome, ...mutated])];
        const childRef = await Promise.resolve(opts.branchStore.fork(parent, childId, mutated)).catch(() => parent.branchRef);
        const proposal = reproduceSurvivor<BranchVariant>(parent, {
          parentId: parent.id,
          offspringId: childId,
          generation: gen + 1,
          inheritedTraits: parent.genome,
          inherit: (p, ctx) => ({
            id: ctx.offspringId,
            agentType: p.agentType,
            branchRef: childRef,
            genome: childGenome,
            generation: ctx.generation,
            parentId: p.id
          })
        });
        offspring.push(proposal.entity);
        bornThisGen.push(childId);
        // publish the child's traits to the shared plane → CROSS-LINEAGE transfer (another agent type can adopt them).
        if (opts.capabilityPlane) {
          const f = fitnessById.get(parent.id);
          for (const capId of childGenome) {
            await Promise.resolve(
              opts.capabilityPlane.publish({ id: capId, goalId: parent.agentType, name: capId, payload: capId, fitness: f ? compositeFitness(f) : 0 })
            ).catch(() => undefined);
          }
        }
      }
    }
    offspringByGeneration.push(bornThisGen);
    population = [...survivors, ...offspring];
  }

  const best = evaluated.length === 0
    ? null
    : evaluated.reduce((m, v) => (v.fitness > m.fitness ? v : m));

  return {
    protocol: OMEGA_EVOLUTIONARY_BRANCH_POPULATION_PROTOCOL,
    population: evaluated.filter((v) => population.some((p) => p.id === v.id)),
    best,
    meanFitnessByGeneration,
    bestFitnessByGeneration,
    culledByGeneration,
    offspringByGeneration,
    generationsRun: meanFitnessByGeneration.length
  };
}

/** Default in-memory branch store (tests + single-process). Production forks a real git branch per variant. */
export function createInMemoryBranchStore(): BranchStore & { branches: Map<string, readonly string[]> } {
  const branches = new Map<string, readonly string[]>();
  return {
    branches,
    fork(parent: BranchVariant, childId: string, addedCapabilities: readonly string[]): string {
      const ref = `branch:${parent.agentType}/${childId}`;
      branches.set(ref, [...new Set([...parent.genome, ...addedCapabilities])]);
      return ref;
    }
  };
}
