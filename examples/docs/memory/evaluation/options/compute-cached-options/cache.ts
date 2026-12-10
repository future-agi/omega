/**
 * `ComputeCachedOptions`: compute each distinct text once per namespace, in batches, and keep the
 * results in a cache a later run can reuse. `compute` here counts calls instead of calling a model.
 */
import { MemoryContentCache, computeCached, type ContentCacheStats } from "@omega/memory/eval";

export async function main() {
  const cache = new MemoryContentCache<number>();
  const batches: string[][] = [];
  const progress: ContentCacheStats[] = [];
  const options = {
    namespace: "length-v1", // (1)
    cache, // (2)
    batchSize: 2, // (3)
    compute: async (batch: readonly string[]) => { // (4)
      batches.push([...batch]);
      return batch.map((text) => text.length);
    },
    onProgress: (stats: ContentCacheStats) => progress.push(stats) // (5)
  };
  const texts = ["alpha", "beta", "alpha", "gamma"];
  const first = await computeCached(texts, options);
  const second = await computeCached(texts, options);
  const renamed = await computeCached(texts, { ...options, namespace: "length-v2" });
  let mismatch = "";
  try {
    await computeCached(["delta"], { ...options, compute: async () => [] });
  } catch (error) {
    mismatch = (error as Error).message.split(". ")[0]!;
  }
  return { first, second, renamed, batches, progress, mismatch };
}

if (process.argv[1] === import.meta.filename) await main();
