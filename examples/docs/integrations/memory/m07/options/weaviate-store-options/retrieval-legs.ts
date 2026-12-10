// The four retrieval legs on WeaviateMemoryStore. `indexVectors()` embeds each record once and
// stores the vector in Weaviate; every search reads the stored vectors back.
import {
  WeaviateMemoryStore,
  type MemoryEmbedder,
  type WeaviateFetchClientOptions
} from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, weaviate: WeaviateFetchClientOptions) {
  const store = await WeaviateMemoryStore.open({
    weaviate,
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  const remember = (content: string) =>
    store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.5 });
  for (const content of NOTES) await remember(content);
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["workspace"], workspaceId: "acme" });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.close();
  return { indexed, semantic, multiHop };
}
