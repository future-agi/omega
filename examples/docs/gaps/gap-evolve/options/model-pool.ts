// Options of createEvolutionaryModelPool: how fast fitness moves, how much probability stays spread
// over every model, where fitness starts, and the random source. Model A wins three times, B loses.
import {
  EvolutionaryModelPool,
  createEvolutionaryModelPool,
  type EvolutionaryModelPoolOptions
} from "@omega/core";

const A = "openai:gpt-4o-mini";
const B = "mistral:mistral-large-latest";

export async function main() {
  const cases: Record<string, EvolutionaryModelPoolOptions> = {
    "defaults": {},
    "learningRate 0.8": { learningRate: 0.8 }, // (1)
    "explorationFloor 0.6": { explorationFloor: 0.6 }, // (2)
    "initialFitness 0.9": { initialFitness: 0.9 },
    "rng always 0.99": { rng: () => 0.99 } // (3)
  };
  const lines: string[] = [];
  const pools: EvolutionaryModelPool[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const pool = createEvolutionaryModelPool([A, B], options);
    for (const [model, score] of [[A, 1], [A, 1], [A, 1], [B, 0]] as const) {
      pool.recordOutcome(model, score);
    }
    pools.push(pool);
    const odds = pool.selectionProbabilities();
    const fit = `fitness A ${pool.fitness(A).toFixed(2)} B ${pool.fitness(B).toFixed(2)}`;
    const chance = `odds A ${odds[A]!.toFixed(2)} B ${odds[B]!.toFixed(2)}`;
    lines.push(`${label.padEnd(21)} ${fit}, ${chance}, picks ${pool.select() === A ? "A" : "B"}`);
  }
  const saved = JSON.stringify(pools[1]); // (4)
  const restored = EvolutionaryModelPool.fromJSON(JSON.parse(saved));
  restored.recordOutcome(B, 1);
  const trials = restored.rankings().map((m) => m.trials).join(" + ");
  lines.push(`restored: ${trials} trials; one win moves B to ${restored.fitness(B).toFixed(2)}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
