// A tag is a graph node: two records that share a tag are linked, even when no word of the second
// record appears in the question.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const ranked: Record<string, string[]> = {};
  for (const tags of [[], ["atlas-rollout"]]) {
    const store = new InMemoryMemoryStore({ graph: true });
    const notes = [
      "The Vega migration finishes in March.",
      "Budget sign-off comes from finance."
    ];
    for (const content of notes) {
      await store.put({ scope: "workspace", workspaceId: "acme", content, // (1)
        tags, importance: 0.5 });
    }
    const results = await store.search({
      text: "When does the Vega migration finish?",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
    });
    const label = `tags: ${JSON.stringify(tags)}`;
    ranked[label] = results.map((result) => {
      return `${result.record.content}  via=${result.signals?.graphViaEntity ?? "-"}`; // (2)
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
