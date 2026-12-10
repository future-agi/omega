// How the store reaches Upstash Vector: the built-in fetch client configured by `upstash`, or your
// own transport in `client`. With `client` set, `upstash` is ignored.
import {
  UpstashVectorMemoryStore,
  createUpstashVectorFetchClient,
  type UpstashVectorHttpClient
} from "@omega/memory";

export async function main(url: string, token: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await UpstashVectorMemoryStore.open({
    upstash: { url, token, fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createUpstashVectorFetchClient({ url, token });
  const seen: string[] = [];
  const client: UpstashVectorHttpClient = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await UpstashVectorMemoryStore.open({
    client,
    upstash: { url: "https://not-used.example", token: "not-used" } // (3)
  });
  await viaClient.close();

  const refused = await UpstashVectorMemoryStore.open({}).then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { fetched, seen, refused };
}
