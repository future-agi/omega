// Under rank fusion, the explanation's terms are the per-leg reciprocal-rank shares.
import { InMemoryMemoryStore, explainMemoryRecall } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore({ lexical: true });
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Payment terms for a goods supplier: net45 from receipt." });
  await store.put({ ...acme, content: "Payment terms are reviewed by finance each quarter." });
  await store.put({ ...acme, content: "Payment terms for services follow the standard schedule." });

  const explanation = await explainMemoryRecall(store, {
    text: "net45 payment terms",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", rankFusion: "rrf" }, // (1)
    limit: 3
  });
  for (const row of explanation.surfaced) {
    const shares = row.contributions.map((term) => `${term.signal} ${term.points}`).join(" + ");
    console.log(`#${row.rank} ${row.score.toFixed(6)} = ${shares} (${row.arithmeticReconciled})`);
  }
  return explanation;
}

if (process.argv[1] === import.meta.filename) await main();
