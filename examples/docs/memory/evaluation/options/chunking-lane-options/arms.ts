/**
 * `ChunkingLaneOptions`: run the chunking lane's two arms over its built-in documents. The only
 * difference between them is `formatAware`.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import { chunkingRecallRate, chunkingRepresentableRate, runChunkingLane } from "@omega/memory/eval";

export async function main() {
  const common = { cutoffs: [1, 10], retrievalMode: "keyword" as const }; // (1)
  const store = () => new InMemoryMemoryStore();
  const prose = await runChunkingLane(store(), { ...common, formatAware: false }); // (2)
  const aware = await runChunkingLane(store(), { ...common, formatAware: true });
  const small = await runChunkingLane(store(), {
    ...common,
    formatAware: true,
    targetTokens: 60, // (3)
    maxTokens: 80
  });
  const row = (outcome: typeof prose) => ({
    arm: outcome.arm,
    chunks: outcome.chunkCount,
    representable: chunkingRepresentableRate(outcome.results).value,
    recallAt10: chunkingRecallRate(outcome.results, 10).value,
    leaks: outcome.leaks.length
  });
  return { prose: row(prose), aware: row(aware), small: row(small) };
}

if (process.argv[1] === import.meta.filename) await main();
