// The smallest VertexVectorSearchMemoryStore program: two records into a deployed Vertex AI Vector
// Search index, then a search that finds one of them.
import { VertexVectorSearchMemoryStore } from "@omega/core";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Espresso machines get descaled every March."
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;

const INDEX = {
  indexName: "projects/my-project/locations/us-central1/indexes/1234567890", // (1)
  endpointName: "projects/my-project/locations/us-central1/indexEndpoints/9876543210",
  deployedIndexId: "agent_memory_v1",
  queryBaseUrl: "https://1234567890.us-central1-987654321.vdb.vertexai.goog", // (2)
  vectorDimensions: 768 // (3)
};

export async function main(keyFile = "/path/to/key.json", index = INDEX) {
  const store = await VertexVectorSearchMemoryStore.open({
    ...index,
    vertex: { serviceAccountPath: keyFile } // (4)
  });
  for (const content of NOTES) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (5)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
