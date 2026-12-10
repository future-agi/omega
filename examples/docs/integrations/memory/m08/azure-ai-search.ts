// The smallest AzureAISearchMemoryStore program: two records into an Azure AI Search service, then
// a search that finds one of them.
import { AzureAISearchMemoryStore } from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Espresso machines get descaled every March."
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;

export async function main(apiKey: string, endpoint = "https://my-service.search.windows.net") {
  const store = await AzureAISearchMemoryStore.open({ azure: { endpoint, apiKey } }); // (1)
  for (const content of NOTES) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (2)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main(process.env.AZURE_SEARCH_API_KEY ?? "");
