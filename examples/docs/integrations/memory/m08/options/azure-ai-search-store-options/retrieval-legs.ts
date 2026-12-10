// Turn on all three extra legs for an Azure AI Search store; the vectors are stored in the service.
import { AzureAISearchMemoryStore, type MemoryEmbedder } from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Invoices are archived after seven years.",
  "Priya Raman leads Project Atlas.",
  "Project Atlas ships to customers in October."
];

export async function main(embedder: MemoryEmbedder, apiKey: string) {
  const store = await AzureAISearchMemoryStore.open({
    azure: { endpoint: "https://my-service.search.windows.net", apiKey },
    embedder, // (1)
    embeddingWeight: 120, // (2)
    graph: true, // (3)
    lexical: true // (4)
  });
  for (const content of NOTES) {
    await store.put({ scope: "global", content, tags: [], importance: 0.5 });
  }
  const indexed = await store.indexVectors(); // (5)
  const ask = (text: string) => store.search({ text, scopes: ["global"] });
  const semantic = await ask("who must sign the big bills"); // (6)
  const keyword = await ask("invoices signature");
  const multiHop = await ask("What is Priya Raman working on?"); // (7)
  await store.close();
  return { indexed, semantic, keyword, multiHop };
}
