// EvolveBranchPopulationOptions: `carryingCapacity` and `survival`, the SurvivalSelectionOptions
// that decide which variants of a generation survive. One generation: evaluate, then select.
import {
  createInMemoryBranchStore,
  evolveBranchPopulation,
  type BranchFitness,
  type BranchVariant,
  type EvolveBranchPopulationOptions
} from "@omega/core";

const MEASURED: Record<string, BranchFitness> = { // (1)
  "desk-accurate": { successRate: 0.9, costEfficiency: 0.1, sampleSize: 10 },
  "desk-lean": { successRate: 0.8, costEfficiency: 1, sampleSize: 10 },
  "desk-weak": { successRate: 0.3, sampleSize: 10 }
};
const seed: BranchVariant[] = Object.keys(MEASURED).map((id) => ({
  id, agentType: "support", branchRef: id, genome: [], generation: 0
}));

export async function main() {
  const cases: Record<string, Partial<EvolveBranchPopulationOptions>> = {
    "defaults (capacity 3)": {},
    "cullAtRisk": { survival: { cullAtRisk: true } }, // (2)
    "cullAtRisk, below 0.7": { survival: { cullAtRisk: true, atRiskBelow: 0.7 } },
    "cullAtRisk, 20 samples": { survival: { cullAtRisk: true, minSampleSize: 20 } }, // (3)
    "capacity 1": { carryingCapacity: 1 }, // (4)
    "capacity 1, costWeight 0": { carryingCapacity: 1, survival: { costWeight: 0 } }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const result = await evolveBranchPopulation(seed, {
      generations: 1,
      evaluator: { evaluate: (variant) => MEASURED[variant.id]! },
      branchStore: createInMemoryBranchStore(),
      ...options
    });
    const culled = result.culledByGeneration[0]?.join(", ") || "none";
    const kept = result.population.map((v) => v.id).join(", ");
    lines.push(`${label.padEnd(26)}kept ${kept}; culled ${culled}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
