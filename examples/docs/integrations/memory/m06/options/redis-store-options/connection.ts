// Where the default client connects, and how it signs in: host, port, username, password and the
// logical database, all under `redis`.
import { RedisMemoryStore } from "@omega/memory";

export async function main(port = 6379) {
  const password = process.env.REDIS_PASSWORD; // (1)
  const store = await RedisMemoryStore.open({
    redis: {
      host: "127.0.0.1",
      port,
      username: "omega", // (2)
      ...(password !== undefined ? { password } : {}),
      database: 2 // (3)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Deploys freeze on Fridays." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
