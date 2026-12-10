// The retrieval legs on MySqlMemoryStore. indexVectors() writes one row per record and embedder
// into `<prefix>_vectors`; every search reads them back for the admitted ids.
import { MySqlMemoryStore, type MemoryEmbedder, type MySqlClientOptions } from "@omega/memory";

const NOTES = [
  "Marisol owns the quarterly ledger reconciliation.",
  "The quarterly ledger reconciliation moved to the second week of March.",
  "Invoices above 50,000 USD need a second signature."
];

export async function main(embedder: MemoryEmbedder, mysql: MySqlClientOptions = {}) {
  const store = await MySqlMemoryStore.open({
    mysql,
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  const saved = [];
  for (const content of NOTES) {
    saved.push(await store.put({ scope: "global", content, tags: [], importance: 0.5 }));
  }
  const indexed = await store.indexVectors(); // (5)

  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const multiHop = await ask("When is Marisol's deadline?"); // (7)
  await store.delete(saved[2]!.id); // (8)
  await store.close();
  return { indexed, semantic, multiHop, deleted: saved[2]!.id };
}
