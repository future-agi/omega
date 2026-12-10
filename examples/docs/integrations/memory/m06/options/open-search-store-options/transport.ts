// Two ways to own the transport: a `fetch` for the built-in client, or a whole `client` (the
// Elasticsearch driver's interface). `opensearch` is ignored when `client` is set.
import { OpenSearchMemoryStore, createOpenSearchFetchClient } from "@omega/memory";
import type { ElasticHttpClient } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const tagged: typeof fetch = (input, init) => {
    const headers = { ...(init?.headers as Record<string, string>), "x-opaque-id": "omega-memory" };
    return fetch(input, { ...init, headers }); // (1)
  };
  const viaFetch = await OpenSearchMemoryStore.open({ opensearch: { url, fetch: tagged } });

  const seen: string[] = [];
  const inner = createOpenSearchFetchClient({ url });
  const client: ElasticHttpClient = {
    request: (method, path, body, contentType) => {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body, contentType);
    }
  };
  const unused = { url: "http://unused.invalid" };
  const viaClient = await OpenSearchMemoryStore.open({ client, opensearch: unused }); // (3)
  await viaFetch.close();
  await viaClient.close();
  return { seen };
}
