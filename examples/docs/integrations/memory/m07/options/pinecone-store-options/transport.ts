// How the store reaches Pinecone: the built-in fetch client configured by `pinecone`, or your own
// transport in `client`. With `client` set, `pinecone` is ignored.
import {
  PineconeMemoryStore,
  createPineconeFetchClient,
  type PineconeTransport
} from "@omega/memory";

export async function main(host: string, apiKey: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await PineconeMemoryStore.open({
    pinecone: { host, apiKey, apiVersion: "2025-01", fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createPineconeFetchClient({ host, apiKey });
  const seen: string[] = [];
  const client: PineconeTransport = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await PineconeMemoryStore.open({
    client,
    pinecone: { host: "https://not-used.example", apiKey: "not-used" } // (3)
  });
  await viaClient.close();

  const refused = await PineconeMemoryStore.open({}).then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { fetched, seen, refused };
}
