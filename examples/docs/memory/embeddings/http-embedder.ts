// An embedder for an OpenAI-compatible `/embeddings` endpoint: batched requests, vectors in input
// order, and `degraded: true` when a request fails, so the store never caches a substitute.
import { InMemoryMemoryStore, type MemoryEmbedder, type MemoryEmbedding } from "@omega/memory";

export interface HttpEmbedderOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
  readonly dimensions: number;
  readonly maxBatch?: number;
  readonly fetch?: typeof fetch;
}

export function createHttpEmbedder(options: HttpEmbedderOptions): MemoryEmbedder {
  const request = options.fetch ?? globalThis.fetch;
  const maxBatch = options.maxBatch ?? 64;

  async function embedChunk(texts: readonly string[]): Promise<MemoryEmbedding[]> {
    try {
      const response = await request(`${options.baseUrl}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({ model: options.model, input: texts })
      });
      if (!response.ok) throw new Error(`embeddings request failed: ${response.status}`);
      const { data } = (await response.json()) as { data: { index: number; embedding: number[] }[] };
      if (data.length !== texts.length) throw new Error("one vector per input expected");
      return [...data]
        .sort((a, b) => a.index - b.index) // (1)
        .map((item) => ({ vector: item.embedding }));
    } catch {
      return texts.map(() => ({ vector: new Array(options.dimensions).fill(0), degraded: true })); // (2)
    }
  }

  async function embedMany(texts: readonly string[]): Promise<MemoryEmbedding[]> {
    const results: MemoryEmbedding[] = [];
    for (let start = 0; start < texts.length; start += maxBatch) { // (3)
      results.push(...(await embedChunk(texts.slice(start, start + maxBatch))));
    }
    return results;
  }

  return {
    id: `http-embedder:${options.model}:${options.dimensions}`, // (4)
    async embed(text) {
      const [result] = await embedMany([text]);
      return result!.vector;
    },
    embedMany
  };
}

export async function main(fetchImpl: typeof fetch = globalThis.fetch) {
  const embedder = createHttpEmbedder({
    baseUrl: "https://embeddings.example.com/v1",
    model: "my-embedding-model",
    apiKey: process.env.EMBEDDINGS_API_KEY ?? "",
    dimensions: 3,
    maxBatch: 2,
    fetch: fetchImpl
  });
  const store = new InMemoryMemoryStore({ embedder });
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.5 };
  await store.put({ ...acme, content: "Invoices above 50,000 USD need a second signature." });
  await store.put({ ...acme, content: "The office espresso machine is descaled every March." });
  await store.put({ ...acme, content: "Expense reports are due on the fifth." });
  const results = await store.search({
    text: "who must sign the big bills",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off" }
  });
  for (const result of results) console.log(`${result.score.toFixed(2)}  ${result.record.content}`);
  return { id: embedder.id, results };
}

if (process.argv[1] === import.meta.filename) await main();
