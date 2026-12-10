// The ANN mode: an `approx vector(n)` column with an HNSW index picks the `annLimit` nearest
// admitted records, and only those are scored with their exact vectors.
import { PgVectorMemoryStore, type MemoryEmbedder, type PgVectorQueryClient } from "@omega/memory";

export async function main(embedder: MemoryEmbedder, client?: PgVectorQueryClient) {
  const store = await PgVectorMemoryStore.open({
    ...(client ? { client } : {}),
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
