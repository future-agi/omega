// The graph leg reaches a record that shares no word with the question, through an entity that
// links it to a record that does.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const graph of [false, true]) {
    const store = new InMemoryMemoryStore({ graph }); // (1)
    const facts = [
      "Vega Cluster runs the nightly ETL job.",
      "The nightly ETL job feeds the pricing model."
    ];
    for (const content of facts) {
      await store.put({ scope: "workspace", workspaceId: "acme", content,
        tags: [], importance: 0.6 });
    }
    const results = await store.search({
      text: "Which downstream system depends on Vega Cluster?", // (2)
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true },
      limit: 5
    });
    ranked[`graph: ${graph}`] = results.map((result) => {
      const via = result.signals?.graphViaEntity ?? "-"; // (3)
      return `${result.score.toFixed(4)}  ${result.record.content}  via=${via}`;
    });
    console.log(`graph: ${graph}\n  ${ranked[`graph: ${graph}`]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
