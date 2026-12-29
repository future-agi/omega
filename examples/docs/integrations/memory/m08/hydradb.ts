// The smallest HydraDbMemoryStore program: store three facts as nodes in HydraDB, then ask a question
// whose answer sits one entity away from the record that matches it.
import { HydraDbMemoryStore, type HydraDbStoreOptions } from "@omega/memory";

const FACTS = [
  "Priya Raman leads Project Atlas.",
  "Project Atlas ships to customers in October.",
  "Espresso machines get descaled every March.",
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;

const LOCAL: HydraDbStoreOptions = {
  url: "http://127.0.0.1:8443",
  token: "local-development-token-32-bytes",
}; // (1)

export async function main(connection = LOCAL) {
  const store = await HydraDbMemoryStore.open({ ...connection, graph: true }); // (2)
  for (const content of FACTS) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({
    text: "What is Priya Raman working on?",
    scopes: ["workspace"],
    workspaceId: "acme",
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (3)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
