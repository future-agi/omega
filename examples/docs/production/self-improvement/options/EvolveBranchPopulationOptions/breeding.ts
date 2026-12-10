// EvolveBranchPopulationOptions: `generations`, `mutate`, `offspringPerParent`, `evaluator`,
// `branchStore` and `capabilityPlane`: how survivors breed, where their branches go, and what
// traits are shared.
import {
  createInMemoryBranchStore,
  createInMemoryCapabilityPlane,
  evolveBranchPopulation,
  type BranchVariant
} from "@omega/core";

const seed: BranchVariant[] = [
  { id: "desk", agentType: "support", branchRef: "main", genome: ["lookup"], generation: 0 }
];

export async function main() {
  const lines: string[] = [];
  for (const offspringPerParent of [1, 2]) {
    const branchStore = createInMemoryBranchStore(); // (1)
    const plane = createInMemoryCapabilityPlane();
    const result = await evolveBranchPopulation(seed, {
      generations: 3, // (2)
      carryingCapacity: 2,
      offspringPerParent, // (3)
      mutate: (_parent, generation) => [`trait-${generation}`], // (4)
      evaluator: { // (5)
        evaluate: (variant) => ({ successRate: variant.genome.length / 3, sampleSize: 10 })
      },
      branchStore,
      capabilityPlane: plane // (6)
    });
    const born = result.offspringByGeneration.map((ids) => ids.join(" ")).join(" | ");
    lines.push(
      `offspringPerParent ${offspringPerParent}: born ${born}`,
      `  best ${result.best?.id} (${result.best?.genome.join(" + ")}) on ${result.best?.branchRef}`,
      `  branches ${branchStore.branches.size}, shared ${plane.all().map((c) => c.id).join(" ")}`
    );
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
