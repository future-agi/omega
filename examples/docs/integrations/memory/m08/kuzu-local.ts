// The smallest KuzuLocalMemoryStore program: store three facts in an embedded Kuzu database, then
// ask a question whose answer sits one entity away from the record that matches it.
import { KuzuLocalMemoryStore, type KuzuLocalStoreOptions } from "@omega/memory";

const FACTS = [
  "Priya Raman leads Project Atlas.",
  "Project Atlas ships to customers in October.",
  "Espresso machines get descaled every March."
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;

export async function main(databasePath = "./omega-kuzu", options: KuzuLocalStoreOptions = {}) {
  const store = await KuzuLocalMemoryStore.open(databasePath, { ...options, graph: true }); // (1)
  for (const content of FACTS) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 }); // (2)
  }
  const hits = await store.search({
    text: "What is Priya Raman working on?",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (3)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
