// Cohere's Embed API as the embedder of a memory store, with the key from COHERE_API_KEY.
import { createCohereEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

export async function main(apiKey = process.env.COHERE_API_KEY ?? "") {
  const embedder = createCohereEmbedder({
    apiKey, // (1)
    model: "embed-v4.0", // (2)
    onFallback: (reason) => console.warn(`Cohere embeddings failed, using lexical vectors: ${reason}`) // (3)
  });
  const store = new InMemoryMemoryStore({ embedder }); // (4)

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
