// Where the default client connects, who it signs in as, which database it selects, and how long a
// statement may wait for the server.
import { MySqlMemoryStore } from "@omega/memory";

export async function main(port = 3306) {
  const password = process.env.MYSQL_PASSWORD; // (1)
  const store = await MySqlMemoryStore.open({
    mysql: {
      host: "127.0.0.1",
      port,
      user: "omega", // (2)
      ...(password !== undefined ? { password } : {}),
      database: "support", // (3)
      timeoutMs: 5_000 // (4)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Chat support is staffed until 20:00 CET." });
  const records = await store.list();
  await store.close();
  return records;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
