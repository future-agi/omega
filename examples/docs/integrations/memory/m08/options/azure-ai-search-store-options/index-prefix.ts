// Two tenants on one search service, each with its own pair of indexes.
import { AzureAISearchMemoryStore } from "@omega/memory";

export async function main(apiKey: string) {
  const azure = { endpoint: "https://my-service.search.windows.net", apiKey };
  const acme = await AzureAISearchMemoryStore.open({ azure, indexPrefix: "Acme-Memory" }); // (1)
  const globex = await AzureAISearchMemoryStore.open({ azure, indexPrefix: "globex-memory" });
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };

  const refused = await AzureAISearchMemoryStore.open({ azure, indexPrefix: "acme--memory" }) // (2)
    .then(() => "opened", (error: Error) => error.message);
  return { seen, refused };
}
