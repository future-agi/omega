// `specificity`: an entity on too many visible records is withheld from the graph walk, so it
// cannot seed, bridge or reach anything.
import { InMemoryMemoryStore, type MemoryGraphSpecificityPolicy } from "@omega/memory";

export async function main() {
  const notes = [
    "Atlas deploys go out on Tuesdays.",
    "Atlas owns the pricing API.",
    "Atlas has a new on-call rota.",
    "Atlas dashboards moved to Grafana.",
    "The pricing API times out under load."
  ];
  const settings: Record<string, MemoryGraphSpecificityPolicy | false | undefined> = {
    "default (max 5%, at least 3)": undefined, // (1)
    "minSupport: 4": { minSupport: 4 }, // (2)
    "specificity: false": false // (3)
  };
  const ranked: Record<string, string[]> = {};
  for (const [label, specificity] of Object.entries(settings)) {
    const graph = specificity === undefined ? true : { specificity };
    const store = new InMemoryMemoryStore({ graph });
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.5 });
    }
    const results = await store.search({
      text: "What does Atlas own?",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    ranked[label] = results.map((result) => {
      const via = result.signals?.graphViaEntity ?? "-";
      return `${result.score.toFixed(2)}  ${result.record.content}  via=${via}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
