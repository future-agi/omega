// Bring your own transport: count the calls each operation costs, per API verb.
// The store only needs request(method, url, body).
import {
  VertexVectorSearchMemoryStore,
  createVertexVectorSearchFetchTransport,
  type VertexVectorSearchStoreOptions as IndexOptions,
  type VertexVectorSearchTransport
} from "@omega/core";

export async function main(index: IndexOptions, readToken: () => Promise<string>) {
  const inner = createVertexVectorSearchFetchTransport({ tokenSource: readToken }); // (1)
  const counts = new Map<string, number>();
  const transport: VertexVectorSearchTransport = {
    request(method, url, body) {
      const verb = url.slice(url.lastIndexOf(":") + 1); // (2)
      counts.set(verb, (counts.get(verb) ?? 0) + 1);
      return inner.request(method, url, body);
    }
  };
  const store = await VertexVectorSearchMemoryStore.open({ ...index, transport }); // (3)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}
