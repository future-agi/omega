// Use the graph's own vector index to pick candidates, then score them from the exact vectors.
import {
  NeptuneAnalyticsMemoryStore,
  type MemoryEmbedder,
  type NeptuneAnalyticsFetchClientOptions as GraphOptions
} from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Espresso machines get descaled every March."
];

export async function main(embedder: MemoryEmbedder, neptuneAnalytics: GraphOptions) {
  const store = await NeptuneAnalyticsMemoryStore.open({
    neptuneAnalytics,
    embedder,
    retrievalMode: "ann", // (1)
    vectorDimensions: 3, // (2)
    annLimit: 16 // (3)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await store.indexVectors(); // (4)
  const hits = await store.search({ text: "who must sign the big bills", scopes: ["global"] });
  await store.close();
  return { mode: store.describe().retrievalMode, hits: hits.map((hit) => hit.record.content) };
}
