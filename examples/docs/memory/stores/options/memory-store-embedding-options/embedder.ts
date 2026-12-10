// MemoryStoreEmbeddingOptions.embedder and embeddingWeight: the embedding leg. createForgeEmbedder
// is a deterministic stand-in for tests; it proves the leg runs, not that it understands meaning.
import { createForgeEmbedder } from "@omega/core";
import { InMemoryMemoryStore, type MemoryStoreEmbeddingOptions } from "@omega/memory";

const FACTS = ["Ada goes hiking in the Alps every summer.", "The Go backend serves 50k requests."];

async function scores(options: MemoryStoreEmbeddingOptions) {
  const store = new InMemoryMemoryStore(options);
  for (const content of FACTS) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({ text: "outdoor activities", scopes: ["global"] }); // (1)
  return hits.map((hit) => ({ content: hit.record.content, score: Number(hit.score.toFixed(2)) }));
}

export async function main() {
  return {
    omitted: await scores({}), // (2)
    embedder: await scores({ embedder: createForgeEmbedder() }),
    halfWeight: await scores({ embedder: createForgeEmbedder(), embeddingWeight: 60 }), // (3)
    off: await scores({ embedder: null }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) await main();
