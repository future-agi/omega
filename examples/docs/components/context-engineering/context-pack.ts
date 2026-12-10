// A context pack outside a run: search a store, pack the results under a token budget, and render
// the same "Memory context" block the runtime puts in the system prompt.
import { InMemoryMemoryStore } from "@omega/core";
import { buildContextPack, renderContextPack } from "@omega/memory";

export async function main() {
  const memory = new InMemoryMemoryStore();
  for (const content of [
    "Ada wants a window seat.",
    "Ada's seat on TP123 must be near the front.",
    "Ada's frequent-flyer number ends in 4417; quote it when you book a seat."
  ]) {
    await memory.put({ scope: "user", ownerId: "ada", content, tags: [], importance: 0.5 });
  }

  const query = { text: "seat", scopes: ["user" as const], ownerId: "ada", limit: 3 };
  const results = await memory.search(query); // (1)
  const pack = buildContextPack(results, { query: "seat", tokenBudget: 20 }); // (2)
  const text = renderContextPack(pack); // (3)
  console.log(`${results.length} found, ${pack.entries.length} packed, ${pack.omitted} omitted`);
  return { pack, text };
}

if (process.argv[1] === import.meta.filename) await main();
