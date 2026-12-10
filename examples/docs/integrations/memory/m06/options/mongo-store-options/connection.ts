// Where the default client connects and how it authenticates: host, port, and a SCRAM-SHA-256 user
// whose credentials live in `authSource`.
import { MongoDbMemoryStore } from "@omega/memory";

export async function main(port = 27017) {
  const password = process.env.MONGO_PASSWORD; // (1)
  const store = await MongoDbMemoryStore.open({
    mongo: {
      host: "127.0.0.1",
      port,
      username: "omega", // (2)
      ...(password !== undefined ? { password } : {}),
      authSource: "admin" // (3)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Backups run at 03:00 UTC." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
