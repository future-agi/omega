// The smallest context pack: search a store, pack the ranked results under a budget, render them.
import { InMemoryMemoryStore, buildContextPack, renderContextPack } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  for (const content of [
    "Refund approval: a manager signs any refund over 500 USD.",
    "A refund goes back to the original card.",
    "The refund window closes after 90 days.",
    "The office closes at 18:00 on Fridays."
  ]) {
    await store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 1 });
  }

  const query = "refund approval";
  const results = await store.search({
    text: query,
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid" },
    limit: 8
  }); // (1)
  const pack = buildContextPack(results, { query, maxEntries: 5, tokenBudget: 30 }); // (2)
  console.log(renderContextPack(pack)); // (3)
  return pack;
}

if (process.argv[1] === import.meta.filename) await main();
