// `depth` decides how many hops the graph walk may take; `weight` multiplies what it finds.
import { InMemoryMemoryStore, type MemoryGraphRecallOptions } from "@omega/memory";

export async function main() {
  const facts = [
    "Vega Cluster runs the nightly ETL job.",
    "The nightly ETL job feeds the pricing model.",
    "The pricing model sets the Orion tariffs."
  ];
  const settings: Record<string, MemoryGraphRecallOptions> = {
    "depth 0": { depth: 0 }, // (1)
    "depth 1": { depth: 1 },
    "defaults (depth 2, weight 4)": {},
    "weight 8": { weight: 8 } // (2)
  };
  const ranked: Record<string, string[]> = {};
  for (const [label, graph] of Object.entries(settings)) {
    const store = new InMemoryMemoryStore({ graph });
    for (const content of facts) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.6 });
    }
    const results = await store.search({
      text: "Which downstream system depends on Vega Cluster?",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    ranked[label] = results.map((result) => {
      const { graphHops = "-", graphProximity = "-" } = result.signals ?? {};
      const graphTerm = `hops=${graphHops} proximity=${graphProximity}`;
      return `${result.score.toFixed(2)}  ${graphTerm}  ${result.record.content}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
