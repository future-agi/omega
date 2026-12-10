// Semantic recall with Vertex AI embeddings: a service-account key mints the access tokens, and the
// store embeds records and queries through the Vertex AI predict endpoint.
import { readFileSync } from "node:fs";
import {
  createServiceAccountTokenSource,
  createVertexEmbedder,
  type ServiceAccount
} from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";

export async function main(keyFile = "/path/to/key.json", project = "my-gcp-project") {
  const serviceAccount = JSON.parse(readFileSync(keyFile, "utf8")) as ServiceAccount;
  const embedder = createVertexEmbedder({
    project, // (1)
    getToken: createServiceAccountTokenSource(serviceAccount) // (2)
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
  }); // (4)
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  return { embedderId: embedder.id, results };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
