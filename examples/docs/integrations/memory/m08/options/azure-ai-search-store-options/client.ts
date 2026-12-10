// Bring your own transport: send a bearer token from your identity provider instead of the
// api-key header. The store only needs request(method, path, body).
import { AzureAISearchMemoryStore, type AzureSearchHttpClient } from "@omega/memory";

export async function main(token: () => Promise<string>) {
  const base = "https://my-service.search.windows.net";
  const client: AzureSearchHttpClient = {
    async request(method, path, body) {
      const url = `${base}${path}${path.includes("?") ? "&" : "?"}api-version=2024-07-01`; // (1)
      const response = await fetch(url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${await token()}` },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${text}`); // (2)
      return text.length > 0 ? JSON.parse(text) : undefined;
    }
  };
  const store = await AzureAISearchMemoryStore.open({ client }); // (3)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();
  return listed;
}
