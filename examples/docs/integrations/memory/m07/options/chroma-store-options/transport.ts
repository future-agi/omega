// How the store reaches Chroma: the built-in fetch client configured by `chroma`, or your own
// transport in `client`. With `client` set, `chroma` is ignored.
import { ChromaMemoryStore, createChromaFetchClient, type ChromaHttpClient } from "@omega/memory";

export async function main(url: string, authToken: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await ChromaMemoryStore.open({
    chroma: { url, tenant: "acme", database: "agents", authToken, fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createChromaFetchClient({ url, authToken });
  const seen: string[] = [];
  const client: ChromaHttpClient = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await ChromaMemoryStore.open({
    client,
    chroma: { url: "http://not-used.example:8000" } // (3)
  });
  await viaClient.close();
  return { fetched, seen };
}
