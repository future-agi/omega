// "Embeddings" on integrations/models/azure-openai: semantic recall with an Azure OpenAI embedding
// deployment. The store embeds the records and the query through the deployment's embeddings URL.
import { createAzureOpenAIEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

export async function main(apiKey = process.env.AZURE_OPENAI_API_KEY ?? "") {
  const embedder = createAzureOpenAIEmbedder({
    endpoint: "https://my-resource.openai.azure.com", // (1)
    deployment: "my-embeddings", // (2)
    apiKey, // (3)
    onFallback: (reason) => console.warn(`Azure embeddings failed, using lexical vectors: ${reason}`) // (4)
  });
  const store = new InMemoryMemoryStore({ embedder }); // (5)

  const acme = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Quarterly revenue was 2.3M USD, up 15%." });
  await store.put({ ...acme, content: "Customer churn dropped to 4.2% in Q3." });
  await store.put({ ...acme, content: "The office moves to a new floor in May." });

  const results = await store.search({
    text: "How is the business performing?",
    scopes: ["org"],
    orgId: "acme",
    retrieval: { mode: "hybrid" },
    limit: 2
  });
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  return { embedderId: embedder.id, results };
}

if (process.argv[1] === import.meta.filename) await main();
