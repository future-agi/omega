// Keep agent memory in MongoDB: open the store on a server, write two records, recall one.
import { MongoDbMemoryStore, type MongoStoreOptions } from "@omega/memory";

const LOCAL: MongoStoreOptions = { mongo: { host: "127.0.0.1", port: 27017 } };

export async function main(options: MongoStoreOptions = LOCAL) {
  const store = await MongoDbMemoryStore.open(options); // (1)
  const note = { scope: "user" as const, ownerId: "dana", tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Dana prefers meetings after 10:00." }); // (2)
  await store.put({ ...note, content: "Dana's team ships on Thursdays." });

  const query = { text: "When can I book a meeting with Dana?", scopes: ["user" as const] };
  const hits = await store.search({ ...query, ownerId: "dana" }); // (3)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close(); // (4)
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
