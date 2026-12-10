// Where the default client sends requests, and the HTTP Basic user it signs them with.
import { OpenSearchMemoryStore } from "@omega/memory";

export async function main(url = "http://127.0.0.1:9200") {
  const password = process.env.OPENSEARCH_PASSWORD; // (1)
  const store = await OpenSearchMemoryStore.open({
    opensearch: {
      url, // (2)
      ...(password !== undefined ? { username: "admin", password } : {}) // (3)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Index snapshots go to the backups bucket." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
