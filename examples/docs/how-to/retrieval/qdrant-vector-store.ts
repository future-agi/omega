// Keep documents in a Qdrant collection and search them through the VectorStore interface.
import { createOpenAIEmbedder, QdrantVectorStore, type FilterExpr } from "@omega/core";

// Step 1: open the store.
export function openStore(url = "http://127.0.0.1:6333", key = process.env.OPENAI_API_KEY ?? "") {
  const embedder = createOpenAIEmbedder({ apiKey: key, model: "text-embedding-3-small" });
  return new QdrantVectorStore({
    url, // (1)
    collectionName: "handbook", // (2)
    embedder
  });
}

// Step 2: add documents.
export async function addHandbook(store: QdrantVectorStore) {
  const finance = { team: "finance" }, platform = { team: "platform" };
  return store.addDocuments([
    { id: "expenses", pageContent: "Expenses over 500 USD need approval.", metadata: finance },
    { id: "invoices", pageContent: "Invoices are paid within 30 days.", metadata: finance },
    { id: "deploys", pageContent: "Deploys need a second approval.", metadata: platform }
  ]); // (3)
}

// Step 3: search with a metadata filter.
export async function searchFinance(store: QdrantVectorStore) {
  const question = "Who approves spending?";
  const hits = await store.similaritySearchWithScore(question, 1, { team: "finance" });
  for (const [doc, score] of hits) console.log(`${score.toFixed(2)} ${doc.id}: ${doc.pageContent}`);
  return hits; // (4)
}

// Step 4: opt into approximate search.
export function openApproximateStore(url = "http://127.0.0.1:6333") {
  return new QdrantVectorStore({
    url,
    collectionName: "handbook",
    embedder: createOpenAIEmbedder({ apiKey: process.env.OPENAI_API_KEY ?? "" }),
    exact: false, // (5)
    hnswEf: 128
  });
}

// Step 5: filter by metadata with operators.
export async function searchTeams(store: QdrantVectorStore) {
  const where: FilterExpr = { op: "in", attribute: "team", value: ["finance", "legal"] };
  return store.similaritySearch("Who approves spending?", 2, { where }); // (6)
}

export async function main(url?: string) {
  const store = openStore(url);
  await addHandbook(store);
  return searchFinance(store);
}

if (process.argv[1] === import.meta.filename) await main();
