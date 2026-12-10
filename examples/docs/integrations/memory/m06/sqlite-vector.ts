// The smallest SqliteVectorMemoryStore program: write two records to a database file, close it, and
// recall one through a second store over the same file, the way a restarted process would.
import { SqliteVectorMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main(databasePath = "./omega-memory.db") {
  const store = await SqliteVectorMemoryStore.open(databasePath); // (1)
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (2)
  }
  await store.close(); // (3)

  const restarted = await SqliteVectorMemoryStore.open(databasePath);
  const hits = await restarted.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await restarted.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
