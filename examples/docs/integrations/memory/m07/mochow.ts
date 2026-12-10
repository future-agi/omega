// The smallest MochowMemoryStore program: write two records to existing Mochow tables and recall
// one. The instance URL, account, API key and database come from the environment.
import { MochowMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main() {
  const { MOCHOW_BASE_URL, MOCHOW_ACCOUNT, MOCHOW_API_KEY, MOCHOW_DATABASE } = process.env;
  if (!MOCHOW_BASE_URL || !MOCHOW_ACCOUNT || !MOCHOW_API_KEY || !MOCHOW_DATABASE) {
    throw new Error("Set MOCHOW_BASE_URL, MOCHOW_ACCOUNT, MOCHOW_API_KEY and MOCHOW_DATABASE.");
  }
  const store = await MochowMemoryStore.open({
    mochow: { baseUrl: MOCHOW_BASE_URL, account: MOCHOW_ACCOUNT, apiKey: MOCHOW_API_KEY }, // (1)
    database: MOCHOW_DATABASE // (2)
  });
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (3)
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  }); // (4)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
