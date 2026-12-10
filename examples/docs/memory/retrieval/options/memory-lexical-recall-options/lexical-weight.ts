// `lexical` options: `weight` scales the BM25 term; `k1` and `b` tune the BM25 formula itself.
import { InMemoryMemoryStore, type MemoryLexicalRecallOptions } from "@omega/memory";

export async function main() {
  const corpus = [
    "Payment terms for a goods supplier: receipt of goods starts the net45 clock.",
    "Payment terms are reviewed by finance each quarter.",
    "Payment terms for services follow the standard terms schedule."
  ];
  const settings: Record<string, MemoryLexicalRecallOptions> = {
    "weight 4 (default)": {},
    "weight 12": { weight: 12 }, // (1)
    "k1 0, b 0": { k1: 0, b: 0 } // (2)
  };
  const ranked: Record<string, string[]> = {};
  for (const [label, lexical] of Object.entries(settings)) {
    const store = new InMemoryMemoryStore({ lexical });
    for (const content of corpus) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "net45 payment terms",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    ranked[label] = results.map((result) => {
      const { bm25Score, bm25Weighted } = result.signals ?? {};
      const bm25 = `bm25=${bm25Score} added=${bm25Weighted}`;
      return `${result.score.toFixed(4)}  ${bm25}  ${result.record.content.slice(0, 28)}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
