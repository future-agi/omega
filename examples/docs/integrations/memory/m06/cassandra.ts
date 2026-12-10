// Keep agent memory in Cassandra: open the store on a cluster, write two records, recall one.
import { CassandraMemoryStore, type CassandraStoreOptions } from "@omega/memory";

const LOCAL: CassandraStoreOptions = { cassandra: { host: "127.0.0.1", port: 9042 } };

export async function main(options: CassandraStoreOptions = LOCAL) {
  const store = await CassandraMemoryStore.open(options); // (1)
  const note = { scope: "session" as const, sessionId: "s-42", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "The customer's order number is 88-1204." }); // (2)
  await store.put({ ...note, content: "The customer prefers email over phone." });

  const query = { text: "What is the order number?", scopes: ["session" as const] };
  const hits = await store.search({ ...query, sessionId: "s-42" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
