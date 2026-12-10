// Explain a recall that three extra legs scored: embedding, graph and BM25 terms each get a row.
import { createForgeEmbedder } from "@omega/core";
import { InMemoryMemoryStore, explainMemoryRecall } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore({
    embedder: createForgeEmbedder(), // (1)
    graph: true,
    lexical: true
  });
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.6 };
  await store.put({ ...acme, content: "Vega Cluster runs the nightly ETL job." });
  await store.put({ ...acme, content: "The nightly ETL job feeds the pricing model." });
  await store.put({ ...acme, content: "The Orion cluster hosts the staging database." });

  const explanation = await explainMemoryRecall(store, {
    text: "Which system depends on Vega Cluster?",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" },
    limit: 5
  });
  for (const row of explanation.surfaced) {
    console.log(`#${row.rank} ${row.content} score=${row.score.toFixed(4)}`);
    for (const term of row.contributions) {
      console.log(`  ${term.signal}: ${term.raw} x ${term.weight} = ${term.points}`);
    }
    if (row.association !== undefined) {
      const { viaEntity, hops } = row.association;
      console.log(`  association: ${hops} hop(s) via ${viaEntity}`); // (2)
    }
    console.log(`  unaccounted ${row.unaccountedScore}, reconciled: ${row.arithmeticReconciled}`);
  }
  return explanation;
}

if (process.argv[1] === import.meta.filename) await main();
