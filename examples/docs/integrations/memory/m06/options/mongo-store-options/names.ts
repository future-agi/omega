// Where the store keeps its data: the database its commands run in, and the prefix of its two
// collection names.
import { MongoDbMemoryStore, type MongoClientOptions } from "@omega/memory";

export async function main(mongo: MongoClientOptions = { port: 27017 }) {
  const store = await MongoDbMemoryStore.open({
    mongo,
    database: "support_memory", // (1)
    collectionPrefix: "tier2" // (2)
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Escalate outages to the on-call lead." });
  const records = await store.list();
  await store.close();
  return records;
}
