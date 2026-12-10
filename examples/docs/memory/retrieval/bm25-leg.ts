// The BM25 leg pays for rare terms: `net45` is in one record out of six, `payment terms` in all six.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const corpus = [
    "Payment terms for a goods supplier: receipt of goods starts the net45 clock.",
    "Payment terms are reviewed by finance each quarter.",
    "Payment terms for services follow the standard terms schedule.",
    "Payment terms appear in every supplier contract's terms annex.",
    "Payment terms and payment schedules are set by the terms committee.",
    "Payment terms disputes escalate to the terms review board."
  ];
  const ranked: Record<string, string[]> = {};
  for (const lexical of [false, true]) {
    const store = new InMemoryMemoryStore({ lexical }); // (1)
    for (const content of corpus) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "net45 payment terms",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true },
      limit: 3
    });
    ranked[`lexical: ${lexical}`] = results.map((result) => {
      const bm25 = result.signals?.bm25Score ?? "-"; // (2)
      return `${result.score.toFixed(4)}  bm25=${bm25}  ${result.record.content.slice(0, 40)}`;
    });
    console.log(`lexical: ${lexical}\n  ${ranked[`lexical: ${lexical}`]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
