// The smallest LanceDbMemoryStore program: write two records to a LanceDB directory and recall one.
// It needs the optional package `@lancedb/lancedb`, which Omega does not install.
import { LanceDbMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main(uri = "./omega-lance") {
  const store = await LanceDbMemoryStore.open(uri); // (1)
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (2)
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
