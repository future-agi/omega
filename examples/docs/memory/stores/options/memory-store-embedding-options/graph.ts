// MemoryStoreEmbeddingOptions.graph: the association leg. A record that shares an entity with a
// match is recalled too, even when it shares no word with the query.
import { InMemoryMemoryStore } from "@omega/memory";

const FACTS = [
  "Ada Lovelace leads Project Falcon.",
  "Project Falcon launches in March.",
  "The cafe opens at noon."
];

export async function main() {
  const found: Record<string, string[]> = {};
  for (const graph of [false, true]) {
    const store = new InMemoryMemoryStore({ graph }); // (1)
    for (const content of FACTS) {
      await store.put({ scope: "global", content, tags: [], importance: 0.5 });
    }
    const question = "What is Ada Lovelace working on?";
    const hits = await store.search({ text: question, scopes: ["global"] });
    found[graph ? "graph" : "plain"] = hits.map(
      (hit) => `${hit.record.content} via=${hit.signals?.graphViaEntity ?? "-"}`
    );
  }
  return found;
}

if (process.argv[1] === import.meta.filename) await main();
