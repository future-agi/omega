// `rankFusionTies`: how a leg ranks records it scored identically, when rank fusion is on.
import { InMemoryMemoryStore, type MemoryRankFusionTies } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore({ lexical: true });
  const notes = [
    "Payment terms for a goods supplier: net45 from receipt.",
    "Payment terms are reviewed by finance each quarter.",
    "Payment terms for services follow the standard schedule."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const scores: Record<string, string[]> = {};
  for (const rankFusionTies of ["average", "competition", "position"] as MemoryRankFusionTies[]) {
    const results = await store.search({
      text: "net45 payment terms",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", rankFusion: "rrf", rankFusionTies } // (1)
    });
    scores[rankFusionTies] = results.map((result) => result.score.toFixed(6));
    console.log(`${rankFusionTies.padEnd(12)} ${scores[rankFusionTies]!.join("  ")}`);
  }
  return scores;
}

if (process.argv[1] === import.meta.filename) await main();
