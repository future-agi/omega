// `maxEntries` and `tokenBudget`: the two bounds on how many ranked results a pack keeps.
import { InMemoryMemoryStore, buildContextPack, type ContextPack } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  for (const content of [
    "Refund approval: a manager signs any refund over 500 USD.",
    "A refund goes back to the original card.",
    "The refund window closes after 90 days."
  ]) {
    await store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 1 });
  }
  const query = { text: "refund", scopes: ["workspace" as const], workspaceId: "acme" };
  const results = await store.search(query);

  const packs: Record<string, ContextPack> = {
    "no bounds": buildContextPack(results), // (1)
    "maxEntries 2": buildContextPack(results, { maxEntries: 2 }), // (2)
    "tokenBudget 5": buildContextPack(results, { tokenBudget: 5 }) // (3)
  };
  for (const [label, pack] of Object.entries(packs)) {
    const kept = `${pack.entries.length} kept, ${pack.omitted} omitted`;
    console.log(`${label}: ${kept}, ${pack.totalEstimatedTokens} tokens`);
  }
  return packs;
}

if (process.argv[1] === import.meta.filename) await main();
