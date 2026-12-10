// Options of runDistributedRsi: the island budget, how much evidence the coordinator gathers before
// it promotes, when it stops, and the model pool. Same two islands as the islands example.
import {
  createEvolutionaryModelPool,
  createInMemoryElitePool,
  runDistributedRsi,
  type DistributedRsiOptions,
  type IslandSpec
} from "@omega/core";

type Config = { batch: number; workers: number };
const fitness = ({ batch, workers }: Config) =>
  Math.max(0, 1 - Math.abs(Math.log2(batch) - 5) / 10 - Math.abs(workers - 8) / 16);

function island(id: string, model: string, change: (c: Config) => Config): IslandSpec {
  const evaluator = {
    evaluate: async (s: string) => ({ passes: true, fitness: fitness(JSON.parse(s)) })
  };
  return {
    id, model, evaluator, // (1)
    makeInput: (migrated) => {
      let source = migrated ?? JSON.stringify({ batch: 1, workers: 1 });
      return {
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        goal: "throughput",
        codegen: {
          improve: async (c: string) => ({ source: JSON.stringify(change(JSON.parse(c))) })
        },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
      };
    }
  };
}

export async function main() {
  const cases: Record<string, Partial<DistributedRsiOptions>> = {
    "evaluationsPerElite 200": { evaluationsPerElite: 200 },
    "defaults (5)": {}, // (2)
    "threshold 0.5, evals 5": { promotionThreshold: 0.5 },
    "islandBudget 1": { evaluationsPerElite: 200, islandBudget: 1 },
    "stableEpochsToStop 4": { evaluationsPerElite: 200, stableEpochsToStop: 4 } // (3)
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    let seed = 7;
    const [a, b] = ["openai:gpt-4o-mini", "groq:openai/gpt-oss-120b"];
    const models = createEvolutionaryModelPool([a!, b!]);
    const result = await runDistributedRsi([
      island("workers", a!, (c) => ({ ...c, workers: c.workers + 1 })),
      island("batch", b!, (c) => ({ ...c, batch: c.batch * 2 }))
    ], {
      elitePool: createInMemoryElitePool(),
      sampler: { uniform: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 },
      epochs: 10,
      islandBudget: 3,
      modelPool: models, // (4)
      ...options
    });
    const trials = models.rankings().map((m) => m.trials).join("+");
    const stopped = `${result.stoppedReason.padEnd(16)} ${result.epochsRun} epochs`;
    const best = result.globalBest?.source;
    lines.push(`${label.padEnd(24)} ${stopped}, best ${best}, outcomes ${trials}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
