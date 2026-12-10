// Titan Text Embeddings on Amazon Bedrock as the embedder of a memory store, signed from the AWS variables.
import { createBedrockEmbedder } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const embedder = createBedrockEmbedder({
    region: "us-east-1", // (1)
    onFallback: (reason) => console.warn(`Bedrock embeddings failed, using lexical vectors: ${reason}`) // (2)
  });
  const store = new InMemoryMemoryStore({ embedder }); // (3)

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
