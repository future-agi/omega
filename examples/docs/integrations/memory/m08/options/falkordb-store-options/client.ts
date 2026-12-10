// Bring your own transport: wrap the built-in RESP client to count the commands each call costs.
// With `client` set, the store never opens a connection of its own.
import { FalkorDbMemoryStore, createRedisRespClient, type RedisCommandClient } from "@omega/memory";

export async function main(port = 6379) {
  const inner = createRedisRespClient({ host: "127.0.0.1", port });
  const counts = new Map<string, number>();
  const client: RedisCommandClient = {
    send(...args) {
      counts.set(args[0]!, (counts.get(args[0]!) ?? 0) + 1); // (1)
      return inner.send(...args);
    },
    close: async () => inner.close?.() // (2)
  };
  const store = await FalkorDbMemoryStore.open({ client });
  await store.put({ scope: "global", content: "Keep all receipts.", tags: [], importance: 0.5 });
  await store.search({ text: "receipts", scopes: ["global"] });
  await store.close();
  return Object.fromEntries(counts);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
