// The same stored vectors read two ways: `exact` fetches the vector of every admitted record;
// `ann` asks Mochow's own ranking for the `annLimit` nearest ones.
import {
  MochowMemoryStore,
  type MemoryEmbedder,
  type MochowFetchClientOptions
} from "@omega/memory";

const RULES = [
  "Invoices above 50,000 USD need a second signature.",
  "Bills are paid on the fifth of each month.",
  "The espresso machine is descaled every March."
];

export async function main(embedder: MemoryEmbedder, mochow: MochowFetchClientOptions) {
  const exact = await MochowMemoryStore.open({ mochow, database: "omega", embedder }); // (1)
  for (const content of RULES) {
    await exact.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await exact.indexVectors();

  const ann = await MochowMemoryStore.open({
    mochow,
    database: "omega",
    embedder,
    retrievalMode: "ann", // (2)
    annLimit: 1, // (3)
    annEf: 64 // (4)
  });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  const rank = async (store: MochowMemoryStore) =>
    (await store.search(query)).map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
  return { exact: await rank(exact), ann: await rank(ann) };
}
