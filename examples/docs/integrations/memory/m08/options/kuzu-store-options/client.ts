// Bring your own transport: wrap the built-in fetch client to count the Cypher calls each operation
// costs. With `client` set, the store never builds a client from `kuzu`.
import { KuzuMemoryStore, createKuzuFetchClient, type KuzuHttpClient } from "@omega/memory";

export async function main() {
  const inner = createKuzuFetchClient({ url: "http://127.0.0.1:8000" });
  const counts = new Map<string, number>();
  const client: KuzuHttpClient = {
    cypher(query, params) {
      const verb = query.split(" ")[0]!; // (1)
      counts.set(verb, (counts.get(verb) ?? 0) + 1);
      return inner.cypher(query, params);
    }
  };
  const store = await KuzuMemoryStore.open({ client }); // (2)
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
