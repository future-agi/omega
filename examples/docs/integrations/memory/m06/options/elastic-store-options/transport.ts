// Two ways to own the transport: a `fetch` for the built-in client (a proxy, extra headers,
// logging), or a whole `client` with request(method, path, body, contentType).
import { ElasticMemoryStore, createElasticFetchClient } from "@omega/memory";
import type { ElasticHttpClient } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const seen: string[] = [];
  const tagged: typeof fetch = (input, init) => {
    const headers = { ...(init?.headers as Record<string, string>), "x-opaque-id": "omega-memory" };
    return fetch(input, { ...init, headers }); // (1)
  };
  const viaFetch = await ElasticMemoryStore.open({ elastic: { url, fetch: tagged } });

  const inner = createElasticFetchClient({ url });
  const client: ElasticHttpClient = {
    request: (method, path, body, contentType) => {
      seen.push(`${method} ${path}`); // (2)
      return inner.request(method, path, body, contentType);
    }
  };
  const unused = { url: "http://unused.invalid" };
  const viaClient = await ElasticMemoryStore.open({ client, elastic: unused }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await viaClient.put({ ...note, content: "Logs rotate daily." });
  await viaFetch.close();
  await viaClient.close();
  return { seen };
}
