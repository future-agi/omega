// With termSpecificity on, explain rebuilds the keyword term from the keyword mass the ranker paid,
// so the row reconciles.
import { InMemoryMemoryStore, explainMemoryRecall } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Payment terms for a goods supplier: net45 from receipt." });
  await store.put({ ...acme, content: "Payment terms are reviewed by finance each quarter." });
  const explanation = await explainMemoryRecall(store, {
    text: "net45 payment terms",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", termSpecificity: true }
  });
  return explanation.surfaced[0]!;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
