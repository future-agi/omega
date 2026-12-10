// A degraded vector ranks the search that produced it and is never kept in the store's index.
import { InMemoryMemoryStore, cosineSimilarity, type MemoryEmbedder } from "@omega/memory";

export async function main() {
  const failing = new Set(["The office closes at 18:00."]);
  const embedder: MemoryEmbedder = {
    id: "flaky-v1",
    embed: (text) => [text.length, 1],
    async embedMany(texts) {
      return texts.map((text) => ({
        vector: [text.length, 1],
        degraded: failing.has(text) // (1)
      }));
    }
  };
  const store = new InMemoryMemoryStore({ embedder });
  for (const content of ["Refunds need a manager.", "The office closes at 18:00."]) {
    await store.put({ scope: "global", tags: [], importance: 0.5, content });
  }

  const indexed = await store.refreshRetrievalIndex(); // (2)
  const mismatched = cosineSimilarity([1, 0, 0], [1, 0]); // (3)
  return { indexed, mismatched };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
