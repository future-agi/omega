// When the explainer cannot name a term, it says so: here an exact lookup with a custom weight.
import { InMemoryMemoryStore, explainMemoryRecall } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.6,
    content: "Deploy freezes start on December 20." });

  const explanation = await explainMemoryRecall(store, {
    text: "December 20",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "exact", exactPhraseWeight: 3 } // (1)
  });
  const row = explanation.surfaced[0]!;
  for (const term of row.contributions) {
    console.log(`${term.signal}: ${term.raw} x ${term.weight} = ${term.points}`);
  }
  console.log(`score ${row.score}, accounted ${row.accountedScore}`);
  console.log(`unaccounted ${row.unaccountedScore}`);
  console.log(`reconciled: ${row.arithmeticReconciled}`); // (2)
  return explanation;
}

if (process.argv[1] === import.meta.filename) await main();
