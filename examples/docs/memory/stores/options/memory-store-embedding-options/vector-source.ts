// MemoryStoreEmbeddingOptions.vectorSource: a backend that serves the embedding leg. It is asked
// only about the records the query admitted, and a source that declines falls back to the store.
import { createForgeEmbedder } from "@omega/core";
import { InMemoryMemoryStore, type MemoryVectorSource } from "@omega/memory";

export async function main() {
  const asked: string[][] = [];
  const vectorSource: MemoryVectorSource = {
    id: "my-vector-index",
    vectorSearch: (request) => {
      asked.push([...request.recordIds]); // (1)
      return undefined; // (2)
    }
  };
  const store = new InMemoryMemoryStore({ embedder: createForgeEmbedder(), vectorSource });
  const put = (workspaceId: string, content: string) =>
    store.put({ scope: "workspace", workspaceId, content, tags: [], importance: 0.5 });
  await put("acme", "Acme hikes in May.");
  await put("globex", "Globex hikes in June.");

  const query = { text: "team outing", scopes: ["workspace" as const], workspaceId: "acme" };
  const hits = await store.search(query);
  const advertised = store.describe().capabilities.vectorSearch; // (3)
  return { asked, hits: hits.map((hit) => hit.record.content), advertised };
}

if (process.argv[1] === import.meta.filename) await main();
