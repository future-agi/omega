// `vectorDimensions` gives the vectors collection a native vector for Qdrant's HNSW index, and
// `retrievalMode: "ann"` asks that index for the `annLimit` nearest candidates.
import {
  QdrantMemoryStore,
  type MemoryEmbedder,
  type QdrantFetchClientOptions
} from "@omega/memory";

const RULES = [
  "Invoices above 50,000 USD need a second signature.",
  "Bills are paid on the fifth of each month.",
  "The espresso machine is descaled every March."
];

export async function main(embedder: MemoryEmbedder, qdrant: QdrantFetchClientOptions) {
  const exact = await QdrantMemoryStore.open({
    qdrant,
    embedder,
    vectorDimensions: 4 // (1)
  });
  for (const content of RULES) {
    await exact.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await exact.indexVectors();

  const ann = await QdrantMemoryStore.open({
    qdrant,
    embedder,
    vectorDimensions: 4,
    retrievalMode: "ann", // (2)
    annLimit: 1 // (3)
  });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  const rank = async (store: QdrantMemoryStore) =>
    (await store.search(query)).map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
  return { exact: await rank(exact), ann: await rank(ann) };
}
