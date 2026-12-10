// How the store reaches Turbopuffer: the built-in fetch client configured by `turbopuffer`, or your
// own transport in `client`. With `client` set, `turbopuffer` is ignored.
import {
  TurbopufferMemoryStore,
  createTurbopufferFetchClient,
  type TurbopufferTransport
} from "@omega/memory";

export async function main(baseUrl: string, apiKey: string) {
  let fetched = 0;
  const counting: typeof fetch = (input, init) => {
    fetched += 1;
    return fetch(input, init);
  };
  const viaOptions = await TurbopufferMemoryStore.open({
    turbopuffer: { baseUrl, apiKey, fetch: counting } // (1)
  });
  await viaOptions.close();

  const inner = createTurbopufferFetchClient({ baseUrl, apiKey });
  const seen: string[] = [];
  const client: TurbopufferTransport = {
    request(method, path, body) {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body);
    }
  };
  const viaClient = await TurbopufferMemoryStore.open({
    client,
    turbopuffer: { baseUrl: "https://not-used.example", apiKey: "not-used" } // (3)
  });
  await viaClient.close();

  const refused = await TurbopufferMemoryStore.open({}).then(
    () => "opened",
    (error: Error) => error.message
  ); // (4)
  return { fetched, seen, refused };
}
