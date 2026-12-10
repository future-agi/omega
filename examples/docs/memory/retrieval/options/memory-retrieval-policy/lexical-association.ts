// `lexicalAssociation`: every Nth slot goes to a record that shares a rare word with a leading result.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "The Vega cluster outage started when disk DX117 failed.",
    "Cluster upgrades happen every first Monday.",
    "Outage reviews are due by Friday.",
    "Cluster alerts page the duty engineer.",
    "DX117 was shipped back after the outage report."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const lexicalAssociation of [false, true]) {
    const results = await store.search({
      text: "vega cluster outage",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: {
        mode: "hybrid",
        strategy: "off",
        lexicalAssociation, // (1)
        associationAnchors: 1, // (2)
        associationPeriod: 2 // (3)
      }
    });
    const label = `lexicalAssociation: ${lexicalAssociation}`;
    ranked[label] = results.map((result) => {
      const via = result.association ? `  (shares ${result.association.words.join(", ")})` : "";
      return `${result.score.toFixed(2)}  ${result.record.content}${via}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
