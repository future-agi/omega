import { describe, expect, it } from "vitest";
import { createInMemoryCapabilityPlane } from "./multi-goal-rsi.js";
import {
  createInMemoryBranchStore,
  evolveBranchPopulation,
  type BranchEvaluator,
  type BranchVariant
} from "./evolutionary-branch-population.js";

// A branch is "fit" iff its genome carries the "boost" capability (0.9 vs 0.3). Pure on genome → deterministic.
const evaluator: BranchEvaluator = {
  evaluate(v: BranchVariant) {
    return { successRate: v.genome.includes("boost") ? 0.9 : 0.3, sampleSize: 12 };
  }
};

const variant = (id: string, agentType: string, genome: string[], generation = 0): BranchVariant => ({
  id, agentType, branchRef: `branch:${agentType}/${id}`, genome, generation
});

describe("evolveBranchPopulation (branch-per-agent-type evolution)", () => {
  it("culls unfit branches, breeds fit ones, and beneficial traits spread across generations", async () => {
    const plane = createInMemoryCapabilityPlane();
    const seed: BranchVariant[] = [
      variant("a-hi", "alpha", ["boost"]),   // fit
      variant("a-lo", "alpha", []),          // unfit
      variant("b-hi", "beta", ["boost"]),    // fit
      variant("b-lo", "beta", [])            // unfit
    ];
    const res = await evolveBranchPopulation(seed, {
      generations: 4,
      evaluator,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 2,                    // scarce → forces culling of the unfit
      survival: { cullAtRisk: true },
      offspringPerParent: 1,
      capabilityPlane: plane
    });

    // 1) The POPULATION improved: mean fitness climbed as the unfit were culled and offspring inherited "boost".
    expect(res.meanFitnessByGeneration.at(-1)!).toBeGreaterThan(res.meanFitnessByGeneration[0]!);

    // 2) Selection happened: the no-boost variants were culled; offspring were bred.
    expect(res.culledByGeneration[0]).toEqual(expect.arrayContaining(["a-lo", "b-lo"]));
    expect(res.offspringByGeneration[0]!.length).toBeGreaterThan(0);

    // 3) The beneficial trait dominates the final population, and the best branch carries it.
    expect(res.best!.genome).toContain("boost");
    expect(res.population.every((v) => v.genome.includes("boost"))).toBe(true);

    // 4) CROSS-LINEAGE transfer: the trait was published to the shared plane (available to any agent type).
    expect(plane.all().some((c) => c.name === "boost")).toBe(true);
  });

  it("a lineage that MUTATES to acquire the trait overtakes one that cannot", async () => {
    // alpha can forge "boost" via mutation at gen>=1; beta never mutates. Alpha should end fitter.
    const seed: BranchVariant[] = [variant("a0", "alpha", []), variant("b0", "beta", [])];
    const res = await evolveBranchPopulation(seed, {
      generations: 5,
      evaluator,
      branchStore: createInMemoryBranchStore(),
      carryingCapacity: 4,
      offspringPerParent: 1,
      mutate: (parent) => (parent.agentType === "alpha" && !parent.genome.includes("boost") ? ["boost"] : [])
    });
    const alpha = res.population.filter((v) => v.agentType === "alpha");
    const beta = res.population.filter((v) => v.agentType === "beta");
    expect(alpha.some((v) => v.genome.includes("boost"))).toBe(true);   // alpha acquired the trait
    expect(beta.every((v) => !v.genome.includes("boost"))).toBe(true);  // beta never did
    const bestAlpha = Math.max(...alpha.map((v) => v.fitness));
    const bestBeta = Math.max(...beta.map((v) => v.fitness));
    expect(bestAlpha).toBeGreaterThan(bestBeta);
  });

  it("is deterministic for the same seed + options", async () => {
    const run = async () => {
      const res = await evolveBranchPopulation(
        [variant("a-hi", "alpha", ["boost"]), variant("a-lo", "alpha", [])],
        { generations: 3, evaluator, branchStore: createInMemoryBranchStore(), carryingCapacity: 2, survival: { cullAtRisk: true }, offspringPerParent: 1 }
      );
      return JSON.stringify({ mean: res.meanFitnessByGeneration, culled: res.culledByGeneration, best: res.best?.id });
    };
    expect(await run()).toBe(await run());
  });

  it("fail-soft: empty seed => empty result, never throws", async () => {
    const res = await evolveBranchPopulation([], { generations: 3, evaluator, branchStore: createInMemoryBranchStore() });
    expect(res.population).toHaveLength(0);
    expect(res.best).toBeNull();
  });
});
