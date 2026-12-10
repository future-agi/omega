// The four retrieval legs on SqliteVectorMemoryStore. Vectors are embedded once by indexVectors()
// and read back from SQLite on every search; the ranking itself runs in your process.
import { SqliteVectorMemoryStore, type MemoryEmbedder } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, databasePath = "./omega-memory.db") {
  const store = await SqliteVectorMemoryStore.open(databasePath, {
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  for (const content of NOTES) {
    const record = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
    await store.put({ ...record, content });
  }
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["workspace"], workspaceId: "acme" });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.close();
  return { indexed, semantic, multiHop };
}
