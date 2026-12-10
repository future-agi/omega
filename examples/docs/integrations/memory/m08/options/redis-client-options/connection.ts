// Connect to a FalkorDB server that has an ACL user, and keep the graph in logical database 2.
import { FalkorDbMemoryStore } from "@omega/memory";

export async function main(password: string, port = 6379) {
  const store = await FalkorDbMemoryStore.open({
    redis: {
      host: "127.0.0.1", // (1)
      port,
      username: "omega", // (2)
      password,
      database: 2 // (3)
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();
  return listed;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.env.FALKORDB_PASSWORD ?? ""));
