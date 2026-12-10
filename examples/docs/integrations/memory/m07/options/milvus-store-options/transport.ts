// How the store reaches Milvus: the built-in fetch client configured by `milvus`, or your own
// transport in `client`. With `client` set, `milvus` is ignored.
import { MilvusMemoryStore, createMilvusFetchClient, type MilvusHttpClient } from "@omega/memory";

export async function main(url: string, token: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await MilvusMemoryStore.open({
    milvus: { url, token, database: "agents", fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createMilvusFetchClient({ url, token });
  const seen: string[] = [];
  const client: MilvusHttpClient = {
    request(path, body) {
      seen.push(path); // (2)
      return inner.request(path, body);
    }
  };
  const viaClient = await MilvusMemoryStore.open({
    client,
    milvus: { url: "http://not-used.example:19530" } // (3)
  });
  await viaClient.close();
  return { fetched, seen };
}
