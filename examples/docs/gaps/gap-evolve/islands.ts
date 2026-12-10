// Production "Evolution and self-improvement", islands: two improvement loops search one config
// together. Each island can only change one setting, so neither reaches the best config alone;
// every epoch each island restarts from the other's best tip, and one coordinator promotes a
// global best only when repeated evaluations make it clearly better.
import { createInMemoryElitePool, runDistributedRsi, type IslandSpec } from "@omega/core";

type Config = { batch: number; workers: number };
const fitness = ({ batch, workers }: Config) => // (1)
  Math.max(0, 1 - Math.abs(Math.log2(batch) - 5) / 10 - Math.abs(workers - 8) / 16);

function island(id: string, change: (c: Config) => Config): IslandSpec {
  const evaluator = {
    evaluate: async (src: string) => ({ passes: true, fitness: fitness(JSON.parse(src)) })
  };
  return {
    id,
    evaluator, // (2)
    makeInput: (migrated) => { // (3)
      let source = migrated ?? JSON.stringify({ batch: 1, workers: 1 });
      return {
        artifact: { readSource: () => source, writeSource: (next: string) => { source = next; } },
        goal: "highest throughput",
        codegen: {
          improve: async (cur: string) => ({ source: JSON.stringify(change(JSON.parse(cur))) })
        },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: { island: id }, generation: 0 }
      };
    }
  };
}

export async function main(seed = 7) {
  let state = seed >>> 0;
  const sampler = { uniform: () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32 };
  const pool = createInMemoryElitePool();
  const result = await runDistributedRsi([
    island("workers", (c) => ({ ...c, workers: c.workers + 1 })),
    island("batch", (c) => ({ ...c, batch: c.batch * 2 }))
  ], { elitePool: pool, sampler, epochs: 10, islandBudget: 3, evaluationsPerElite: 200 }); // (4)

  for (let epoch = 0; epoch < result.epochsRun; epoch += 1) {
    const tips = pool.all().filter((e) => e.id.endsWith(`-e${epoch}`));
    const line = tips.sort((a, b) => a.islandId.localeCompare(b.islandId));
    console.log(`epoch ${epoch}  ${line.map((e) => `${e.islandId} ${e.source}`).join("  ")}`);
  }
  console.log(`global best by epoch: ${result.fitnessByEpoch.map((f) => f.toFixed(3)).join(" ")}`);
  console.log(`stopped: ${result.stoppedReason}; best ${result.globalBest?.source}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
