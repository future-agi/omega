// How the store reaches Weaviate: the built-in fetch client configured by `weaviate`, or your own
// transport in `client`. With `client` set, `weaviate` is ignored.
import {
  WeaviateMemoryStore,
  createWeaviateFetchClient,
  type WeaviateHttpClient
} from "@omega/memory";

export async function main(url: string, apiKey: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await WeaviateMemoryStore.open({
    weaviate: { url, apiKey, fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createWeaviateFetchClient({ url, apiKey });
  const seen: string[] = [];
  const client: WeaviateHttpClient = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await WeaviateMemoryStore.open({
    client,
    weaviate: { url: "http://not-used.example:8080" } // (3)
  });
  await viaClient.close();
  return { fetched, seen };
}
