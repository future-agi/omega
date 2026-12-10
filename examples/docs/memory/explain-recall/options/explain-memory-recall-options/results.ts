// `results`: explain a result set you already have, verbatim, instead of searching again.
import { InMemoryMemoryStore, explainMemoryRecall, type MemoryQuery } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Refund approval needs a manager." });
  await store.put({ ...acme, content: "Refund requests arrive by email." });
  const query: MemoryQuery = {
    text: "refund approval",
    scopes: ["workspace"],
    workspaceId: "acme"
  };

  const shown = (await store.search(query)).slice(0, 1); // (1)
  const verbatim = await explainMemoryRecall(store, query, { results: shown }); // (2)
  const rerun = await explainMemoryRecall(store, query); // (3)
  for (const [label, explanation] of [["verbatim", verbatim], ["rerun", rerun]] as const) {
    console.log(`${label}: ${explanation.surfaced.length} row(s), reconciled ${explanation.arithmeticReconciled}`);
    for (const row of explanation.surfaced) {
      const terms = row.contributions.map((term) => `${term.signal} ${term.raw} x ${term.weight}`);
      console.log(`  ${row.score.toFixed(2)} = ${terms.join(" + ") || "(no terms)"}` +
        `  unaccounted ${row.unaccountedScore.toFixed(2)}`);
    }
  }
  return { verbatim, rerun };
}

if (process.argv[1] === import.meta.filename) await main();
