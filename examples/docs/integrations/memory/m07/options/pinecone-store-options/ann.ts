// The same stored vectors read two ways: `exact` fetches the vector of every admitted record;
// `ann` asks Pinecone's own ranking for the `annLimit` nearest ones first.
import {
  PineconeMemoryStore,
  type MemoryEmbedder,
  type PineconeFetchClientOptions
} from "@omega/memory";

const RULES = [
  "Invoices above 50,000 USD need a second signature.",
  "Bills are paid on the fifth of each month.",
  "The espresso machine is descaled every March."
];

export async function main(embedder: MemoryEmbedder, pinecone: PineconeFetchClientOptions) {
  const exact = await PineconeMemoryStore.open({ pinecone, embedder }); // (1)
  for (const content of RULES) {
    await exact.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  await exact.indexVectors();

  const ann = await PineconeMemoryStore.open({
    pinecone,
    embedder,
    retrievalMode: "ann", // (2)
    annLimit: 1, // (3)
    vectorDimensions: 4 // (4)
  });
  const query = { text: "who must sign the big bills", scopes: ["global" as const] };
  const rank = async (store: PineconeMemoryStore) =>
    (await store.search(query)).map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
  const ranked = { exact: await rank(exact), ann: await rank(ann) };

  const refused = await PineconeMemoryStore.open({ pinecone, vectorDimensions: 1536 }).then(
    () => "opened",
    (error: Error) => error.message
  ); // (5)
  return { ...ranked, refused };
}
