// The smallest TurbopufferMemoryStore program: write two records and recall one. The regional base
// URL and the API key come from the environment.
import { TurbopufferMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main() {
  const { TURBOPUFFER_BASE_URL, TURBOPUFFER_API_KEY } = process.env;
  if (!TURBOPUFFER_BASE_URL || !TURBOPUFFER_API_KEY) {
    throw new Error("Set TURBOPUFFER_BASE_URL and TURBOPUFFER_API_KEY.");
  }
  const store = await TurbopufferMemoryStore.open({
    turbopuffer: { baseUrl: TURBOPUFFER_BASE_URL, apiKey: TURBOPUFFER_API_KEY } // (1)
  });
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
