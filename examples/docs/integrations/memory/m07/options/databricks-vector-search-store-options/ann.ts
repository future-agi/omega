// The same stored vectors read two ways: `exact` scans the vectors index; `ann` asks the index's
// own ranking for the `annLimit` nearest rows.
import {
  DatabricksVectorSearchMemoryStore,
  type DatabricksVectorSearchFetchClientOptions,
  type MemoryEmbedder
} from "@omega/memory";

const indexes = {
  recordsIndex: "main.omega.memory_records",
  vectorsIndex: "main.omega.memory_vectors"
};
const RULES = [
  "Invoices above 50,000 USD need a second signature.",
  "Bills are paid on the fifth of each month.",
  "The espresso machine is descaled every March."
];

export async function main(
  embedder: MemoryEmbedder,
  databricks: DatabricksVectorSearchFetchClientOptions
) {
  const exact = await DatabricksVectorSearchMemoryStore.open({
    databricks,
    ...indexes,
    embedder // (1)
  });
  for (const content of RULES) {
    await exact.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await exact.indexVectors();

  const ann = await DatabricksVectorSearchMemoryStore.open({
    databricks,
    ...indexes,
    embedder,
    retrievalMode: "ann", // (2)
    annLimit: 1 // (3)
  });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  const rank = async (store: DatabricksVectorSearchMemoryStore) =>
    (await store.search(query)).map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
  return { exact: await rank(exact), ann: await rank(ann) };
}
