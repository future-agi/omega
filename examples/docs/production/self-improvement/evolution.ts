// Self-improvement, evolution primitives: a local loop over a config genome, recorded in a
// tamper-evident lineage, and a population of agent variants that are culled and bred. No model is
// called: fitness is your own held-out measure.
import {
  createInMemoryBranchStore,
  createInMemoryCapabilityPlane,
  evolveBranchPopulation,
  runLocalRsi,
  type BranchVariant
} from "@omega/core";

interface RetryConfig {
  readonly retries: number;
  readonly timeoutMs: number;
}

// Held-out tasks: how many retries and how long a timeout each one needs to pass.
const HELD_OUT = [
  { retries: 0, timeoutMs: 1000 },
  { retries: 1, timeoutMs: 1000 },
  { retries: 0, timeoutMs: 2000 },
  { retries: 1, timeoutMs: 2000 },
  { retries: 2, timeoutMs: 3000 }
];
const evaluate = (config: RetryConfig) => // (1)
  HELD_OUT.filter((t) => config.retries >= t.retries && config.timeoutMs >= t.timeoutMs).length /
    HELD_OUT.length - config.retries * 0.01;

export async function main() {
  const seeds = [
    { id: "more-retries", genome: { retries: 1, timeoutMs: 1000 } },
    { id: "longer-timeout", genome: { retries: 0, timeoutMs: 2000 } }
  ].map((seed) => ({ ...seed, fitness: evaluate(seed.genome) }));
  const local = await runLocalRsi(seeds, {
    rounds: 6,
    evaluate,
    vary: ({ genome }) => [ // (2)
      { ...genome, retries: genome.retries + 1 },
      { ...genome, timeoutMs: genome.timeoutMs + 1000 }
    ],
    merge: (a, b) => ({ retries: a.retries, timeoutMs: b.timeoutMs }), // (3)
    distance: (a, b) => (a.genome.retries === b.genome.retries ? 0 : 0.5) +
      (a.genome.timeoutMs === b.genome.timeoutMs ? 0 : 0.5)
  });
  const verified = local.lineage.verify(); // (4)

  const plane = createInMemoryCapabilityPlane();
  const seedVariants: BranchVariant[] = [
    { id: "desk-a", agentType: "support", branchRef: "a", genome: ["lookup"], generation: 0 },
    { id: "desk-b", agentType: "support", branchRef: "b", genome: [], generation: 0 }
  ];
  const population = await evolveBranchPopulation(seedVariants, {
    generations: 3,
    carryingCapacity: 2,
    branchStore: createInMemoryBranchStore(),
    capabilityPlane: plane, // (5)
    mutate: (_parent, generation) => (generation === 1 ? ["retry"] : ["cache"]),
    evaluator: { // (6)
      evaluate: (variant) => ({ successRate: variant.genome.length / 3, sampleSize: 10 })
    }
  });

  const lines = [
    `local: best ${JSON.stringify(local.best.genome)}, fitness ${local.initialBest.fitness} -> ` +
      `${local.best.fitness}, ${local.roundsRun} rounds`,
    `lineage: ${local.lineage.nodes().map((n) => n.kind).join(", ")}; verified ${verified.ok}`,
    `population: mean fitness by generation ${population.meanFitnessByGeneration.join(", ")}`,
    `best variant: ${population.best?.id} with ${population.best?.genome.join(" + ")}`,
    `shared traits: ${plane.all().map((c) => c.id).join(", ")}`
  ];
  for (const line of lines) console.log(line);
  return { local, population, plane };
}

if (process.argv[1] === import.meta.filename) await main();
