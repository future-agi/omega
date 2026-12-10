// Where the default client sends requests, and how it signs them: an API key (Elastic Cloud) or a
// username and password (HTTP Basic).
import { ElasticMemoryStore } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const apiKey = process.env.ELASTIC_API_KEY; // (1)
  const password = process.env.ELASTIC_PASSWORD;
  const store = await ElasticMemoryStore.open({
    elastic: {
      url, // (2)
      ...(apiKey !== undefined ? { apiKey } : {}), // (3)
      ...(password !== undefined ? { username: "elastic", password } : {}) // (4)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Snapshots are kept for 30 days." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
