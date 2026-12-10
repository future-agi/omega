// `vectorSource`: a backend (vector database, ANN index, remote service) serves the embedding leg's
// vectors; the store still ranks, and only admitted records can come back.
import {
  InMemoryMemoryStore,
  type MemoryVectorSearchRequest,
  type MemoryVectorSource
} from "@omega/memory";

export async function main() {
  const vectors = new Map<string, number[]>(); // (1)
  const requests: MemoryVectorSearchRequest[] = [];
  const vectorSource: MemoryVectorSource = {
    id: "demo-index",
    async vectorSearch(request) { // (2)
      requests.push(request);
      const matches = request.recordIds
        .filter((id) => vectors.has(id))
        .map((id) => ({ id, vector: vectors.get(id)! }));
      return { queryEmbedding: [1, 0], matches };
    }
  };
  const store = new InMemoryMemoryStore({ vectorSource }); // (3)
  const acme = { scope: "workspace", workspaceId: "acme", importance: 0.5 } as const;
  const approval = await store.put({ ...acme, tags: [],
    content: "Refund approval needs a manager." });
  const moneyBack = await store.put({ ...acme, tags: [],
    content: "Money back requests go to the finance lead." });
  const globex = await store.put({ scope: "workspace", workspaceId: "globex", tags: [],
    importance: 0.5, content: "Globex refunds are automatic." });
  vectors.set(approval.id, [0.2, 1]).set(moneyBack.id, [1, 0.1]).set(globex.id, [1, 0]);

  const results = await store.search({
    text: "refund approval",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", includeDiagnostics: true }
  });
  const { vectorSearch } = store.describe().capabilities; // (4)
  console.log(`backend asked about ${requests[0]?.recordIds.length} records`);
  for (const result of results) {
    const cosine = result.signals?.embeddingCosine;
    console.log(`${result.score.toFixed(2)}  cosine=${cosine}  ${result.record.content}`);
  }
  console.log(`vectorSearch: ${vectorSearch}`);
  return { requests, results, vectorSearch, globexId: globex.id };
}

if (process.argv[1] === import.meta.filename) await main();
