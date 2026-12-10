// Pin the REST API version and watch every request the store sends.
import { AzureAISearchMemoryStore } from "@omega/memory";

export async function main(apiKey: string) {
  const sent: string[] = [];
  const store = await AzureAISearchMemoryStore.open({
    azure: {
      endpoint: "https://my-service.search.windows.net", // (1)
      apiKey, // (2)
      apiVersion: "2025-09-01", // (3)
      fetch: (input, init) => {
        sent.push(`${init?.method} ${input}`); // (4)
        return fetch(input, init);
      }
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.close();
  return sent;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.env.AZURE_SEARCH_API_KEY ?? ""));
