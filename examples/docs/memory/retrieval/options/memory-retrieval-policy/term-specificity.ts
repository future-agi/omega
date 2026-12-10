// `termSpecificity`: pay each matched word by how rare it is in the admitted set, not a flat amount.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "Payment terms for suppliers are reviewed yearly.",
    "Payment terms for contractors follow the standard terms.",
    "Payment terms appear in every contract.",
    "Payment terms are set by the finance team.",
    "Invoices marked net45 are due in 45 days."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const termSpecificity of [false, true]) {
    const results = await store.search({
      text: "net45 payment terms",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", termSpecificity }, // (1)
      limit: 2
    });
    const label = `termSpecificity: ${termSpecificity}`;
    ranked[label] = results.map((result) => `${result.score.toFixed(4)}  ${result.record.content}`);
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
