// How the store reaches Mochow: the built-in fetch client configured by `mochow`, or your own
// transport in `client`. With `client` set, `mochow` is ignored.
import { MochowMemoryStore, createMochowFetchClient, type MochowTransport } from "@omega/memory";

export async function main(baseUrl: string, account: string, apiKey: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await MochowMemoryStore.open({
    mochow: { baseUrl, account, apiKey, fetch: counting }, // (1)
    database: "omega"
  });
  await viaOptions.close();

  const inner = createMochowFetchClient({ baseUrl, account, apiKey });
  const seen: string[] = [];
  const client: MochowTransport = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await MochowMemoryStore.open({
    client,
    mochow: { baseUrl: "http://not-used.example", account: "none", apiKey: "not-used" }, // (3)
    database: "omega"
  });
  await viaClient.close();

  const refused = await MochowMemoryStore.open({ database: "omega" }).then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { fetched, seen, refused };
}
