// The retrieval legs on OpenSearchMemoryStore: the same vector documents as the Elasticsearch
// store, read back by exact retrieval on every search.
import { OpenSearchMemoryStore, type MemoryEmbedder } from "@omega/memory";
import type { OpenSearchFetchClientOptions } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

type Connection = OpenSearchFetchClientOptions;

export async function main(embedder: MemoryEmbedder, opensearch: Connection = {}) {
  const store = await OpenSearchMemoryStore.open({
    opensearch,
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.close();
  return { indexed, semantic, multiHop };
}
