// `rankResolution`: when scores tie exactly, put the record whose matched words are rarer first.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "The refund queue is reviewed on Mondays.",
    "Escalations go to the duty manager.",
    "Refund emails use the billing template.",
    "Every refund is logged in the ledger."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const rankResolution of [false, true]) {
    const results = await store.search({
      text: "refund manager",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", rankResolution } // (1)
    });
    const label = `rankResolution: ${rankResolution}`;
    ranked[label] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
