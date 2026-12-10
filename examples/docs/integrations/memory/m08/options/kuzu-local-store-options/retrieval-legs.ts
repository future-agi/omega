// Turn on the embedding, graph and BM25 legs; the vectors are stored in Kuzu.
import { KuzuLocalMemoryStore, type MemoryEmbedder } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, databasePath = "./omega-kuzu") {
  const store = await KuzuLocalMemoryStore.open(databasePath, {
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
