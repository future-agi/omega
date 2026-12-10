// How the store reaches Qdrant: the built-in fetch client configured by `qdrant`, or your own
// transport in `client`. With `client` set, `qdrant` is ignored.
import { QdrantMemoryStore, createQdrantFetchClient, type QdrantHttpClient } from "@omega/memory";

export async function main(url: string, apiKey: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await QdrantMemoryStore.open({
    qdrant: { url, apiKey, fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createQdrantFetchClient({ url, apiKey });
  const seen: string[] = [];
  const client: QdrantHttpClient = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await QdrantMemoryStore.open({
    client,
    qdrant: { url: "http://not-used.example:6333" } // (3)
  });
  await viaClient.close();
  return { fetched, seen };
}
