// MemoryVectorJsonlStoreOptions: `filePath`, `maxEntries`, `fsync` and `onError` for the JSONL
// embedding cache. The cache is rebuildable: a miss or a lost file costs one re-embed.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryVectorJsonlStore, memoryVectorCacheKey } from "@omega/memory";

const key = (text: string) => memoryVectorCacheKey("my-embedder", text);

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-vectors-"))) {
  const filePath = join(dir, "vectors.jsonl");
  const cache = createMemoryVectorJsonlStore({ filePath, maxEntries: 2 }); // (1)
  cache.put(key("alpha"), [1, 0]);
  cache.put(key("beta"), [0, 1]);
  cache.put(key("gamma"), [1, 1]); // evicts alpha, the oldest

  const reloaded = createMemoryVectorJsonlStore({ filePath, maxEntries: 2 }); // (2)

  const errors: string[] = [];
  writeFileSync(join(dir, "not-a-directory"), "");
  const broken = createMemoryVectorJsonlStore({
    filePath: join(dir, "not-a-directory", "vectors.jsonl"),
    fsync: true, // (3)
    onError: (phase) => errors.push(phase) // (4)
  });
  broken.put(key("alpha"), [1, 0]);
  broken.put(key("beta"), [0, 1]);

  return {
    live: [cache.get(key("alpha")), cache.get(key("gamma"))],
    reloaded: reloaded.size,
    broken: { size: broken.size, hit: broken.get(key("beta")), errors }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
