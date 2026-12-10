// Use the deployed index's nearest-neighbour search to pick candidates, then score them from the
// exact vectors.
import {
  VertexVectorSearchMemoryStore,
  type MemoryEmbedder,
  type VertexVectorSearchStoreOptions as IndexOptions
} from "@omega/core";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Signature cards are kept in the finance vault."
];

export async function main(embedder: MemoryEmbedder, index: IndexOptions) {
  const store = await VertexVectorSearchMemoryStore.open({
    ...index,
    embedder,
    retrievalMode: "ann", // (1)
    annLimit: 16 // (2)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await store.indexVectors(); // (3)
  const hits = await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  await store.close();
  return { mode: store.describe().retrievalMode, hits: hits.map((hit) => hit.record.content) };
}
