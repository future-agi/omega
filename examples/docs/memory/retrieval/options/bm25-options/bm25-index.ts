// `createBm25Index` options: `k1` caps what a repeated term keeps adding; `b` sets how much a long
// document is discounted.
import { createBm25Index, type Bm25Options } from "@omega/memory";

export async function main() {
  const documents: Record<string, string> = {
    repeated: "net45 net45 net45 terms",
    short: "net45 terms",
    long: "net45 terms for goods suppliers are set in the annual procurement review meeting"
  };
  const settings: Record<string, Bm25Options> = {
    "defaults (k1 1.2, b 0.75)": {},
    "k1 3": { k1: 3 }, // (1)
    "b 0": { b: 0 } // (2)
  };
  const scores: Record<string, Record<string, number>> = {};
  for (const [label, options] of Object.entries(settings)) {
    const index = createBm25Index(options);
    for (const [id, text] of Object.entries(documents)) index.add(id, text);
    const hits = index.score("net45", new Set(Object.keys(documents))); // (3)
    scores[label] = Object.fromEntries(hits.map((hit) => [hit.id, hit.score]));
    console.log(`${label.padEnd(26)} ${hits.map((hit) => `${hit.id}=${hit.score}`).join("  ")}`);
  }
  return scores;
}

if (process.argv[1] === import.meta.filename) await main();
