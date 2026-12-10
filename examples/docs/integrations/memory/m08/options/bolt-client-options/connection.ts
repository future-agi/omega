// Connect with a user and password, name your application in the handshake, and fail fast when
// nothing answers.
import { MemgraphMemoryStore } from "@omega/memory";

export async function main(password: string, port = 7687) {
  const store = await MemgraphMemoryStore.open({
    memgraph: {
      host: "127.0.0.1", // (1)
      port,
      username: "memgraph", // (2)
      password,
      userAgent: "support-bot/2.3", // (3)
      connectTimeoutMs: 2_000 // (4)
    }
  });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  const listed = (await store.list()).map((record) => record.content);
  await store.close();
  return listed;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.env.MEMGRAPH_PASSWORD ?? ""));
