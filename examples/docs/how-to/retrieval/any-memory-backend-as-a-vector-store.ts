// Keep documents in any memory backend that serves vector search, and search them through the VectorStore interface.
import { asRetriever, createOpenAIEmbedder, type VectorStore } from "@omega/core";
import { SqliteVectorMemoryStore, type MemoryEmbedder } from "@omega/memory";
// The adapter that serves a memory backend through the VectorStore interface.
import { createMemoryBackendVectorStore, type MemoryBackendVectorStore } from "@omega/core";

// Step 1: open a memory backend and wrap it.
export async function openStore(path = "handbook.db", embedder: MemoryEmbedder = createOpenAIEmbedder({ apiKey: process.env.OPENAI_API_KEY ?? "" })) {
  const backend = await SqliteVectorMemoryStore.open(path, { embedder }); // (1)
  return createMemoryBackendVectorStore({
    store: backend,
    namespace: "handbook" // (2)
  });
}

// Step 2: add documents.
export async function addHandbook(store: VectorStore) {
  const finance = { team: "finance" }, platform = { team: "platform" };
  return store.addDocuments([
    { id: "expenses", pageContent: "Expenses over 500 USD need approval.", metadata: finance },
    { id: "invoices", pageContent: "Invoices are paid within 30 days.", metadata: finance },
    { id: "deploys", pageContent: "Deploys need a second approval.", metadata: platform }
  ]); // (3)
}

// Step 3: search with a metadata filter.
export async function searchFinance(store: VectorStore) {
  const hits = await store.similaritySearchWithScore("Who approves spending?", 1, { team: "finance" });
  for (const [doc, score] of hits) console.log(`${score.toFixed(2)} ${doc.id}: ${doc.pageContent}`);
  return hits; // (4)
}

// Step 4: check that a search found everything it could.
export async function searchWithReport(store: MemoryBackendVectorStore) {
  const report = await store.searchWithReport("Who approves spending?", { k: 3 });
  if (report.incomplete) console.log(`only ${report.incomplete.found} of ${report.incomplete.wanted}: ${report.incomplete.reason}`); // (5)
  return report;
}

// Step 5: use it as a retriever.
export function retriever(store: VectorStore) {
  return asRetriever(store, { k: 2, searchType: "mmr" }); // (6)
}

export async function main(path?: string, embedder?: MemoryEmbedder) {
  const store = await openStore(path, embedder);
  await addHandbook(store);
  return searchFinance(store);
}

if (process.argv[1] === import.meta.filename) await main();
