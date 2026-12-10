// Keep agent memory in Redis: open the store on a server, write two records, recall one.
import { RedisMemoryStore, type RedisStoreOptions } from "@omega/memory";

const LOCAL: RedisStoreOptions = { redis: { host: "127.0.0.1", port: 6379 } };

export async function main(options: RedisStoreOptions = LOCAL) {
  const store = await RedisMemoryStore.open(options); // (1)
  const policy = { scope: "org" as const, orgId: "acme", tags: ["policy"], importance: 0.5 };
  await store.put({ ...policy, content: "Refunds above 500 EUR need approval." }); // (2)
  await store.put({ ...policy, content: "Support replies within one business day." });

  const query = { text: "Which refunds need approval?", scopes: ["org" as const], orgId: "acme" };
  const hits = await store.search(query); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close(); // (4)
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
