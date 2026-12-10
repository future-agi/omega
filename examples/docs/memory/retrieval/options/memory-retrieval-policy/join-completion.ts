// `joinCompletion`: a leading result carries the record that completes it, placed right behind it.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const notes = [
    "Billing service: owned by the Payments team.",
    "Billing service dashboards load slowly.",
    "Billing service restarts nightly.",
    "Billing service logs rotate weekly.",
    "Priya is the engineer for Payments this week."
  ];
  for (const content of notes) {
    await store.put({ scope: "workspace", workspaceId: "acme", content,
      tags: [], importance: 0.5 });
  }
  const ranked: Record<string, string[]> = {};
  for (const joinCompletion of [false, true]) {
    const results = await store.search({
      text: "billing service engineer",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval: { mode: "hybrid", strategy: "off", joinCompletion } // (1)
    });
    const label = `joinCompletion: ${joinCompletion}`;
    ranked[label] = results.map((result) => {
      const join = result.join ? `  (adds ${result.join.addedWords.join(", ")})` : ""; // (2)
      return `${result.score.toFixed(2)}  ${result.record.content}${join}`;
    });
    console.log(`${label}\n  ${ranked[label]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
