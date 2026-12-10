// MemoryStoreEmbeddingOptions.lexical: the BM25 leg. A rare query word counts more than a common
// one, and the corpus statistics come only from the records the query may see.
import { InMemoryMemoryStore } from "@omega/memory";

const RUNBOOKS = [
  "Production and staging share one database.",
  "Production alerts page the on-call engineer.",
  "The deploy runbook is in the wiki.",
  "Production resets every night."
];

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const lexical of [false, true]) {
    const store = new InMemoryMemoryStore({ lexical }); // (1)
    for (const content of RUNBOOKS) {
      await store.put({ scope: "global", content, tags: [], importance: 0.5 });
    }
    const hits = await store.search({ text: "deploy production", scopes: ["global"], limit: 3 });
    const rows = hits.map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`);
    ranked[lexical ? "bm25" : "keyword"] = rows;
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
