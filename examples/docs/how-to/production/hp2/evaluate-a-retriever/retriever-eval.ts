// Score a BM25 retriever against three labelled queries. No model and no network.
import { createBM25Retriever, evaluateRetriever } from "@omega/core";

const DOCUMENTS = [
  { id: "doc-1", pageContent: "Refunds take 14 days and return to the original payment method.", metadata: {} },
  { id: "doc-2", pageContent: "Shipping is free on orders over 50 dollars.", metadata: {} },
  { id: "doc-3", pageContent: "Contact support by email to start a refund request.", metadata: {} },
  { id: "doc-4", pageContent: "Gift cards never expire and cannot be refunded.", metadata: {} },
  { id: "doc-5", pageContent: "Orders ship within two business days.", metadata: {} }
];

export async function main() {
  const retriever = createBM25Retriever(DOCUMENTS, { k: 5 });
  const report = await evaluateRetriever({ // (1)
    retriever,
    k: 3,
    queries: [
      { id: "refund-time", query: "how long do refunds take", expectedIds: ["doc-1"] },
      { id: "free-shipping", query: "free shipping", expectedIds: ["doc-2", "doc-5"] },
      { id: "start-refund", query: "refund request email", expectedIds: ["doc-3", "doc-1"] }
    ]
  });
  for (const row of report.rows) console.log(`${row.id}: ${row.retrievedIds?.join(", ")} -> recall ${row.scores.recall?.toFixed(2)}`);
  const { hit_rate, mrr, precision, recall, ndcg } = report.metrics; // (1)
  console.log(`hit rate ${hit_rate?.toFixed(2)}, MRR ${mrr?.toFixed(2)}, precision@3 ${precision?.toFixed(2)}, recall@3 ${recall?.toFixed(2)}, nDCG@3 ${ndcg?.toFixed(2)}`);
  return report;
}

if (process.argv[1] === import.meta.filename) await main();
