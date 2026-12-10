// Where the default client connects, and the PasswordAuthenticator user it signs in as.
import { CassandraMemoryStore } from "@omega/memory";

export async function main(port = 9042) {
  const password = process.env.CASSANDRA_PASSWORD; // (1)
  const store = await CassandraMemoryStore.open({
    cassandra: {
      host: "127.0.0.1",
      port,
      ...(password !== undefined ? { username: "omega", password } : {}) // (2)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Nightly compaction starts at 01:00." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
