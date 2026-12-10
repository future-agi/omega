// The ANN mode: a dense_vector field carries an HNSW index, and each search asks the server for
// the `annLimit` nearest admitted vectors. Scores come from the exact vectors of those only.
import { ElasticMemoryStore, type MemoryEmbedder } from "@omega/memory";
import type { ElasticFetchClientOptions } from "@omega/memory";

export async function main(embedder: MemoryEmbedder, elastic: ElasticFetchClientOptions = {}) {
  const store = await ElasticMemoryStore.open({
    elastic,
    embedder,
    retrievalMode: "ann", // (1)
    vectorDimensions: 3, // (2)
    annLimit: 1 // (3)
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Invoices above 50,000 USD need a second signature." });
  await store.put({ ...note, content: "Large invoices are paid on the 15th." });
  await store.indexVectors();
  const hits = await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  await store.close();
  return hits;
}
